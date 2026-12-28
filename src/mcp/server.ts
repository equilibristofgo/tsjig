import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { planImpact } from "../agent/ast_inspector.js";
import { auditContracts, generateContracts } from "../agent/contracts_audit.js";
import { analyzeTsCoverage } from "../agent/coverage.js";
import { commitDocSlice, DocAnswer, nextDocSlice, scanWorkspaceDocSlices } from "../agent/doc_interview.js";
import { DiagnosticFields, writeDiagnosticEvent } from "../agent/diagnostic_log.js";
import { writeReactMapAntoraDocs } from "../agent/doc_antora.js";
import { explainHarness } from "../agent/explain.js";
import { analyzeHTMLTagMap, renderHTMLTagMapMarkdown, searchHTMLUI } from "../agent/html_tag_map.js";
import { generateHumanBrief } from "../agent/human.js";
import { initWorkspace } from "../agent/init_workspace.js";
import { prepareVerifiedPR } from "../agent/pr_prep.js";
import { analyzeReactMap, applyReactUIInsertion, renderReactMapMarkdown, searchReactUI } from "../agent/react_map.js";
import { searchRelativeCode } from "../agent/relative_search.js";
import { addStyleRule, mineConventions, runVerificationLadder, snapshotBaseline } from "../agent/rules_engine.js";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

function diagnosticErrorFields(error: unknown): DiagnosticFields {
  const fields: DiagnosticFields = {};
  if (error instanceof Error) fields.error_name = error.name;
  if (typeof error !== "object" || error === null) return fields;

  const details = error as {
    code?: unknown;
    signal?: unknown;
    stdout?: unknown;
    stderr?: unknown;
  };
  if (typeof details.code === "string" || typeof details.code === "number") {
    fields.error_code = details.code;
  }
  if (typeof details.signal === "string") fields.signal = details.signal;
  const byteLength = (value: unknown): number | undefined => {
    if (typeof value === "string") return Buffer.byteLength(value);
    return Buffer.isBuffer(value) ? value.byteLength : undefined;
  };
  const stdoutBytes = byteLength(details.stdout);
  const stderrBytes = byteLength(details.stderr);
  if (stdoutBytes !== undefined) fields.stdout_bytes = stdoutBytes;
  if (stderrBytes !== undefined) fields.stderr_bytes = stderrBytes;
  return fields;
}

export interface RPCRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface RPCResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export interface MCPToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export function getMCPToolDefinitions(): MCPToolDef[] {
  return [
    {
      name: "ts_explain_harness",
      description: "[Live Introspection & Playbooks] Explains active TypeScript/React guardrails, binaries, rules, module DAG, and recommended tool workflows.",
      inputSchema: {
        type: "object",
        properties: {
          scope: { type: "string", description: "all | pipeline | workspace | workflows" },
          format: { type: "string", description: "markdown | compact | json | mermaid | html" },
        },
      },
    },
    {
      name: "ts_init_workspace",
      description: "[New Repo Quickstart: 0 Tokens] Bootstraps tsjig non-destructively: configures Continue by default, optionally configures Roo Code or points both MCP configs at this local tsjig checkout, and generates .tsjig/repo-map.md.",
      inputSchema: {
        type: "object",
        properties: {
          include_roo: { type: "boolean", description: "Also create .roo/mcp.json when true." },
          use_local_cli: { type: "boolean", description: "Use the CLI from this MCP server's installation instead of an npx package reference." },
        },
      },
    },
    {
      name: "ts_plan_impact",
      description: "[Phase 1: Read-Only, 0 Tokens] Uses the TypeScript Compiler API to locate target React components/hooks/types, referencing files, and topological DAG.",
      inputSchema: {
        type: "object",
        properties: { goal: { type: "string", description: "Feature or refactor goal" } },
        required: ["goal"],
      },
    },
    {
      name: "ts_react_map",
      description: "[React UI Map: Read-Only, 0 Tokens] Maps pages to components and includes direct parents, routes, selectors, JSX outlines, and searchable UI text/comments/component names.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "ts_search_react_ui",
      description: "[React UI Discovery: Read-Only, 0 Tokens] Searches UI concepts in component names, JSX text, comments, selectors, and routes; returns ranked matches, exact source line references, routes, and direct parent/child components. Search only; use ts_plan_react_ui_insertion when planning an insertion.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "UI concept, label, selector, icon name, or component name (e.g. 'menú hamburguesa')." },
          limit: { type: "number", description: "Maximum number of ranked component matches (default: 5)." },
        },
        required: ["query"],
      },
    },
    {
      name: "ts_html_tag_map",
      description: "[Vanilla HTML Tag Map: Read-Only, 0 Tokens] Renders each HTML page and template as a Mermaid tag-tree diagram with IDs, classes, accessible labels, source lines, linked scripts/styles, CSS selectors, and detected custom-element class definitions.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "ts_search_html_ui",
      description: "[Vanilla HTML UI Discovery: Read-Only, 0 Tokens] Finds page/template examples by HTML tag, ID, class, label text, CSS selector, or linked asset and returns relevant tag-tree context plus any custom-element definition source.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "HTML tag, UI concept, ID, class, accessible label, CSS selector, or asset (e.g. 'button', 'dialog', 'app-menu')." },
          limit: { type: "number", description: "Maximum number of ranked page/template matches (default: 5)." },
        },
        required: ["query"],
      },
    },
    {
      name: "ts_suggest_react_simplifications",
      description: "[React Simplification: Read-Only + Local SLM] Finds similar JSX shapes using the TypeScript AST, returning every bounded source occurrence with line/column and offsets plus overlap links. It can ask a local SLM for component extraction suggestions; never writes source files.",
      inputSchema: {
        type: "object",
        properties: {
          target_component: { type: "string", description: "Exact React component name or source file (e.g. Dashboard or src/pages/Dashboard.tsx)." },
          max_candidates: { type: "number", description: "Maximum repeated JSX candidates sent to the local SLM (default: 3, max: 5)." },
        },
        required: ["target_component"],
      },
    },
    {
      name: "ts_plan_react_ui_insertion",
      description: "[React UI Insertion Planner + Refactor Preflight] Plans the insertion without writing. For large targets, returns size and all bounded AST-detected repeated JSX occurrences with source ranges and overlap links, so the host model can propose a focused refactor without loading the full file. No SLM call is made by this planner. Re-plan after any edit; malformed JSX is rejected.",
      inputSchema: {
        type: "object",
        properties: {
          target_component: { type: "string", description: "Exact React component name or source file (e.g. FleetShadowDashboard or src/pages/FleetShadowDashboard.tsx)." },
          query: { type: "string", description: "UI behavior or existing pattern to search for (e.g. 'menú hamburguesa')." },
          limit: { type: "number", description: "Maximum related UI pattern matches (default: 5)." },
        },
        required: ["target_component", "query"],
      },
    },
    {
      name: "ts_apply_react_ui_insertion",
      description: "[React UI Insertion Editor: Writes File] Applies and validates the planned JSX insertion. Refuses large targets unless confirm_large_target=true follows an explicit user choice, and refuses broken JSX.",
      inputSchema: {
        type: "object",
        properties: {
          target_component: { type: "string", description: "Exact React component name or source file (e.g. FleetShadowDashboard or src/pages/FleetShadowDashboard.tsx)." },
          query: { type: "string", description: "UI behavior or existing pattern to search for (e.g. 'menú hamburguesa')." },
          snippet: { type: "string", description: "JSX snippet to insert at the planned insertion point." },
          limit: { type: "number", description: "Maximum related UI pattern matches (default: 5)." },
          confirm_large_target: { type: "boolean", description: "Set true only after the user explicitly chooses to proceed without refactoring a large target." },
        },
        required: ["target_component", "query", "snippet"],
      },
    },
    {
      name: "ts_react_map_antora",
      description: "[React UI Map → Antora] Writes the route/component map, searchable component index, and module nav.adoc. Preserves an existing antora.yml (creates one only if absent).",
      inputSchema: {
        type: "object",
        properties: {
          out_dir: { type: "string", description: "Antora output directory relative to the workspace (default: docs)." },
          module_name: { type: "string", description: "Antora module name (default: ROOT)." },
        },
      },
    },
    {
      name: "ts_ast_skeleton",
      description: "[Phase 2 Context: 0 Tokens] Extracts compact exported TypeScript/React AST signatures for a module slice_id.",
      inputSchema: {
        type: "object",
        properties: { slice_id: { type: "string", description: "Module slice_id (e.g. mod:src/hooks)" } },
        required: ["slice_id"],
      },
    },
    {
      name: "ts_verify",
      description: "[Phase 3: Verification Ladder, 0 Tokens] Runs tsc --noEmit, eslint, .tsjig AST rules + Shrinking Baseline, and unit tests, returning a Guardrail Receipt.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "ts_analyze_coverage",
      description: "[Coverage Analysis: Read-Only, 0 Tokens] Runs Vitest coverage (json-summary) and returns total coverage percentages plus lowest-covered TS/React files.",
      inputSchema: {
        type: "object",
        properties: {
          filter: { type: "string", description: "Optional test file or pattern filter." },
        },
      },
    },
    {
      name: "ts_human_brief",
      description: "[Human Workbench Mode: 0 Tokens] Writes .tsjig_human_prompt.md with clickable file:// links to symbols, callers, rules, glossary, and test commands.",
      inputSchema: {
        type: "object",
        properties: { goal: { type: "string", description: "Feature or refactor goal for the developer" } },
        required: ["goal"],
      },
    },
    {
      name: "ts_search_relative_code",
      description: "[Level 0 Discovery: 0 Tokens] BM25+trigram search across both TS/React AST symbols and verified living docs/glossary.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string" },
          target_type: { type: "string" },
          limit: { type: "number" },
        },
        required: ["query"],
      },
    },
    {
      name: "ts_add_style_rule",
      description: "[Architecture Harness] Adds a prescriptive architectural rule with optional Canonical example pointer to .tsjig/rules.json.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          description: { type: "string" },
          pattern: { type: "string" },
          message: { type: "string" },
          scope_regex: { type: "string" },
          exclude_regex: { type: "string" },
          canonical_example: { type: "string" },
          severity: { type: "string" },
        },
        required: ["name", "pattern", "message"],
      },
    },
    {
      name: "ts_baseline_snapshot",
      description: "[Legacy Shrinking Baseline: 0 Tokens] Freezes existing rule violations into .tsjig/baseline.json so only new violations block.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "ts_mine_conventions",
      description: "[Git Convention Mining: 0 Tokens] Mines competing TS/React idioms from AST ('Git proposes, the human decides').",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "ts_doc_next_slice",
      description: "[Living Docs Interview: Read-Only, 0 Tokens] Returns the next missing/stale JavaScript/TypeScript/HTML/CSS web module slice with structural traits and targeted questions.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "ts_doc_commit_slice",
      description: "[Living Docs Interview: Verify & Render] Validates LLM answer against TS AST (dead-symbol check), updates .tsjig/doc_state.json, and renders Antora docs.",
      inputSchema: {
        type: "object",
        properties: {
          answer_json: { type: "string" },
          render_antora: { type: "boolean" },
        },
        required: ["answer_json"],
      },
    },
    {
      name: "ts_doc_auto",
      description: "[Living Docs Batch Generator] Documents one missing/stale JavaScript/TypeScript/HTML/CSS module per call to stay within MCP client timeouts. Returns the pending count; call again until pending is zero, then Antora is rendered.",
      inputSchema: {
        type: "object",
        properties: {
          out_dir: { type: "string", description: "Antora output directory relative to workspace (default: 'docs')." },
          module_name: { type: "string", description: "Antora module name (default: 'ROOT'; e.g. 'tech-frontend')." },
        },
      },
    },
    {
      name: "ts_audit_contracts",
      description: "[Contracts, Security & Bundle Audit: 0 Tokens] Audits OpenAPI route drift, AsyncAPI/MQTT topic drift, secrets, React XSS sinks, and JS bundle size.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "ts_generate_contracts",
      description: "[Contract-First Codegen: 0 Tokens] Runs OpenAPI/Zod codegen (npm run generate-api) and optionally writes noDirectFetchOutsideApi rules.",
      inputSchema: {
        type: "object",
        properties: { enforce_rules: { type: "boolean" } },
      },
    },
    {
      name: "ts_prepare_pr",
      description: "[Verified PR Delivery: Read-Only, 0 Tokens] Verifies tsc, tests, secret scan, and living-docs freshness to draft a PR requiring human sign-off.",
      inputSchema: {
        type: "object",
        properties: { title: { type: "string" } },
      },
    },
    {
      name: "ts_set_phase",
      description: "[Dynamic Context Router] Switches the active MCP tool phase ('design', 'build', 'delivery', 'all') and emits notifications/tools/list_changed so small local LLMs load only ~8-10 schemas instead of 23 (~60% schema token savings).",
      inputSchema: {
        type: "object",
        properties: {
          phase: { type: "string", enum: ["design", "build", "delivery", "all"], description: "Target workflow phase." },
        },
        required: ["phase"],
      },
    },
  ];
}

export type MCPPhase = "all" | "learning" | "design" | "build" | "delivery";

const PHASE_TOOLS: Record<Exclude<MCPPhase, "all">, Set<string>> = {
  learning: new Set([
    "ts_set_phase",
    "ts_explain_harness",
    "ts_plan_impact",
    "ts_react_map",
    "ts_search_react_ui",
    "ts_html_tag_map",
    "ts_search_html_ui",
    "ts_ast_skeleton",
    "ts_search_relative_code",
    "ts_mine_conventions",
  ]),
  design: new Set([
    "ts_set_phase",
    "ts_explain_harness",
    "ts_init_workspace",
    "ts_plan_impact",
    "ts_react_map",
    "ts_search_react_ui",
    "ts_html_tag_map",
    "ts_search_html_ui",
    "ts_suggest_react_simplifications",
    "ts_plan_react_ui_insertion",
    "ts_ast_skeleton",
    "ts_search_relative_code",
    "ts_human_brief",
  ]),
  build: new Set([
    "ts_set_phase",
    "ts_plan_react_ui_insertion",
    "ts_apply_react_ui_insertion",
    "ts_verify",
    "ts_analyze_coverage",
    "ts_add_style_rule",
    "ts_baseline_snapshot",
    "ts_mine_conventions",
    "ts_search_relative_code",
  ]),
  delivery: new Set([
    "ts_set_phase",
    "ts_verify",
    "ts_doc_next_slice",
    "ts_doc_commit_slice",
    "ts_doc_auto",
    "ts_react_map_antora",
    "ts_audit_contracts",
    "ts_generate_contracts",
    "ts_prepare_pr",
  ]),
};

export function normalizeMCPPhase(raw?: string): MCPPhase {
  const v = (raw || "").trim().toLowerCase();
  if (v === "learning" || v === "learn") return "learning";
  if (v === "design" || v === "build" || v === "delivery" || v === "all") return v;
  return "design";
}

export class TsjigMCPServer {
  private phase: MCPPhase;

  constructor(
    private readonly workspaceDir: string,
    private readonly onNotify?: (notification: { jsonrpc: "2.0"; method: string; params?: Record<string, unknown> }) => void,
    initialPhase?: string,
  ) {
    this.phase = normalizeMCPPhase(initialPhase ?? process.env.TSJIG_MCP_PHASE);
  }

  getPhase(): MCPPhase {
    return this.phase;
  }

  getActiveTools(): MCPToolDef[] {
    const all = getMCPToolDefinitions();
    if (this.phase === "all") return all;
    const allowed = PHASE_TOOLS[this.phase];
    return all.filter((t) => allowed.has(t.name));
  }

  setPhase(nextPhase: string): { phase: MCPPhase; active_tools: number; total_tools: number; tools: string[] } {
    this.phase = normalizeMCPPhase(nextPhase);
    this.onNotify?.({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    const active = this.getActiveTools();
    return {
      phase: this.phase,
      active_tools: active.length,
      total_tools: getMCPToolDefinitions().length,
      tools: active.map((t) => t.name),
    };
  }

  handleRequest(req: RPCRequest): RPCResponse | null {
    if (req.id === undefined || req.id === null) {
      return null;
    }

    switch (req.method) {
      case "ping":
        return { jsonrpc: "2.0", id: req.id, result: {} };
      case "resources/list":
        return { jsonrpc: "2.0", id: req.id, result: { resources: [] } };
      case "resources/templates/list":
        return { jsonrpc: "2.0", id: req.id, result: { resourceTemplates: [] } };
      case "prompts/list":
        return {
          jsonrpc: "2.0",
          id: req.id,
          result: {
            prompts: [
              {
                name: "tsjig_learn",
                description: "Phase 0 (Learning): Explore codebase structure, React/HTML UI maps, AST skeletons, and conventions.",
                arguments: [{ name: "topic", description: "Concept, component, or module to explore", required: false }],
              },
              {
                name: "tsjig_design",
                description: "Phase 1 (Design): Plan impact, inspect React UI map, and locate JSX insertion points.",
                arguments: [{ name: "goal", description: "Feature or UI change goal", required: true }],
              },
              {
                name: "tsjig_build",
                description: "Phase 2 (Build): Switch to build phase, apply changes, and run ts_verify.",
                arguments: [{ name: "target", description: "Target component or file", required: false }],
              },
              {
                name: "tsjig_delivery",
                description: "Phase 3 (Delivery): Audit contracts, update Antora docs, and prepare a verified PR.",
                arguments: [{ name: "title", description: "PR title", required: false }],
              },
              {
                name: "tsjig_insert_ui",
                description: "Insert a React UI component into a target page/component using AST-validated insertion.",
                arguments: [
                  { name: "target_component", description: "Target React component or file", required: true },
                  { name: "query", description: "UI pattern to search (e.g. 'menú hamburguesa')", required: true },
                ],
              },
            ],
          },
        };
      case "prompts/get": {
        const pname = String(req.params?.name || "");
        const pargs = (req.params?.arguments as Record<string, unknown>) || {};
        const promptTexts: Record<string, string> = {
          tsjig_learn: `Switch to learning phase with ts_set_phase(phase="learning") (call MCP tools directly; do NOT run tsjig via bash). Use ts_search_relative_code, ts_search_react_ui, ts_search_html_ui, ts_ast_skeleton, and ts_mine_conventions${pargs.topic ? ` to explore "${String(pargs.topic)}"` : " to explore the repository structure"} before proposing edits.`,
          tsjig_design: `Use ts_plan_impact(goal="${String(pargs.goal || "")}") and ts_search_react_ui to locate the target component before editing.`,
          tsjig_build: `Switch to build phase with ts_set_phase(phase="build"), apply edits${pargs.target ? ` on ${String(pargs.target)}` : ""}, and run ts_verify().`,
          tsjig_delivery: `Switch to delivery phase with ts_set_phase(phase="delivery"), run ts_audit_contracts(), and prepare the PR${pargs.title ? ` titled "${String(pargs.title)}"` : ""} with ts_prepare_pr().`,
          tsjig_insert_ui: `1. Call ts_plan_react_ui_insertion(target_component="${String(pargs.target_component || "")}", query="${String(pargs.query || "")}").\n2. If preflight.requires_user_decision is true, show the measured size and refactor options, then wait for the user's choice. If they choose a refactor, change only that selected area and re-plan; if they choose to proceed, pass confirm_large_target=true to apply.\n3. Switch to build phase if needed, call ts_apply_react_ui_insertion with the JSX snippet, add recommended imports, and run ts_verify().`,
        };
        const text = promptTexts[pname];
        if (!text) {
          return { jsonrpc: "2.0", id: req.id, error: { code: -32602, message: `Unknown prompt '${pname}'` } };
        }
        return {
          jsonrpc: "2.0",
          id: req.id,
          result: {
            description: pname,
            messages: [{ role: "user", content: { type: "text", text } }],
          },
        };
      }
      case "initialize":
        return {
          jsonrpc: "2.0",
          id: req.id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: { listChanged: true }, prompts: {} },
            serverInfo: { name: "tsjig", version: "1.0.0" },
          },
        };
      case "tools/list":
        return { jsonrpc: "2.0", id: req.id, result: { tools: this.getActiveTools() } };
      case "tools/call": {
        const name = String(req.params?.name || "");
        const args = (req.params?.arguments as Record<string, unknown>) || {};
        const startedAt = Date.now();
        writeDiagnosticEvent("mcp_tool_started", {
          request_id: req.id,
          tool: name,
          phase: this.phase,
        });
        try {
          const text = this.callTool(name, args);
          writeDiagnosticEvent("mcp_tool_finished", {
            request_id: req.id,
            tool: name,
            phase: this.phase,
            status: "success",
            duration_ms: Date.now() - startedAt,
          });
          return {
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text }], isError: false },
          };
        } catch (err: unknown) {
          writeDiagnosticEvent("mcp_tool_finished", {
            request_id: req.id,
            tool: name,
            phase: this.phase,
            status: "error",
            duration_ms: Date.now() - startedAt,
            ...diagnosticErrorFields(err),
          });
          const msg = err instanceof Error ? err.message : String(err);
          return {
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text: `Tool error: ${msg}` }], isError: true },
          };
        }
      }
      default:
        return { jsonrpc: "2.0", id: req.id, error: { code: -32601, message: `method '${req.method}' not found` } };
    }
  }

  private callTool(name: string, args: Record<string, unknown>): string {
    const ws = this.workspaceDir;
    switch (name) {
      case "ts_explain_harness":
        return explainHarness(ws, String(args.scope || "all"), String(args.format || "markdown"));
      case "ts_init_workspace":
        return JSON.stringify(
          initWorkspace(ws, {
            includeRoo: args.include_roo === true,
            cliScriptPath: args.use_local_cli === true ? path.resolve(moduleDir, "../cli/main.js") : undefined,
          }),
          null,
          2,
        );
      case "ts_plan_impact":
        return JSON.stringify(planImpact(ws, String(args.goal || "")), null, 2);
      case "ts_react_map":
        return renderReactMapMarkdown(analyzeReactMap(ws));
      case "ts_search_react_ui":
        return JSON.stringify(
          searchReactUI(ws, String(args.query || ""), Number(args.limit || 5)),
          null,
          2,
        );
      case "ts_html_tag_map":
        return renderHTMLTagMapMarkdown(analyzeHTMLTagMap(ws));
      case "ts_search_html_ui":
        return JSON.stringify(
          searchHTMLUI(ws, String(args.query || ""), Number(args.limit || 5)),
          null,
          2,
        );
      case "ts_suggest_react_simplifications": {
        const target = String(args.target_component || "");
        const maxCandidates = Number(args.max_candidates || 3);
        const cliEntry = path.resolve(moduleDir, "../cli/main.js");
        const output = execFileSync(
          process.execPath,
          [
            cliEntry,
            "--react-simplify",
            target,
            "--react-simplify-limit",
            String(maxCandidates),
            "--workspace",
            ws,
          ],
          { encoding: "utf-8", timeout: 300_000, env: process.env },
        );
        return output.trim();
      }
      case "ts_plan_react_ui_insertion": {
        const cliEntry = path.resolve(moduleDir, "../cli/main.js");
        const output = execFileSync(
          process.execPath,
          [
            cliEntry,
            "--plan-react-ui-insertion",
            "--target-component",
            String(args.target_component || ""),
            "--query",
            String(args.query || ""),
            "--limit",
            String(args.limit || 5),
            "--workspace",
            ws,
          ],
          { encoding: "utf-8", timeout: 300_000, env: process.env },
        );
        return output.trim();
      }
      case "ts_apply_react_ui_insertion":
        return JSON.stringify(
          applyReactUIInsertion(
            ws,
            String(args.target_component || ""),
            String(args.query || ""),
            String(args.snippet || ""),
            Number(args.limit || 5),
            args.confirm_large_target === true,
          ),
          null,
          2,
        );
      case "ts_react_map_antora":
        return JSON.stringify(
          writeReactMapAntoraDocs(ws, {
            outDir: String(args.out_dir || "docs"),
            moduleName: String(args.module_name || "ROOT"),
          }),
          null,
          2,
        );
      case "ts_ast_skeleton": {
        const sid = String(args.slice_id || "");
        const slices = scanWorkspaceDocSlices(ws);
        const found = slices.find((s) => s.slice_id === sid) ?? slices[0];
        if (!found) throw new Error("No TypeScript/React slices found in workspace");
        return found.code_skeleton || "// (no exported symbols)";
      }
      case "ts_verify":
        return JSON.stringify(runVerificationLadder(ws), null, 2);
      case "ts_analyze_coverage":
        return JSON.stringify(analyzeTsCoverage(ws, String(args.filter || "")), null, 2);
      case "ts_human_brief": {
        const res = generateHumanBrief(ws, String(args.goal || ""));
        return `✅ Wrote ${res.file_path}\n\n${res.markdown}`;
      }
      case "ts_search_relative_code":
        return JSON.stringify(
          searchRelativeCode(ws, String(args.query || ""), String(args.target_type || ""), Number(args.limit || 5)),
          null,
          2,
        );
      case "ts_add_style_rule":
        return addStyleRule(ws, {
          name: String(args.name || ""),
          description: String(args.description || ""),
          pattern: String(args.pattern || ""),
          message: String(args.message || ""),
          scope_regex: args.scope_regex ? String(args.scope_regex) : undefined,
          exclude_regex: args.exclude_regex ? String(args.exclude_regex) : undefined,
          canonical_example: args.canonical_example ? String(args.canonical_example) : undefined,
          severity: args.severity === "warning" ? "warning" : "error",
        });
      case "ts_baseline_snapshot":
        return snapshotBaseline(ws).message;
      case "ts_mine_conventions":
        return JSON.stringify(mineConventions(ws), null, 2);
      case "ts_doc_next_slice":
        return JSON.stringify(nextDocSlice(ws), null, 2);
      case "ts_doc_commit_slice": {
        const ans = JSON.parse(String(args.answer_json || "{}")) as DocAnswer;
        const render = args.render_antora === undefined ? true : Boolean(args.render_antora);
        return commitDocSlice(ws, ans, render);
      }
      case "ts_doc_auto": {
        const outDir = String(args.out_dir || "docs");
        const moduleName = String(args.module_name || "ROOT");
        const cliEntry = path.resolve(moduleDir, "../cli/main.js");
        const out = execFileSync(
          process.execPath,
          [
            cliEntry,
            "--doc-auto",
            "--workspace",
            ws,
            "--doc-out",
            outDir,
            "--doc-module",
            moduleName,
            "--doc-max-slices",
            "1",
            "--doc-request-timeout-ms",
            "45000",
          ],
          { encoding: "utf-8", timeout: 55_000, env: process.env }
        );
        return out.trim();
      }
      case "ts_audit_contracts":
        return JSON.stringify(auditContracts(ws), null, 2);
      case "ts_generate_contracts":
        return JSON.stringify(generateContracts(ws, Boolean(args.enforce_rules)), null, 2);
      case "ts_prepare_pr":
        return JSON.stringify(prepareVerifiedPR(ws, String(args.title || "")), null, 2);
      case "ts_set_phase":
        return JSON.stringify(this.setPhase(String(args.phase || "all")), null, 2);
      default:
        throw new Error(`tool '${name}' not found`);
    }
  }

  serveStdio(): Promise<void> {
    const wireLog = process.env.MCP_WIRE_LOG || "";
    const logWire = (dir: string, payload: string) => {
      if (!wireLog) return;
      fs.appendFileSync(wireLog, `${dir} ${payload}\n`, "utf-8");
    };

    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    return new Promise((resolve) => {
      rl.on("line", (line) => {
        if (!line.trim()) return;
        logWire("<<<", line);
        let req: RPCRequest;
        try {
          req = JSON.parse(line) as RPCRequest;
        } catch {
          return;
        }
        const resp = this.handleRequest(req);
        if (resp) {
          const out = JSON.stringify(resp);
          logWire(">>>", out);
          process.stdout.write(out + "\n");
        }
      });
      rl.on("close", () => resolve());
    });
  }
}
