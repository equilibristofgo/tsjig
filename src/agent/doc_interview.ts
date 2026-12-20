import fs from "node:fs";
import path from "node:path";
import { DocSlice, inspectDirectorySlice, resolveInternalDepsAndOrder, walkWorkspaceSourceFiles } from "./ast_inspector.js";
import { renderAntoraDocs } from "./doc_antora.js";

export const DOC_STATE_REL = ".tsjig/doc_state.json";

export interface DocSliceTelemetry {
  mode?: string;
  model?: string;
  prompt_tokens?: number;
  output_tokens?: number;
  duration_ms?: number;
}

export interface DocAnswer {
  slice_id: string;
  ast_hash?: string;
  summary: string;
  answers?: Record<string, string>;
  glossary?: Record<string, string>;
  usage_example?: string;
  telemetry?: DocSliceTelemetry;
  updated_at?: string;
}

export interface DocSliceRecord {
  slice_id: string;
  module_name: string;
  rel_dir: string;
  ast_hash: string;
  answer: DocAnswer;
}

export interface DocState {
  version: number;
  workspace_name: string;
  slices: Record<string, DocSliceRecord>;
}

export interface DocNextReport {
  status: "interview_ready" | "up_to_date";
  message: string;
  total_slices: number;
  fresh_slices: number;
  stale_slices: number;
  slice?: DocSlice;
  instructions?: string;
}

export function loadDocState(workspaceDir: string): DocState {
  const absRoot = path.resolve(workspaceDir);
  const wsName = path.basename(absRoot);
  const statePath = path.join(absRoot, DOC_STATE_REL);
  if (!fs.existsSync(statePath)) {
    return { version: 1, workspace_name: wsName, slices: {} };
  }
  const parsed = JSON.parse(fs.readFileSync(statePath, "utf-8")) as DocState;
  return {
    version: parsed.version || 1,
    workspace_name: parsed.workspace_name || wsName,
    slices: parsed.slices || {},
  };
}

export function saveDocState(workspaceDir: string, state: DocState): void {
  const absRoot = path.resolve(workspaceDir);
  const statePath = path.join(absRoot, DOC_STATE_REL);
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n", "utf-8");
}

export function scanWorkspaceDocSlices(workspaceDir: string): DocSlice[] {
  const absRoot = path.resolve(workspaceDir);
  const state = loadDocState(absRoot);
  const dirs = walkWorkspaceSourceFiles(absRoot);

  const rawSlices: DocSlice[] = [];
  for (const [dir, files] of [...dirs.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const relDir = path.relative(absRoot, dir).replace(/\\/g, "/");
    // Skip E2E/unit test directories and auto-generated OpenAPI client folders from living-docs interviews.
    if (relDir === "tests" || relDir.startsWith("tests/") || relDir.startsWith("src/api/models") || relDir.startsWith("src/api/services") || relDir.startsWith("src/api/core")) {
      continue;
    }
    const handwrittenFiles = files.filter((fp) => {
      try {
        const head = fs.readFileSync(fp, "utf-8").slice(0, 320);
        if (head.includes("generated using openapi-typescript-codegen") || (head.includes("generated") && head.includes("DO NOT EDIT"))) {
          return false;
        }
      } catch {
        // keep if unreadable
      }
      return true;
    });
    if (handwrittenFiles.length === 0) continue;
    const s = inspectDirectorySlice(absRoot, dir, handwrittenFiles);
    if (s.files.length === 0) continue;
    const rec = state.slices[s.slice_id];
    if (rec) {
      s.status = rec.ast_hash === s.ast_hash ? "fresh" : "stale";
    } else {
      s.status = "missing";
    }
    rawSlices.push(s);
  }

  const ordered = resolveInternalDepsAndOrder(absRoot, rawSlices);
  let pending = ordered.filter((s) => s.status !== "fresh").length;
  for (const s of ordered) {
    s.total_slices = ordered.length;
    if (s.status !== "fresh" && pending > 0) {
      pending--;
      s.remaining = pending;
    }
  }
  return ordered;
}

export function serializeSliceForJSON(slice: DocSlice): DocSlice {
  const { _knownSymbols: _k, _rawImports: _i, ...pub } = slice;
  return pub;
}

export function nextDocSlice(workspaceDir: string): DocNextReport {
  const slices = scanWorkspaceDocSlices(workspaceDir);
  const fresh = slices.filter((s) => s.status === "fresh").length;
  const stale = slices.length - fresh;
  const next = slices.find((s) => s.status !== "fresh");

  if (!next) {
    return {
      status: "up_to_date",
      message: `All ${slices.length} web module slice(s) are up to date with the current source structure.`,
      total_slices: slices.length,
      fresh_slices: fresh,
      stale_slices: 0,
    };
  }

  return {
    status: "interview_ready",
    message: `Slice ${next.slice_id} (${next.status}) requires documentation (${next.remaining} remaining after this).`,
    total_slices: slices.length,
    fresh_slices: fresh,
    stale_slices: stale,
    slice: serializeSliceForJSON(next),
    instructions:
      "Answer each question concisely using ONLY names present in exported_symbols or ordinary web-platform terms (HTML, CSS, DOM, JavaScript, HTTP). " +
      "Then call ts_doc_commit_slice with slice_id, ast_hash, summary, answers, optional glossary, and optional usage_example.",
  };
}

const TS_COMMON_TOKENS = new Set([
  "string", "number", "boolean", "void", "null", "undefined", "never", "unknown", "any", "object",
  "Promise", "Record", "Partial", "Required", "Pick", "Omit", "Array", "Map", "Set", "Error", "Date",
  "React", "JSX", "ReactNode", "FC", "PropsWithChildren", "useState", "useEffect", "useMemo", "useCallback", "useRef",
  "Route", "Routes", "BrowserRouter", "Zod", "OpenAPI", "AsyncAPI", "MQTT", "HTTP", "HTTPS", "JSON",
  "REST", "API", "URL", "URI", "UUID", "ID", "SQL", "AST", "DAG", "MCP", "LLM", "ADR", "CLI", "UI", "DOM",
  "Vitest", "Playwright", "TypeScript", "Vite", "Tailwind", "GET", "POST", "PUT", "DELETE", "PATCH",
  "PENDING", "COMPLETED", "COMPENSATED",
]);

function looksLikeTSExportedSymbol(s: string): boolean {
  if (s.length < 2) return false;
  if (/^use[A-Z][A-Za-z0-9_]*$/.test(s)) return true;
  if (!/^[A-Z]/.test(s)) return false;
  const hasLower = /[a-z]/.test(s);
  const hasUpperAfter = /[A-Z]/.test(s.slice(1));
  return hasLower && (hasUpperAfter || s.length >= 3) && /^[A-Za-z0-9_]+$/.test(s);
}

export function validateDocAnswer(slice: DocSlice, answer: DocAnswer): string[] {
  const texts: string[] = [answer.summary];
  for (const v of Object.values(answer.answers ?? {})) {
    texts.push(v);
  }
  const known = slice._knownSymbols ?? new Set<string>();
  const unknown = new Set<string>();
  const re = /`([^`\n]+)`/g;

  for (const txt of texts) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(txt)) !== null) {
      const raw = m[1].trim();
      if (!raw || /[\s/\\:=<>[\]{}!,;"']/.test(raw)) continue;
      const isCall = raw.endsWith("()");
      const cleaned = raw.replace(/\(\)$/, "");
      if (!cleaned || TS_COMMON_TOKENS.has(cleaned)) continue;

      if (/\.(yaml|yml|sql|json|md|adoc|toml|tsx?|jsx?|mjs|css)$/.test(cleaned)) {
        continue;
      }
      if (cleaned.includes(".")) {
        const [left, right] = cleaned.split(".", 2);
        if (left === "z" || left === "React" || left === "console" || left === "window") continue;
        if (known.has(cleaned) || (known.has(left) && known.has(right))) continue;
        unknown.add(raw);
        continue;
      }
      if (isCall || looksLikeTSExportedSymbol(cleaned)) {
        if (!known.has(cleaned)) {
          unknown.add(raw);
        }
      }
    }
  }
  return [...unknown].sort();
}

export function commitDocSlice(workspaceDir: string, answer: DocAnswer, renderAntora = true): string {
  if (!answer.slice_id?.trim()) throw new Error("slice_id is required");
  if (!answer.summary?.trim() && (!answer.answers || Object.keys(answer.answers).length === 0)) {
    throw new Error("summary or answers must be non-empty");
  }

  const slices = scanWorkspaceDocSlices(workspaceDir);
  const target = slices.find((s) => s.slice_id === answer.slice_id);
  if (!target) {
    throw new Error(`unknown slice_id ${JSON.stringify(answer.slice_id)} (run ts_doc_next_slice first)`);
  }
  if (answer.ast_hash && answer.ast_hash !== target.ast_hash) {
    throw new Error(`stale ast_hash for ${target.slice_id}: got ${answer.ast_hash}, live AST is ${target.ast_hash}`);
  }

  const unknown = validateDocAnswer(target, answer);
  if (unknown.length > 0) {
    const valid = target.exported_symbols.map((s) => s.name);
    throw new Error(
      `dead-symbol check failed for ${target.slice_id}: unknown backticked symbol(s) [${unknown.join(", ")}]; valid exported symbols: [${valid.join(", ")}]`,
    );
  }

  const normalized: DocAnswer = {
    ...answer,
    summary: answer.summary?.trim() || answer.answers?.purpose?.trim() || "",
    ast_hash: target.ast_hash,
    updated_at: new Date().toISOString(),
  };

  const state = loadDocState(workspaceDir);
  state.slices[target.slice_id] = {
    slice_id: target.slice_id,
    module_name: target.module_name,
    rel_dir: target.rel_dir,
    ast_hash: target.ast_hash,
    answer: normalized,
  };
  saveDocState(workspaceDir, state);

  let written: string[] = [];
  if (renderAntora) {
    written = renderAntoraDocs(workspaceDir);
  }
  return [
    `✅ Committed living-doc slice ${target.slice_id} (ast_hash: ${target.ast_hash})`,
    `   State saved: ${DOC_STATE_REL}`,
    written.length > 0 ? `   Antora files updated (${written.length}): ${written.join(", ")}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}
