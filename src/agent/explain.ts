import fs from "node:fs";
import path from "node:path";
import { scanWorkspaceDocSlices } from "./doc_interview.js";
import { findSpecFile } from "./contracts_audit.js";
import { findLocalOrGlobalBin, loadWorkspaceRules } from "./rules_engine.js";

export type HarnessPhase = "Phase 1: Plan" | "Phase 2: Apply" | "Phase 3: Verify" | "Phase 4: Deliver" | "Cross-Cutting";
export type GuardrailStatus = "active" | "inactive" | "degraded" | "on-demand";

export interface GuardrailSpec {
  id: string;
  phase: HarnessPhase;
  order: number;
  category: string;
  name: string;
  flow_label: string;
  what_it_protects: string;
  explanation: string;
  zero_token: boolean;
  status?: GuardrailStatus;
  detail?: string;
}

export interface ToolCatalogEntry {
  name: string;
  category: string;
  purpose: string;
}

export interface WorkflowPlaybook {
  id: string;
  scenario: string;
  tool_chain: string[];
  why: string;
  cli_example: string;
  mcp_example: string;
}

export interface HarnessReport {
  scope: string;
  workspace_dir: string;
  binaries: Record<string, string>;
  dag_order: string[];
  active_rules_count: number;
  baseline_present: boolean;
  guardrails: GuardrailSpec[];
  tools: ToolCatalogEntry[];
  workflows: WorkflowPlaybook[];
}

export function defaultGuardrailRegistry(): GuardrailSpec[] {
  return [
    {
      id: "ts_ast_impact_plan",
      phase: "Phase 1: Plan",
      order: 10,
      category: "planning",
      name: "TypeScript Compiler API Impact & Symbol Graph",
      flow_label: "TS AST Impact Plan",
      what_it_protects: "Locates exact React components, hooks, types, and referencing files before editing a single line.",
      explanation: "Uses the official TypeScript Compiler API (0 LLM tokens) to map candidate symbols and every caller across the workspace.",
      zero_token: true,
    },
    {
      id: "ts_module_dag",
      phase: "Phase 1: Plan",
      order: 20,
      category: "architecture",
      name: "Topological Module DAG (Leaf -> Root)",
      flow_label: "Module DAG",
      what_it_protects: "Orders frontend layers (types/api -> hooks -> components -> pages) so upstream contracts are stabilized first.",
      explanation: "Resolves relative and @/ imports using Kahn's algorithm so both editing and living-docs interviews proceed leaf-to-root.",
      zero_token: true,
    },
    {
      id: "relative_code_and_doc_search",
      phase: "Phase 1: Plan",
      order: 30,
      category: "discovery",
      name: "Unified Relative Search (Code + Living Docs + Glossary)",
      flow_label: "Code + Docs Search",
      what_it_protects: "Finds existing components, hooks, Zod schemas, and documented domain terms so LLMs reuse code instead of duplicating.",
      explanation: "Pure-TypeScript BM25 + trigram search indexing both AST exports and verified Antora living docs/glossary at 0 tokens.",
      zero_token: true,
    },
    {
      id: "contract_first_codegen",
      phase: "Phase 2: Apply",
      order: 10,
      category: "contracts",
      name: "Contract-First OpenAPI + Zod Generation (generate-api)",
      flow_label: "OpenAPI + Zod Gen",
      what_it_protects: "Generates typed fetch clients and Zod schemas from openapi.yaml at 0 LLM tokens so models never hallucinate API payloads.",
      explanation: "Runs npm run generate-api (openapi-typescript-codegen + openapi-zod-client) and installs noDirectFetchOutsideApi walls in .tsjig/rules.json.",
      zero_token: true,
    },
    {
      id: "ast_skeletonizer",
      phase: "Phase 2: Apply",
      order: 20,
      category: "context",
      name: "Surgical AST Skeletonizer & Human Workbench Brief",
      flow_label: "AST Skeleton + Human",
      what_it_protects: "Compresses module contracts to exported signatures for local 12 GB LLMs and generates clickable file:// briefs for humans.",
      explanation: "Prevents KV-cache exhaustion by feeding only exported component/hook/type signatures, while --human adds linked rules and glossary pointers.",
      zero_token: true,
    },
    {
      id: "tsc_typecheck",
      phase: "Phase 3: Verify",
      order: 10,
      category: "compiler",
      name: "Step 1 — TypeScript Strict Typecheck (tsc --noEmit)",
      flow_label: "1. tsc --noEmit",
      what_it_protects: "Catches broken props, missing interface members, invalid hook signatures, and strict null errors at compile time.",
      explanation: "Runs tsc --noEmit directly in the workspace as the first hard deterministic gate in the Verification Ladder.",
      zero_token: true,
    },
    {
      id: "eslint_and_hooks",
      phase: "Phase 3: Verify",
      order: 20,
      category: "lint",
      name: "Step 2 — ESLint + React Hooks Hygiene",
      flow_label: "2. ESLint + Hooks",
      what_it_protects: "Enforces React Hooks rules, React Refresh boundaries, and team ESLint config automatically.",
      explanation: "Detects eslint.config.js / .eslintrc and executes ESLint in Phase 3 whenever configured.",
      zero_token: true,
    },
    {
      id: "tsjig_rules_and_baseline",
      phase: "Phase 3: Verify",
      order: 30,
      category: "architecture",
      name: "Step 3 — Dynamic .tsjig Architectural Rules & Shrinking Baseline",
      flow_label: "3. Rules + Baseline",
      what_it_protects: "Enforces architectural walls (noDirectFetchOutsideApi, noAnyType, noDangerouslySetInnerHTML) while freezing legacy debt.",
      explanation: "Evaluates .tsjig/rules.json at 0 tokens until violated, injects Canonical example pointers, and shrinks .tsjig/baseline.json as legacy files are cleaned.",
      zero_token: true,
    },
    {
      id: "vitest_and_rtl",
      phase: "Phase 3: Verify",
      order: 40,
      category: "testing",
      name: "Step 4 — Unit & Component Tests (Vitest / Testing Library)",
      flow_label: "4. Vitest / Unit",
      what_it_protects: "Verifies hooks, Zod parsers, and React component rendering deterministically.",
      explanation: "Executes npm run test:unit (or npm test) and records pass/fail status directly in the Guardrail Receipt.",
      zero_token: true,
    },
    {
      id: "playwright_and_stryker",
      phase: "Phase 3: Verify",
      order: 50,
      category: "testing",
      name: "Step 5 — E2E BDD (Playwright) & Mutation Testing (Stryker)",
      flow_label: "5. Playwright / Stryker",
      what_it_protects: "Validates real browser flows and ensures unit assertions kill mutants rather than passing vacuously.",
      explanation: "Probes playwright and stryker availability for on-demand end-to-end and mutation verification.",
      zero_token: true,
    },
    {
      id: "openapi_asyncapi_drift",
      phase: "Phase 4: Deliver",
      order: 10,
      category: "contracts",
      name: "OpenAPI Route Drift & AsyncAPI MQTT Topic Drift Audit",
      flow_label: "OpenAPI + MQTT Audit",
      what_it_protects: "Catches undocumented fetch('/...') routes and MQTT publish/subscribe topics missing from openapi.yaml / asyncapi.yaml.",
      explanation: "Cross-checks TypeScript AST fetch() and MQTT calls against spec files at 0 LLM tokens.",
      zero_token: true,
    },
    {
      id: "security_xss_secrets",
      phase: "Phase 4: Deliver",
      order: 20,
      category: "security",
      name: "Native Secret Scanner, XSS Sink Guard & Bundle Budget",
      flow_label: "Secrets + XSS + Bundle",
      what_it_protects: "Blocks hardcoded API keys, VITE_*_SECRET tokens, dangerouslySetInnerHTML sinks, and JS bundle regressions.",
      explanation: "Scans source and config files at 0 tokens and checks dist/assets against .tsjig/bundle_baseline.json when present.",
      zero_token: true,
    },
    {
      id: "living_antora_docs_and_pr_gate",
      phase: "Phase 4: Deliver",
      order: 30,
      category: "delivery",
      name: "Reverse-MCP Living Antora Docs (Non-Destructive) & PR Gate",
      flow_label: "Living Docs + PR Gate",
      what_it_protects: "Keeps Antora docs, [glossary], Executable ADRs, and .tsjig/repo-map.md drift-free and blocks PRs with stale docs.",
      explanation: "Supports --doc-module=tech to integrate into existing Antora repos (like vericool) without touching ROOT, and gates ts_prepare_pr on fresh AST hashes and human sign-off.",
      zero_token: true,
    },
    {
      id: "git_convention_mining",
      phase: "Cross-Cutting",
      order: 10,
      category: "governance",
      name: "Convention Mining ('Git Proposes, Human Decides') & MCP Wire Log",
      flow_label: "Convention Mining + WireLog",
      what_it_protects: "Surfaces competing frontend patterns (raw fetch vs API client, any vs Zod, console.log) and records raw JSON-RPC wire traces.",
      explanation: "Mines TS/React conventions at 0 tokens for human approval and supports MCP_WIRE_LOG for transparent JSON-RPC auditing.",
      zero_token: true,
    },
  ];
}

export function defaultToolCatalog(): ToolCatalogEntry[] {
  return [
    { name: "ts_explain_harness", category: "Introspection", purpose: "Explains active TypeScript/React guardrails, workspace tools, DAG, and playbooks (markdown, compact, json, mermaid, html)." },
    { name: "ts_init_workspace", category: "Onboarding", purpose: "Non-destructively bootstraps tsjig in a TS/React repo: configures Continue by default, optionally configures Roo Code or uses this local CLI checkout, and generates .tsjig/repo-map.md." },
    { name: "ts_plan_impact", category: "Core Pipeline", purpose: "Read-only Phase 1: locates candidate React components/hooks/types, referencing files, and topological module DAG at 0 tokens." },
    { name: "ts_react_map", category: "Discovery", purpose: "Builds a compact, deterministic map from detected React pages to rendered components and shows components shared across pages at 0 tokens." },
    { name: "ts_search_react_ui", category: "Discovery", purpose: "Searches UI concepts in component labels, comments, selectors, component names, and routes, returning exact source references and parent/child components without inferring an insertion intent." },
    { name: "ts_html_tag_map", category: "Discovery", purpose: "Renders vanilla HTML pages and templates as Mermaid tag-tree diagrams with IDs, classes, accessible labels, source lines, linked scripts/styles, CSS selectors, and custom-element definitions at 0 tokens." },
    { name: "ts_search_html_ui", category: "Discovery", purpose: "Finds vanilla HTML page/template examples by tag, ID, class, label, CSS selector, or asset and returns matching tag trees plus any custom-element definition source." },
    { name: "ts_suggest_react_simplifications", category: "Discovery", purpose: "Finds repeated JSX in a target React component with the TypeScript AST and asks a local SLM for reusable-component suggestions; never writes source files." },
    { name: "ts_plan_react_ui_insertion", category: "Discovery", purpose: "Plans a JSX-AST insertion and checks target size; large targets receive a local-SLM refactor preflight with bounded candidate snippets before any write." },
    { name: "ts_apply_react_ui_insertion", category: "Editing", purpose: "Applies and validates a JSX snippet at the planned insertion point; large targets require explicit confirm_large_target after the user chooses to proceed." },
    { name: "ts_react_map_antora", category: "Living Docs", purpose: "Writes the React route/component map as a linked Antora page and adds it to an existing module navigation." },
    { name: "ts_ast_skeleton", category: "Core Pipeline", purpose: "Extracts compact exported TypeScript/React AST signatures for a module to save local LLM tokens." },
    { name: "ts_verify", category: "Core Pipeline", purpose: "Runs Phase 3 Verification Ladder (tsc --noEmit, eslint, .tsjig rules + Shrinking Baseline, unit tests) and emits a Guardrail Receipt." },
    { name: "ts_analyze_coverage", category: "Core Pipeline", purpose: "Runs 0-token Vitest coverage (json-summary) and returns total coverage % plus lowest-covered TS/React files." },
    { name: "ts_human_brief", category: "Core Pipeline", purpose: "Generates .tsjig_human_prompt.md with clickable file:// links to symbols, callers, .tsjig rules, glossary, and test commands." },
    { name: "ts_search_relative_code", category: "Discovery", purpose: "Pure-TS BM25+trigram search across both TS/React AST symbols and verified living docs/glossary." },
    { name: "ts_add_style_rule", category: "Style & Legacy", purpose: "Adds a prescriptive architectural rule with optional Canonical example pointer to .tsjig/rules.json." },
    { name: "ts_baseline_snapshot", category: "Style & Legacy", purpose: "Freezes existing rule violations into .tsjig/baseline.json (Shrinking Baseline) so only new violations block." },
    { name: "ts_mine_conventions", category: "Style & Legacy", purpose: "Mines competing TS/React patterns from AST ('Git proposes, the human decides') and proposes .tsjig rules." },
    { name: "ts_doc_next_slice", category: "Living Docs", purpose: "Deterministically inspects TS/React AST (0 tokens) and returns the next missing/stale module slice with traits and targeted questions." },
    { name: "ts_doc_commit_slice", category: "Living Docs", purpose: "Validates a living-doc answer against the live TS AST (dead-symbol check), updates .tsjig/doc_state.json, and renders Antora docs." },
    { name: "ts_doc_auto", category: "Living Docs", purpose: "Documents one missing/stale JavaScript/TypeScript/HTML/CSS module per MCP call, reports remaining slices, and renders Antora when all are fresh." },
    { name: "ts_audit_contracts", category: "Contracts & Security", purpose: "Audits OpenAPI route drift, AsyncAPI/MQTT topic drift, hardcoded secrets, React XSS sinks, and JS bundle budgets at 0 tokens." },
    { name: "ts_generate_contracts", category: "Contracts & Security", purpose: "Runs OpenAPI/Zod codegen (npm run generate-api) at 0 tokens and optionally installs noDirectFetchOutsideApi rules." },
    { name: "ts_prepare_pr", category: "Delivery", purpose: "Verifies tsc, unit tests, secret scan, and living-docs freshness to draft an evidence-backed PR with mandatory human sign-off." },
    { name: "ts_set_phase", category: "Context Router", purpose: "Switches active MCP tool phase ('design', 'build', 'delivery', 'all') and emits notifications/tools/list_changed to cut schema token overhead on local 9B models." },
  ];
}

export function defaultWorkflowPlaybooks(): WorkflowPlaybook[] {
  return [
    {
      id: "onboarding_frontend",
      scenario: "1. Onboarding a React/TypeScript repo (new or legacy)",
      tool_chain: ["ts_init_workspace", "ts_explain_harness", "ts_mine_conventions", "ts_baseline_snapshot"],
      why: "Probes binaries, configures Continue non-destructively, optionally configures Roo Code, mines competing TS/React conventions, and freezes legacy debt.",
      cli_example: "tsjig --init --workspace /path/to/frontend && tsjig --baseline-snapshot --workspace /path/to/frontend",
      mcp_example: "ts_init_workspace() -> ts_mine_conventions() -> ts_baseline_snapshot()",
    },
    {
      id: "contract_first_api",
      scenario: "2. Contract-First API + Zod generation (force openapi.yaml first)",
      tool_chain: ["ts_generate_contracts", "ts_plan_impact", "ts_verify"],
      why: "Generates typed fetch client + Zod schemas at 0 tokens and installs noDirectFetchOutsideApi so the LLM edits specs instead of raw fetch().",
      cli_example: "tsjig --generate-contracts --enforce-contract-rules --workspace /path/to/frontend",
      mcp_example: "ts_generate_contracts(enforce_rules=true) -> ts_plan_impact(goal='...') -> ts_verify()",
    },
    {
      id: "reuse_with_living_docs",
      scenario: "3. Find a UI concept and trace its neighboring React components",
      tool_chain: ["ts_search_react_ui", "ts_react_map", "ts_ast_skeleton"],
      why: "Ranks likely UI components from labels, comments, selectors, and JSX and returns exact component declaration lines plus direct parent/child references. This is discovery only; use the separate insertion planner when an insertion location is needed.",
      cli_example: "tsjig --react-search 'menú hamburguesa' --workspace /path/to/frontend && tsjig --react-map --workspace /path/to/frontend",
      mcp_example: "ts_search_react_ui(query='menú hamburguesa') -> use the analysis line and direct links to open the relevant component/page source",
    },
    {
      id: "discover_vanilla_html_patterns",
      scenario: "3b. Find reusable patterns in vanilla HTML and templates",
      tool_chain: ["ts_html_tag_map", "ts_search_html_ui"],
      why: "Maps each HTML page and template as a searchable tag tree, so vanilla examples can be found by tag, class, ID, accessible label, stylesheet selector, or linked asset.",
      cli_example: "tsjig --html-tag-map --workspace /path/to/frontend && tsjig --html-search 'dialog button' --workspace /path/to/frontend",
      mcp_example: "ts_html_tag_map() -> ts_search_html_ui(query='dialog button') -> open the returned source file and line",
    },
    {
      id: "plan_react_ui_insertion",
      scenario: "3a. Find a structural insertion point for a React UI change",
      tool_chain: ["ts_plan_impact", "ts_plan_react_ui_insertion"],
      why: "Plans the exact JSX insertion and checks the target's size. For large targets it shows bounded local-SLM refactor options and requires the user's choice before apply; malformed target JSX is rejected and planning never modifies files.",
      cli_example: "Use the MCP tool `ts_plan_react_ui_insertion` with target_component='FleetShadowDashboard' and query='menú hamburguesa'.",
      mcp_example: "ts_plan_impact(goal='add hamburger menu to FleetShadowDashboard') -> ts_plan_react_ui_insertion(target_component='FleetShadowDashboard', query='menú hamburguesa')",
    },
    {
      id: "living_docs_non_destructive",
      scenario: "4. Reverse-MCP living Antora docs (safe for existing docs/ repos)",
      tool_chain: ["ts_doc_next_slice", "ts_doc_commit_slice"],
      why: "Interviews the LLM leaf-to-root with trait-driven questions, enforces dead-symbol checks, and writes into --doc-module=tech without touching ROOT.",
      cli_example: "tsjig --doc-next --workspace /path/to/frontend && tsjig --doc-render --doc-module=tech --workspace /path/to/frontend",
      mcp_example: "ts_doc_next_slice() -> answer -> ts_doc_commit_slice(answer_json='...')",
    },
    {
      id: "human_workbench",
      scenario: "5. Human-in-the-loop mode with linked Workbench Context (0 tokens)",
      tool_chain: ["ts_human_brief", "ts_verify"],
      why: "Generates .tsjig_human_prompt.md with clickable file:// links to symbols, callers, rules, glossary, and test commands.",
      cli_example: "tsjig --human --workspace sandboxes/01_task_ui --goal 'Add filter by completed tasks'",
      mcp_example: "ts_human_brief(goal='Add filter by completed tasks') -> edit -> ts_verify()",
    },
    {
      id: "verified_pr_delivery",
      scenario: "6. Audit contracts/security and draft a verified Pull Request",
      tool_chain: ["ts_audit_contracts", "ts_prepare_pr"],
      why: "Checks OpenAPI/MQTT drift, secrets, XSS, tsc, unit tests, and living-docs freshness before drafting a human-signed PR.",
      cli_example: "tsjig --audit --workspace /path/to/frontend && tsjig --prepare-pr --pr-title 'feat(ui): wire saga MQTT status'",
      mcp_example: "ts_audit_contracts() -> ts_prepare_pr(title='feat(ui): wire saga MQTT status')",
    },
  ];
}

export function buildHarnessReport(workspaceDir: string, scope = "all"): HarnessReport {
  const absRoot = path.resolve(workspaceDir);
  const binaries: Record<string, string> = {};
  for (const bin of ["node", "npm", "tsc", "eslint", "vitest", "playwright", "stryker"]) {
    binaries[bin] = findLocalOrGlobalBin(absRoot, bin) ? "installed" : "missing";
  }

  const slices = scanWorkspaceDocSlices(absRoot);
  const rules = loadWorkspaceRules(absRoot);
  const baselinePresent = fs.existsSync(path.join(absRoot, ".tsjig", "baseline.json"));
  const oapi = findSpecFile(absRoot, ["openapi.yaml", "openapi.yml", "docs/openapi.yaml", "../docs/openapi.yaml"]);

  const guardrails = defaultGuardrailRegistry().map((g) => {
    let status: GuardrailStatus = "active";
    let detail = "ready (0 tokens)";
    if (g.id === "tsc_typecheck") {
      status = binaries.tsc === "installed" && fs.existsSync(path.join(absRoot, "tsconfig.json")) ? "active" : "on-demand";
      detail = `tsc=${binaries.tsc}`;
    } else if (g.id === "eslint_and_hooks") {
      status = binaries.eslint === "installed" ? "active" : "on-demand";
      detail = `eslint=${binaries.eslint}`;
    } else if (g.id === "vitest_and_rtl") {
      status = binaries.vitest === "installed" ? "active" : "on-demand";
      detail = `vitest=${binaries.vitest}`;
    } else if (g.id === "playwright_and_stryker") {
      status = binaries.playwright === "installed" || binaries.stryker === "installed" ? "active" : "on-demand";
      detail = `playwright=${binaries.playwright} · stryker=${binaries.stryker}`;
    } else if (g.id === "openapi_asyncapi_drift") {
      status = oapi ? "active" : "on-demand";
      detail = oapi ? `spec=${oapi.rel}` : "ready when openapi.yaml/asyncapi.yaml present";
    } else if (g.id === "tsjig_rules_and_baseline") {
      detail = `${rules.length} custom rule(s) · baseline=${baselinePresent ? "present" : "none"}`;
    }
    return { ...g, status, detail };
  });

  return {
    scope,
    workspace_dir: absRoot,
    binaries,
    dag_order: slices.map((s) => s.rel_dir),
    active_rules_count: rules.length,
    baseline_present: baselinePresent,
    guardrails,
    tools: defaultToolCatalog(),
    workflows: defaultWorkflowPlaybooks(),
  };
}

export function formatHarnessMermaid(r: HarnessReport): string {
  const lines = [
    "flowchart TD",
    "    classDef active fill:#14532d,stroke:#22c55e,color:#f0fdf4,stroke-width:1.5px",
    "    classDef ondemand fill:#78350f,stroke:#f59e0b,color:#fffbeb,stroke-width:1.5px",
    '    GOAL(["Goal / Prompt"])',
  ];
  let prev = "GOAL";
  for (const g of r.guardrails) {
    const cls = g.status === "active" ? "active" : "ondemand";
    const id = "G_" + g.id.replace(/[^a-zA-Z0-9_]/g, "_");
    lines.push(`    ${id}["${g.flow_label}"]:::${cls}`);
    lines.push(`    ${prev} --> ${id}`);
    prev = id;
  }
  lines.push('    RECEIPT(["Verified PR + Living Antora Docs"])');
  lines.push(`    ${prev} --> RECEIPT`);
  return lines.join("\n") + "\n";
}

function escapeHTML(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function formatHarnessHTML(r: HarnessReport): string {
  const cards = r.guardrails
    .map(
      (g) => `<div class="card ${g.status}">
      <div class="meta"><span class="phase">${escapeHTML(g.phase)}</span><span class="badge">${escapeHTML(g.status || "active")}</span></div>
      <h3>${escapeHTML(g.name)}</h3>
      <p>${escapeHTML(g.explanation)}</p>
      <div class="detail">${escapeHTML(g.detail || "")}</div>
    </div>`,
    )
    .join("\n");

  const toolRows = r.tools
    .map((t) => `<tr><td><code>${escapeHTML(t.name)}</code></td><td>${escapeHTML(t.category)}</td><td>${escapeHTML(t.purpose)}</td></tr>`)
    .join("\n");

  const playbooks = r.workflows
    .map(
      (w) => `<div class="playbook">
      <h3>${escapeHTML(w.scenario)}</h3>
      <p>${escapeHTML(w.why)}</p>
      <div><strong>CLI:</strong> <code>${escapeHTML(w.cli_example)}</code></div>
      <div><strong>MCP:</strong> <code>${escapeHTML(w.mcp_example)}</code></div>
    </div>`,
    )
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>tsjig — TypeScript / React Harness X-Ray</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #070d16; color: #e2e8f0; margin: 0; padding: 32px; line-height: 1.5; }
  h1, h2 { color: #38bdf8; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 16px; margin-bottom: 32px; }
  .card { background: #0f1c2e; border: 1px solid #1e3a5f; border-radius: 12px; padding: 16px; }
  .card.active { border-left: 4px solid #22c55e; }
  .card.on-demand { border-left: 4px solid #f59e0b; }
  .meta { display: flex; justify-content: space-between; font-size: 12px; color: #94a3b8; margin-bottom: 6px; }
  .badge { background: #1e293b; padding: 2px 8px; border-radius: 999px; color: #34d399; }
  .detail { font-size: 12px; color: #38bdf8; margin-top: 8px; }
  table { width: 100%; border-collapse: collapse; margin-bottom: 32px; background: #0f1c2e; border-radius: 10px; overflow: hidden; }
  th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid #1e3a5f; font-size: 14px; }
  th { background: #13253d; color: #38bdf8; }
  code { background: #1e293b; padding: 2px 6px; border-radius: 4px; color: #f8fafc; font-size: 13px; }
  .playbook { background: #0f1c2e; border: 1px solid #1e3a5f; border-radius: 10px; padding: 14px; margin-bottom: 12px; }
</style>
</head>
<body>
  <h1>tsjig — Deterministic Harness X-Ray (TypeScript / React / Vite)</h1>
  <p>Workspace: <code>${escapeHTML(r.workspace_dir)}</code> · Guardrails: <strong>${r.guardrails.length}</strong> · MCP Tools: <strong>${r.tools.length}</strong> · Playbooks: <strong>${r.workflows.length}</strong> · Active Rules: <strong>${r.active_rules_count}</strong></p>
  <h2>Guardrails (${r.guardrails.length})</h2>
  <div class="grid">${cards}</div>
  <h2>MCP Tool Catalog (${r.tools.length})</h2>
  <table><thead><tr><th>Tool</th><th>Category</th><th>Purpose</th></tr></thead><tbody>${toolRows}</tbody></table>
  <h2>Recommended Playbooks (${r.workflows.length})</h2>
  ${playbooks}
</body>
</html>`;
}

export function explainHarness(workspaceDir: string, scope = "all", format = "markdown"): string {
  const report = buildHarnessReport(workspaceDir, scope);
  switch (format.toLowerCase()) {
    case "json":
      return JSON.stringify(report, null, 2);
    case "mermaid":
      return formatHarnessMermaid(report);
    case "html":
      return formatHarnessHTML(report);
    case "compact":
      return [
        `tsjig (${report.workspace_dir}) | ${report.guardrails.length} guardrails | ${report.tools.length} MCP tools | ${report.workflows.length} playbooks`,
        `Tools: ${report.tools.map((t) => t.name).join(", ")}`,
        `DAG: ${report.dag_order.join(" -> ") || "(single/empty)"}`,
      ].join("\n");
    default:
      return [
        `# tsjig — Live Harness Introspection`,
        `- **Workspace:** \`${report.workspace_dir}\``,
        `- **Guardrails:** ${report.guardrails.length} | **MCP Tools:** ${report.tools.length} | **Playbooks:** ${report.workflows.length}`,
        `- **Module DAG:** ${report.dag_order.join(" -> ") || "(none)"}`,
        "",
        "## Live Flow",
        "```mermaid",
        formatHarnessMermaid(report).trim(),
        "```",
        "",
        "## MCP Tools",
        ...report.tools.map((t) => `- \`${t.name}\` (${t.category}): ${t.purpose}`),
        "",
        "## Playbooks",
        ...report.workflows.map((w) => `- **${w.scenario}**: \`${w.tool_chain.join(" -> ")}\` — ${w.why}`),
      ].join("\n");
  }
}
