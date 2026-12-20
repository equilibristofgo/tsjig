#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { planImpact } from "../agent/ast_inspector.js";
import { auditContracts, generateContracts } from "../agent/contracts_audit.js";
import { analyzeTsCoverage } from "../agent/coverage.js";
import { renderAntoraDocs, writeReactMapAntoraDocs } from "../agent/doc_antora.js";
import { autoDocumentWorkspace } from "../agent/doc_auto.js";
import { commitDocSlice, DocAnswer, nextDocSlice } from "../agent/doc_interview.js";
import { explainHarness } from "../agent/explain.js";
import { analyzeHTMLTagMap, renderHTMLTagMapMarkdown, searchHTMLUI } from "../agent/html_tag_map.js";
import { generateHumanBrief } from "../agent/human.js";
import { initWorkspace, resolveWorkspacePath } from "../agent/init_workspace.js";
import { prepareVerifiedPR } from "../agent/pr_prep.js";
import { analyzeReactMap, applyReactUIInsertion, renderReactMapMarkdown, searchReactUI, writeReactMap } from "../agent/react_map.js";
import { findCrossPageJSXDuplicates } from "../agent/react_simplify.js";
import { planReactUIInsertionWithPreflight, suggestReactSimplifications } from "../agent/react_simplify.js";
import { searchRelativeCode } from "../agent/relative_search.js";
import { mineConventions, runVerificationLadder, snapshotBaseline } from "../agent/rules_engine.js";
import { getMCPToolDefinitions, TsjigMCPServer } from "../mcp/server.js";

export const CLI_FLAG_GROUPS: Array<{ title: string; flags: Array<{ name: string; usage: string }> }> = [
  {
    title: "Core & MCP Server",
    flags: [
      { name: "--workspace", usage: "Path to target TypeScript/React workspace (default: cwd)" },
      { name: "--serve-mcp", usage: "Run tsjig as a JSON-RPC 2.0 MCP stdio server" },
      { name: "--mcp-phase", usage: "Initial MCP tool phase: design | build | delivery | all (default: all)" },
      { name: "--list-tools", usage: "List all MCP tools exposed by tsjig and their count (JSON)" },
      { name: "--init", usage: "Bootstrap tsjig non-destructively (.continue/mcpServers/tsjig.yaml + .tsjig/repo-map.md)" },
      { name: "--init-roo", usage: "Also create .roo/mcp.json when used with --init" },
      { name: "--init-local", usage: "Use this local tsjig checkout in generated MCP configs instead of npx" },
      { name: "--plan", usage: "Phase 1 read-only impact plan (pair with --goal)" },
      { name: "--goal", usage: "Goal string used with --plan or --human" },
      { name: "--react-map", usage: "Generate a compact page-to-component usage map" },
      { name: "--react-map-out", usage: "Write --react-map Markdown to a file path" },
      { name: "--plan-react-ui-insertion", usage: "Plan a JSX insertion and run a large-target refactor preflight before any write" },
      { name: "--apply-react-ui-insertion", usage: "Insert --snippet into --target-component at its JSX-AST insertion point (requires --query, --snippet)" },
      { name: "--target-component", usage: "Target React component name or file path for UI insertion planning/apply" },
      { name: "--query", usage: "UI pattern search query for insertion planning/apply" },
      { name: "--snippet", usage: "JSX snippet to insert for --apply-react-ui-insertion" },
      { name: "--confirm-large-target", usage: "Explicitly allow --apply-react-ui-insertion on a large target after preflight" },
      { name: "--react-search", usage: "Search UI concepts and show matching components, routes, and adjacent components" },
      { name: "--react-search-limit", usage: "Maximum UI component search results (default: 5)" },
      { name: "--html-tag-map", usage: "Map HTML pages and template tag trees, attributes, and linked assets" },
      { name: "--html-tag-map-out", usage: "Write --html-tag-map Markdown to a file path" },
      { name: "--html-search", usage: "Search vanilla HTML pages and templates by tag, ID, class, label, CSS selector, or asset" },
      { name: "--html-search-limit", usage: "Maximum HTML UI search results (default: 5)" },
      { name: "--simplify-global", usage: "Scan all React components/pages for repeated cross-file JSX subtrees (JSON)" },
      { name: "--react-simplify", usage: "Analyze repeated/similar JSX in a component and request local SLM reuse suggestions (read-only)" },
      { name: "--react-simplify-limit", usage: "Maximum repeated JSX candidates sent to the local SLM (default: 3)" },
      { name: "--human", usage: "Generate .tsjig_human_prompt.md with linked Human Workbench Context (0 tokens)" },
      { name: "--verify", usage: "Run Phase 3 Verification Ladder (tsc, eslint, .tsjig rules + baseline, unit tests)" },
      { name: "--coverage", usage: "Run Vitest coverage (0 tokens) and report total % plus lowest-covered TS/React files" },
    ],
  },
  {
    title: "Live Introspection & Living Antora Docs (0 LLM tokens)",
    flags: [
      { name: "--explain", usage: "Live harness introspection report" },
      { name: "--explain-scope", usage: "Scope: all | pipeline | workspace | workflows" },
      { name: "--explain-format", usage: "Format: markdown | compact | json | mermaid | html" },
      { name: "--explain-out", usage: "Write --explain output to file path (e.g. harness.html)" },
      { name: "--doc-next", usage: "Output next missing/stale JavaScript/TypeScript/HTML/CSS module slice + questions as JSON" },
      { name: "--doc-commit", usage: "Validate and commit DocAnswer JSON (or @file.json) and render Antora docs" },
      { name: "--doc-auto", usage: "Batch-document all missing/stale modules via SLM_ENDPOINT (JSON-constrained) and render Antora docs" },
      { name: "--doc-max-slices", usage: "Maximum missing/stale modules to document in this run (default: all)" },
      { name: "--doc-request-timeout-ms", usage: "Optional timeout for each local SLM request in --doc-auto" },
      { name: "--doc-render", usage: "Regenerate Antora pages, nav, references to existing docs/tutorial media, glossary, and index (0 tokens)" },
      { name: "--react-map-antora", usage: "Write the React map and module nav; preserve an existing antora.yml" },
      { name: "--doc-out", usage: "Output Antora directory relative to workspace (default: docs)" },
      { name: "--doc-module", usage: "Antora module name (default: ROOT; use e.g. tech for existing Antora repos)" },
    ],
  },
  {
    title: "Style Harness, Discovery & Legacy Repos (0 LLM tokens)",
    flags: [
      { name: "--relative", usage: "Search workspace TS/React symbols + living docs/glossary (BM25 + trigrams)" },
      { name: "--target-type", usage: "Optional TypeScript type/component boost for --relative" },
      { name: "--baseline-snapshot", usage: "Freeze existing rule violations into .tsjig/baseline.json" },
      { name: "--mine-conventions", usage: "Mine competing TS/React idioms from AST ('Git proposes, human decides')" },
    ],
  },
  {
    title: "Contracts, Security & PR Delivery (0 LLM tokens)",
    flags: [
      { name: "--audit", usage: "Audit OpenAPI route drift, AsyncAPI/MQTT drift, secrets, XSS, and bundle budget" },
      { name: "--generate-contracts", usage: "Run OpenAPI/Zod codegen (npm run generate-api) at 0 tokens" },
      { name: "--enforce-contract-rules", usage: "With --generate-contracts: install noDirectFetchOutsideApi rule" },
      { name: "--prepare-pr", usage: "Verify tsc, tests, secret scan, and living-docs freshness to draft a PR" },
      { name: "--pr-title", usage: "Optional conventional PR title used with --prepare-pr" },
    ],
  },
];

export function formatCLIUsage(): string {
  const lines: string[] = [
    "tsjig — Deterministic Agent Harness & MCP Server for TypeScript / React / Vite",
    "Usage: tsjig [flags]",
    "",
  ];
  for (const grp of CLI_FLAG_GROUPS) {
    lines.push(`${grp.title}:`);
    for (const f of grp.flags) {
      lines.push(`  ${f.name.padEnd(28)} ${f.usage}`);
    }
    lines.push("");
  }
  lines.push("Environment:");
  lines.push("  MCP_WIRE_LOG                 Optional path to log raw MCP JSON-RPC stdio traffic");
  lines.push("  TSJIG_DIAGNOSTIC_LOG         Optional path for sanitized MCP and documentation diagnostics (JSONL)");
  return lines.join("\n");
}

function parseArgs(argv: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (!tok.startsWith("--")) continue;
    const eq = tok.indexOf("=");
    if (eq > 0) {
      out[tok.slice(0, eq)] = tok.slice(eq + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      out[tok] = next;
      i++;
    } else {
      out[tok] = true;
    }
  }
  return out;
}

async function run() {
  const args = parseArgs(process.argv.slice(2));
  if (args["--help"] || args["-h"] || Object.keys(args).length === 0) {
    console.log(formatCLIUsage());
    return;
  }

  const ws = resolveWorkspacePath(typeof args["--workspace"] === "string" ? args["--workspace"] : process.cwd());

  if (args["--serve-mcp"]) {
    const phase = typeof args["--mcp-phase"] === "string" ? args["--mcp-phase"] : undefined;
    process.stderr.write(`🚀 [MCP SERVER] tsjig listening on stdio (workspace: ${ws}, phase: ${phase ?? process.env.TSJIG_MCP_PHASE ?? "design"})...\n`);
    const srv = new TsjigMCPServer(ws, undefined, phase);
    await srv.serveStdio();
    return;
  }
  if (args["--list-tools"]) {
    const phase = typeof args["--mcp-phase"] === "string" ? args["--mcp-phase"] : undefined;
    const tools = new TsjigMCPServer(ws, undefined, phase).getActiveTools();
    console.log(JSON.stringify({ phase: phase ?? "all", count: tools.length, tools: tools.map((t) => ({ name: t.name, description: t.description })) }, null, 2));
    return;
  }
  if (args["--init"]) {
    console.log(JSON.stringify(
      initWorkspace(ws, {
        includeRoo: Boolean(args["--init-roo"]),
        cliScriptPath: args["--init-local"] ? fileURLToPath(import.meta.url) : undefined,
      }),
      null,
      2,
    ));
    return;
  }
  if (args["--explain"]) {
    const scope = typeof args["--explain-scope"] === "string" ? args["--explain-scope"] : "all";
    const format = typeof args["--explain-format"] === "string" ? args["--explain-format"] : "markdown";
    const report = explainHarness(ws, scope, format);
    if (typeof args["--explain-out"] === "string") {
      const outAbs = path.resolve(args["--explain-out"]);
      fs.mkdirSync(path.dirname(outAbs), { recursive: true });
      fs.writeFileSync(outAbs, report, "utf-8");
      console.log(`✅ Wrote ${args["--explain-out"]} (${format} format, ${report.length} bytes)`);
    } else {
      console.log(report);
    }
    return;
  }
  if (args["--plan"]) {
    const goal = typeof args["--goal"] === "string" ? args["--goal"] : "";
    console.log(JSON.stringify(planImpact(ws, goal), null, 2));
    return;
  }
  if (args["--plan-react-ui-insertion"]) {
    const targetComponent = typeof args["--target-component"] === "string" ? args["--target-component"] : "";
    const query = typeof args["--query"] === "string" ? args["--query"] : "";
    const limit = typeof args["--limit"] === "string" ? Number(args["--limit"]) : 5;
    if (!targetComponent || !query) {
      console.error("--plan-react-ui-insertion requires --target-component and --query");
      process.exitCode = 1;
      return;
    }
    const plan = await planReactUIInsertionWithPreflight(ws, targetComponent, query, limit);
    console.log(JSON.stringify(plan, null, 2));
    return;
  }
  if (args["--apply-react-ui-insertion"]) {
    const targetComponent = typeof args["--target-component"] === "string" ? args["--target-component"] : "";
    const query = typeof args["--query"] === "string" ? args["--query"] : "";
    const snippet = typeof args["--snippet"] === "string" ? args["--snippet"] : "";
    const limit = typeof args["--limit"] === "string" ? Number(args["--limit"]) : 5;
    if (!targetComponent || !query || !snippet) {
      console.error("--apply-react-ui-insertion requires --target-component, --query, and --snippet");
      process.exitCode = 1;
      return;
    }
    const res = applyReactUIInsertion(
      ws,
      targetComponent,
      query,
      snippet,
      limit,
      args["--confirm-large-target"] === true || args["--confirm-large-target"] === "true",
    );
    console.log(JSON.stringify(res, null, 2));
    if (!res.applied) process.exitCode = 1;
    return;
  }
  if (args["--simplify-global"]) {
    const maxCandidates = typeof args["--limit"] === "string" ? Number(args["--limit"]) : 10;
    console.log(JSON.stringify(findCrossPageJSXDuplicates(ws, { maxCandidates }), null, 2));
    return;
  }
  if (args["--react-map"]) {
    if (typeof args["--react-map-out"] === "string") {
      const outPath = writeReactMap(ws, args["--react-map-out"]);
      console.log(`✅ Wrote React UI map to ${path.relative(ws, outPath) || path.basename(outPath)}`);
    } else {
      console.log(renderReactMapMarkdown(analyzeReactMap(ws)));
    }
    return;
  }
  if (typeof args["--react-search"] === "string") {
    const limit = typeof args["--react-search-limit"] === "string"
      ? Number(args["--react-search-limit"])
      : 5;
    console.log(JSON.stringify(searchReactUI(ws, args["--react-search"], limit), null, 2));
    return;
  }
  if (args["--html-tag-map"]) {
    const report = analyzeHTMLTagMap(ws);
    const markdown = renderHTMLTagMapMarkdown(report);
    if (typeof args["--html-tag-map-out"] === "string") {
      const outPath = path.resolve(ws, args["--html-tag-map-out"]);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, markdown, "utf-8");
      console.log(`✅ Wrote HTML tag map to ${path.relative(ws, outPath) || path.basename(outPath)}`);
    } else {
      console.log(markdown);
    }
    return;
  }
  if (typeof args["--html-search"] === "string") {
    const limit = typeof args["--html-search-limit"] === "string"
      ? Number(args["--html-search-limit"])
      : 5;
    console.log(JSON.stringify(searchHTMLUI(ws, args["--html-search"], limit), null, 2));
    return;
  }
  if (typeof args["--react-simplify"] === "string") {
    const maxCandidates = typeof args["--react-simplify-limit"] === "string"
      ? Number(args["--react-simplify-limit"])
      : 3;
    const report = await suggestReactSimplifications(ws, args["--react-simplify"], { maxCandidates });
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  if (args["--human"]) {
    const goal = typeof args["--goal"] === "string" ? args["--goal"] : "Implement requested UI change";
    const res = generateHumanBrief(ws, goal);
    console.log(`✅ Wrote ${res.file_path}`);
    return;
  }
  if (args["--verify"]) {
    const rep = runVerificationLadder(ws);
    console.log(JSON.stringify(rep, null, 2));
    if (!rep.passed) process.exit(1);
    return;
  }
  if (args["--coverage"]) {
    const filter = typeof args["--coverage"] === "string" ? args["--coverage"] : "";
    const rep = analyzeTsCoverage(ws, filter);
    console.log(JSON.stringify(rep, null, 2));
    if (!rep.passed) process.exit(1);
    return;
  }
  if (typeof args["--relative"] === "string") {
    const targetType = typeof args["--target-type"] === "string" ? args["--target-type"] : "";
    console.log(JSON.stringify(searchRelativeCode(ws, args["--relative"], targetType, 5), null, 2));
    return;
  }
  if (args["--baseline-snapshot"]) {
    console.log("✅", snapshotBaseline(ws).message);
    return;
  }
  if (args["--mine-conventions"]) {
    console.log(JSON.stringify(mineConventions(ws), null, 2));
    return;
  }
  if (args["--doc-auto"]) {
    const outDir = typeof args["--doc-out"] === "string" ? args["--doc-out"] : "docs";
    const moduleName = typeof args["--doc-module"] === "string" ? args["--doc-module"] : "ROOT";
    const maxSlices = typeof args["--doc-max-slices"] === "string" ? Number(args["--doc-max-slices"]) : undefined;
    const requestTimeoutMs = typeof args["--doc-request-timeout-ms"] === "string"
      ? Number(args["--doc-request-timeout-ms"])
      : undefined;
    const summary = await autoDocumentWorkspace(ws, { outDir, moduleName, maxSlices, requestTimeoutMs });
    console.log(
      summary.pendingSlices > 0
        ? `✅ [DOC-AUTO] Documented ${summary.documentedCount} module(s); pending ${summary.pendingSlices}/${summary.totalSlices}. Antora rendering deferred until all slices are fresh.`
        : `✅ [DOC-AUTO] Documented ${summary.documentedCount}/${summary.totalSlices} module(s); pending 0/${summary.totalSlices}. In ${(summary.elapsedMs / 1000).toFixed(1)}s, rendered ${summary.renderedFiles.length} Antora file(s) in ${outDir}/modules/${moduleName}`
    );
    return;
  }
  if (args["--doc-next"]) {
    console.log(JSON.stringify(nextDocSlice(ws), null, 2));
    return;
  }
  if (typeof args["--doc-commit"] === "string") {
    let raw = args["--doc-commit"];
    if (raw.startsWith("@")) raw = fs.readFileSync(raw.slice(1), "utf-8");
    const ans = JSON.parse(raw) as DocAnswer;
    const outDir = typeof args["--doc-out"] === "string" ? args["--doc-out"] : "docs";
    const moduleName = typeof args["--doc-module"] === "string" ? args["--doc-module"] : "ROOT";
    console.log(commitDocSlice(ws, ans, false));
    const written = renderAntoraDocs(ws, { outDir, moduleName });
    console.log(`   Antora files updated (${written.length} in ${outDir}/modules/${moduleName}): ${written.join(", ")}`);
    return;
  }
  if (args["--doc-render"]) {
    const outDir = typeof args["--doc-out"] === "string" ? args["--doc-out"] : "docs";
    const moduleName = typeof args["--doc-module"] === "string" ? args["--doc-module"] : "ROOT";
    const written = renderAntoraDocs(ws, { outDir, moduleName });
    console.log(`✅ Rendered ${written.length} Antora file(s) in ${outDir}/modules/${moduleName}: ${written.join(", ")}`);
    return;
  }
  if (args["--react-map-antora"]) {
    const outDir = typeof args["--doc-out"] === "string" ? args["--doc-out"] : "docs";
    const moduleName = typeof args["--doc-module"] === "string" ? args["--doc-module"] : "ROOT";
    const written = writeReactMapAntoraDocs(ws, { outDir, moduleName });
    console.log(`✅ Wrote React UI map and component index to Antora (${written.join(", ")})`);
    return;
  }
  if (args["--audit"]) {
    const rep = auditContracts(ws);
    console.log(JSON.stringify(rep, null, 2));
    if (!rep.passed) process.exit(1);
    return;
  }
  if (args["--generate-contracts"]) {
    const rep = generateContracts(ws, Boolean(args["--enforce-contract-rules"]));
    console.log(JSON.stringify(rep, null, 2));
    return;
  }
  if (args["--prepare-pr"]) {
    const title = typeof args["--pr-title"] === "string" ? args["--pr-title"] : "";
    const rep = prepareVerifiedPR(ws, title);
    console.log(rep.markdown_body);
    if (!rep.ready_for_sign_off) process.exit(1);
    return;
  }

  console.log(formatCLIUsage());
}

if (import.meta.url === `file://${process.argv[1]}`) {
  run().catch((err) => {
    console.error("❌ tsjig error:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
