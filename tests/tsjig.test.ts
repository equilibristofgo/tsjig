import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { auditContracts, generateContracts } from "../src/agent/contracts_audit.js";
import { renderAntoraDocs } from "../src/agent/doc_antora.js";
import { commitDocSlice, nextDocSlice } from "../src/agent/doc_interview.js";
import { defaultGuardrailRegistry, defaultToolCatalog, defaultWorkflowPlaybooks } from "../src/agent/explain.js";
import { generateHumanBrief } from "../src/agent/human.js";
import { initWorkspace } from "../src/agent/init_workspace.js";
import { prepareVerifiedPR } from "../src/agent/pr_prep.js";
import { searchRelativeCode } from "../src/agent/relative_search.js";
import { applyShrinkingBaseline, evaluateWorkspaceRules, mineConventions, snapshotBaseline } from "../src/agent/rules_engine.js";
import { CLI_FLAG_GROUPS, formatCLIUsage } from "../src/cli/main.js";
import { getMCPToolDefinitions, TsjigMCPServer } from "../src/mcp/server.js";

// ==================== DOUBLE LOCK TESTS ====================

test("Double Lock: MCP tools/list matches DefaultToolCatalog 1-to-1", () => {
  const mcpNames = getMCPToolDefinitions().map((t) => t.name).sort();
  const catalogNames = defaultToolCatalog().map((t) => t.name).sort();
  assert.deepEqual(mcpNames, catalogNames, "MCP tools/list and defaultToolCatalog() must stay in strict 1-to-1 parity");

  const srv = new TsjigMCPServer(process.cwd());
  const resp = srv.handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const tools = (resp?.result as { tools: Array<{ name: string }> }).tools;
  assert.equal(tools.length, catalogNames.length);
});

test("Double Lock: Guardrail registry and workflow playbooks are self-consistent", () => {
  for (const g of defaultGuardrailRegistry()) {
    assert.ok(g.category.trim().length > 0, `guardrail ${g.id} missing category`);
    assert.ok(g.flow_label.trim().length > 0, `guardrail ${g.id} missing flow_label`);
    assert.ok(g.explanation.trim().length > 10, `guardrail ${g.id} missing explanation`);
  }
  for (const w of defaultWorkflowPlaybooks()) {
    assert.ok(w.cli_example.trim().length > 0, `playbook ${w.id} missing cli_example`);
    assert.ok(w.mcp_example.trim().length > 0, `playbook ${w.id} missing mcp_example`);
  }
});

test("Double Lock: CLI help documents all flag groups", () => {
  const help = formatCLIUsage();
  for (const grp of CLI_FLAG_GROUPS) {
    assert.ok(help.includes(grp.title), `missing group ${grp.title}`);
    for (const f of grp.flags) {
      assert.ok(help.includes(f.name), `missing flag ${f.name} in --help`);
    }
  }
});

// ==================== CORE ENGINE TESTS ====================

test("AST Interview, Dead-Symbol Check, Glossary, Non-Destructive Antora & Unified Search", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsjig-test-"));
  fs.mkdirSync(path.join(dir, "src", "api"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src", "hooks"), { recursive: true });

  fs.writeFileSync(
    path.join(dir, "src", "api", "orders.ts"),
    `import { z } from "zod";
/** OrderSchema validates order payloads at runtime. */
export const OrderSchema = z.object({ id: z.string(), status: z.string() });
export interface Order { id: string; status: string; }
export async function fetchOrder(id: string): Promise<Order> {
  const res = await fetch(\`/orders/\${id}\`);
  return OrderSchema.parse(await res.json());
}
`,
  );

  fs.writeFileSync(
    path.join(dir, "src", "hooks", "useOrder.ts"),
    `import { fetchOrder, Order } from "../api/orders";
/** useOrder loads an order by id. */
export function useOrder(id: string): Promise<Order> {
  return fetchOrder(id);
}
`,
  );

  // 1. Topological leaf-to-root order: src/api comes before src/hooks!
  const first = nextDocSlice(dir);
  assert.equal(first.status, "interview_ready");
  assert.equal(first.slice?.slice_id, "mod:src/api");
  assert.equal(first.slice?.remaining, 1);

  // 2. Dead-symbol check rejects hallucinated symbol
  assert.throws(
    () =>
      commitDocSlice(dir, {
        slice_id: "mod:src/api",
        ast_hash: first.slice!.ast_hash,
        summary: "Calls `GhostFunction()` to cancel orders.",
      }),
    /GhostFunction/,
  );

  // 3. Valid commit with glossary term succeeds
  commitDocSlice(dir, {
    slice_id: "mod:src/api",
    ast_hash: first.slice!.ast_hash,
    summary: "Typed API client (`fetchOrder`) validating `Order` payloads via `OrderSchema`.",
    glossary: { "Order Payload": "Runtime-validated Order object parsed through Zod." },
  });

  // 4. Next slice is src/hooks and inherits Order / fetchOrder symbols from src/api
  const second = nextDocSlice(dir);
  assert.equal(second.slice?.slice_id, "mod:src/hooks");
  commitDocSlice(dir, {
    slice_id: "mod:src/hooks",
    ast_hash: second.slice!.ast_hash,
    summary: "Custom hook `useOrder` delegating to `fetchOrder` for `Order` retrieval.",
  });
  assert.equal(nextDocSlice(dir).status, "up_to_date");

  // 5. Unified search finds both code symbols and living-doc/glossary entries
  const search = searchRelativeCode(dir, "Order Payload runtime validated", "", 5);
  assert.ok(search.indexed_doc_chunks >= 3);
  assert.ok(search.matches.some((m) => m.chunk.type === "glossary" || m.chunk.type === "living_doc"));

  // 6. Non-destructive Antora module (--doc-module=tech) preserves ROOT/pages/index.adoc
  const rootIdx = path.join(dir, "docs", "modules", "ROOT", "pages", "index.adoc");
  fs.writeFileSync(rootIdx, "= Handcrafted Product Docs\n\nKeep me intact!\n");
  renderAntoraDocs(dir, { outDir: "docs", moduleName: "tech" });
  assert.equal(fs.readFileSync(rootIdx, "utf-8"), "= Handcrafted Product Docs\n\nKeep me intact!\n");
  assert.ok(fs.readFileSync(path.join(dir, "docs", "antora.yml"), "utf-8").includes("modules/tech/nav.adoc"));
  assert.ok(fs.existsSync(path.join(dir, "docs", "modules", "tech", "pages", "glossary.adoc")));
});

test("Contracts Audit (OpenAPI + AsyncAPI MQTT + Secrets + XSS), Shrinking Baseline, Init & PR Gate", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsjig-audit-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "openapi.yaml"), "openapi: 3.1.0\npaths:\n  /health:\n    get: {}\n");
  fs.writeFileSync(path.join(dir, "asyncapi.yaml"), "asyncapi: 3.0.0\nchannels:\n  orders/created: {}\n");
  fs.writeFileSync(
    path.join(dir, "src", "bad.tsx"),
    `const api_key = "super_secret_frontend_token_123456";
export function Bad(x: any) {
  fetch("/undocumented");
  mqtt.publish("unknown/topic", "{}");
  console.log(api_key);
  return <div dangerouslySetInnerHTML={{ __html: String(x) }} />;
}
`,
  );

  // Audit catches route drift, topic drift, secret, XSS
  const audit = auditContracts(dir);
  assert.equal(audit.passed, false);
  const rules = new Set(audit.findings.map((f) => f.rule));
  assert.ok(rules.has("openapi_route_drift"));
  assert.ok(rules.has("asyncapi_topic_drift"));
  assert.ok(rules.has("hardcoded_hardcoded_secret_literal"));
  assert.ok(rules.has("react_xss_sink"));

  // Contract-first rulegen + convention mining + Shrinking Baseline
  const gen = generateContracts(dir, true);
  assert.equal(gen.rule_file, ".tsjig/rules.json");
  const mined = mineConventions(dir);
  assert.ok(mined.proposals.length >= 1);

  const snap = snapshotBaseline(dir);
  assert.ok(snap.count >= 2);
  const afterSnap = applyShrinkingBaseline(dir, evaluateWorkspaceRules(dir, true));
  assert.equal(afterSnap.newViolations.length, 0);
  assert.equal(afterSnap.suppressed, snap.count);

  // Init + Human Workbench Brief + PR Gate blocking on secret
  const initRep = initWorkspace(dir);
  assert.ok(initRep.created_files.includes(".roo/mcp.json"));
  const brief = generateHumanBrief(dir, "Remove XSS in Bad");
  assert.ok(brief.markdown.includes("Human Workbench Context"));

  const pr = prepareVerifiedPR(dir, "fix: clean Bad");
  assert.equal(pr.ready_for_sign_off, false);
  assert.equal(pr.secrets_clean, false);
});
