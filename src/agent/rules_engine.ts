import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { isTestFileName, walkWorkspaceTSFiles } from "./ast_inspector.js";

export interface StyleRuleSpec {
  name: string;
  description: string;
  pattern: string;
  message: string;
  scope_regex?: string;
  exclude_regex?: string;
  canonical_example?: string;
  severity?: "error" | "warning";
  file?: string;
  line?: number;
}

export interface RuleViolation {
  rule: string;
  file: string;
  line: number;
  message: string;
  canonical_example?: string;
  fingerprint: string;
  snippet: string;
}

export interface BaselineEntry {
  rule: string;
  file: string;
  fingerprint: string;
  message: string;
}

export interface BaselineFile {
  version: number;
  created_at: string;
  entries: BaselineEntry[];
}

export interface ConventionProposal {
  id: string;
  category: string;
  dominant_pattern: string;
  competing_pattern: string;
  dominant_count: number;
  competing_count: number;
  recommendation: string;
  suggested_rule?: StyleRuleSpec;
}

export interface ReceiptEntry {
  id: string;
  name: string;
  status: "passed" | "healed" | "skipped" | "failed" | "info";
  detail?: string;
}

export interface VerificationReport {
  workspace_dir: string;
  passed: boolean;
  receipt: string;
  entries: ReceiptEntry[];
  new_violations: RuleViolation[];
  baseline_suppressed: number;
  baseline_shrunk_by: number;
}

const RULES_JSON_REL = ".tsjig/rules.json";
const BASELINE_REL = ".tsjig/baseline.json";

export function defaultBuiltinRules(): StyleRuleSpec[] {
  return [
    {
      name: "noAnyType",
      description: "Disallows explicit 'any' type annotations to preserve strict TypeScript guarantees.",
      pattern: "\\b(:\\s*any\\b|as\\s+any\\b|<any>)",
      message: "Avoid explicit 'any'; use 'unknown' with a Zod schema or TypeScript type guard instead.",
      exclude_regex: "\\.(test|spec)\\.(ts|tsx)$",
      severity: "warning",
      file: "builtin",
      line: 1,
    },
    {
      name: "noDangerouslySetInnerHTML",
      description: "Blocks raw HTML injection sinks in React components to prevent XSS.",
      pattern: "dangerouslySetInnerHTML",
      message: "Avoid dangerouslySetInnerHTML in React components; render structured JSX or sanitize explicitly.",
      exclude_regex: "\\.(test|spec)\\.(ts|tsx)$",
      severity: "error",
      file: "builtin",
      line: 1,
    },
  ];
}

export function loadWorkspaceRules(workspaceDir: string): StyleRuleSpec[] {
  const absRoot = path.resolve(workspaceDir);
  const rulesPath = path.join(absRoot, RULES_JSON_REL);
  const rules: StyleRuleSpec[] = [];

  if (fs.existsSync(rulesPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(rulesPath, "utf-8")) as StyleRuleSpec[];
      if (Array.isArray(parsed)) {
        for (let i = 0; i < parsed.length; i++) {
          rules.push({ ...parsed[i], file: RULES_JSON_REL, line: i + 1 });
        }
      }
    } catch {
      // ignore malformed rules.json
    }
  }
  return rules;
}

export function addStyleRule(workspaceDir: string, spec: StyleRuleSpec): string {
  if (!spec.name || !spec.pattern || !spec.message) {
    throw new Error("name, pattern, and message are required for a style rule");
  }
  // Validate regex
  new RegExp(spec.pattern);
  if (spec.scope_regex) new RegExp(spec.scope_regex);
  if (spec.exclude_regex) new RegExp(spec.exclude_regex);

  const absRoot = path.resolve(workspaceDir);
  const rulesPath = path.join(absRoot, RULES_JSON_REL);
  fs.mkdirSync(path.dirname(rulesPath), { recursive: true });

  const existing = loadWorkspaceRules(absRoot).map(({ file: _f, line: _l, ...rest }) => rest);
  const idx = existing.findIndex((r) => r.name === spec.name);
  const cleanSpec: StyleRuleSpec = {
    name: spec.name,
    description: spec.description || spec.message,
    pattern: spec.pattern,
    message: spec.canonical_example ? `${spec.message} (Canonical example: ${spec.canonical_example})` : spec.message,
    scope_regex: spec.scope_regex || undefined,
    exclude_regex: spec.exclude_regex || undefined,
    canonical_example: spec.canonical_example || undefined,
    severity: spec.severity || "error",
  };
  if (idx >= 0) {
    existing[idx] = cleanSpec;
  } else {
    existing.push(cleanSpec);
  }
  fs.writeFileSync(rulesPath, JSON.stringify(existing, null, 2) + "\n", "utf-8");
  return `Added/updated rule '${cleanSpec.name}' in ${RULES_JSON_REL}${cleanSpec.canonical_example ? ` (Canonical example: ${cleanSpec.canonical_example})` : ""}`;
}

export function computeViolationFingerprint(rule: string, relFile: string, lineText: string): string {
  const norm = lineText.replace(/\s+/g, " ").trim();
  return crypto.createHash("sha256").update(`${rule}|${relFile}|${norm}`).digest("hex").slice(0, 16);
}

export function evaluateWorkspaceRules(workspaceDir: string, includeBuiltins = true): RuleViolation[] {
  const absRoot = path.resolve(workspaceDir);
  const customRules = loadWorkspaceRules(absRoot);
  const rules = includeBuiltins ? [...defaultBuiltinRules(), ...customRules] : customRules;
  if (rules.length === 0) return [];

  const dirs = walkWorkspaceTSFiles(absRoot);
  const violations: RuleViolation[] = [];

  for (const [, files] of dirs) {
    for (const fullPath of files) {
      const relFile = path.relative(absRoot, fullPath).replace(/\\/g, "/");
      const content = fs.readFileSync(fullPath, "utf-8");
      const lines = content.split("\n");

      for (const rule of rules) {
        if (rule.scope_regex && !new RegExp(rule.scope_regex).test(relFile)) continue;
        if (rule.exclude_regex && new RegExp(rule.exclude_regex).test(relFile)) continue;
        const re = new RegExp(rule.pattern);
        for (let i = 0; i < lines.length; i++) {
          const ln = lines[i];
          if (ln.trim().startsWith("//") || ln.trim().startsWith("*")) continue;
          if (re.test(ln)) {
            violations.push({
              rule: rule.name,
              file: relFile,
              line: i + 1,
              message: rule.message,
              canonical_example: rule.canonical_example,
              fingerprint: computeViolationFingerprint(rule.name, relFile, ln),
              snippet: ln.trim(),
            });
          }
        }
      }
    }
  }
  return violations;
}

export function snapshotBaseline(workspaceDir: string): { count: number; message: string } {
  const absRoot = path.resolve(workspaceDir);
  const violations = evaluateWorkspaceRules(absRoot, true);
  const baselinePath = path.join(absRoot, BASELINE_REL);
  fs.mkdirSync(path.dirname(baselinePath), { recursive: true });

  const file: BaselineFile = {
    version: 1,
    created_at: new Date().toISOString(),
    entries: violations.map((v) => ({
      rule: v.rule,
      file: v.file,
      fingerprint: v.fingerprint,
      message: v.message,
    })),
  };
  fs.writeFileSync(baselinePath, JSON.stringify(file, null, 2) + "\n", "utf-8");
  return {
    count: file.entries.length,
    message: `Shrinking Baseline snapshot saved to ${BASELINE_REL} with ${file.entries.length} frozen violation(s).`,
  };
}

export function applyShrinkingBaseline(
  workspaceDir: string,
  liveViolations: RuleViolation[],
): { newViolations: RuleViolation[]; suppressed: number; shrunkBy: number } {
  const absRoot = path.resolve(workspaceDir);
  const baselinePath = path.join(absRoot, BASELINE_REL);
  if (!fs.existsSync(baselinePath)) {
    return { newViolations: liveViolations, suppressed: 0, shrunkBy: 0 };
  }
  const base = JSON.parse(fs.readFileSync(baselinePath, "utf-8")) as BaselineFile;
  const baseSet = new Set(base.entries.map((e) => e.fingerprint));
  const liveSet = new Set(liveViolations.map((v) => v.fingerprint));

  const newViolations: RuleViolation[] = [];
  let suppressed = 0;
  for (const v of liveViolations) {
    if (baseSet.has(v.fingerprint)) {
      suppressed++;
    } else {
      newViolations.push(v);
    }
  }

  // Automatically shrink baseline when legacy violations were cleaned up
  const remaining = base.entries.filter((e) => liveSet.has(e.fingerprint));
  const shrunkBy = base.entries.length - remaining.length;
  if (shrunkBy > 0) {
    base.entries = remaining;
    fs.writeFileSync(baselinePath, JSON.stringify(base, null, 2) + "\n", "utf-8");
  }
  return { newViolations, suppressed, shrunkBy };
}

export function mineConventions(workspaceDir: string): {
  workspace_dir: string;
  files_scanned: number;
  proposals: ConventionProposal[];
} {
  const absRoot = path.resolve(workspaceDir);
  const dirs = walkWorkspaceTSFiles(absRoot);

  let filesScanned = 0;
  let ifaceCount = 0;
  let typeAliasCount = 0;
  let rawFetchCount = 0;
  let apiClientImports = 0;
  let consoleLogCount = 0;
  let anyCount = 0;
  let zodCount = 0;

  for (const [, files] of dirs) {
    for (const fullPath of files) {
      if (isTestFileName(path.basename(fullPath))) continue;
      filesScanned++;
      const content = fs.readFileSync(fullPath, "utf-8");
      const sf = ts.createSourceFile(fullPath, content, ts.ScriptTarget.Latest, true, fullPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

      const walk = (n: ts.Node) => {
        if (ts.isInterfaceDeclaration(n)) ifaceCount++;
        if (ts.isTypeAliasDeclaration(n)) typeAliasCount++;
        if (n.kind === ts.SyntaxKind.AnyKeyword) anyCount++;
        if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
          const spec = n.moduleSpecifier.text;
          if (spec.includes("/api") || spec.startsWith("@/api")) apiClientImports++;
        }
        if (ts.isCallExpression(n)) {
          const t = n.expression.getText(sf);
          if (t === "fetch") rawFetchCount++;
          if (t === "console.log") consoleLogCount++;
          if (t.startsWith("z.")) zodCount++;
        }
        ts.forEachChild(n, walk);
      };
      walk(sf);
    }
  }

  const proposals: ConventionProposal[] = [];

  if (apiClientImports > 0 && rawFetchCount > 0) {
    proposals.push({
      id: "contract_first_api_client",
      category: "api",
      dominant_pattern: "typed src/api client",
      competing_pattern: "raw fetch()",
      dominant_count: apiClientImports,
      competing_count: rawFetchCount,
      recommendation: "Enforce generated OpenAPI client calls and ban raw fetch() outside src/api/.",
      suggested_rule: {
        name: "noDirectFetchOutsideApi",
        description: "Forces HTTP calls through the typed OpenAPI client in src/api/.",
        pattern: "\\bfetch\\s*\\(",
        exclude_regex: "(^src/api/|\\.(test|spec)\\.(ts|tsx)$)",
        message: "Do not call fetch() directly; use the typed OpenAPI client in src/api/.",
        severity: "error",
      },
    });
  }

  if (consoleLogCount > 0) {
    proposals.push({
      id: "no_console_log",
      category: "logging",
      dominant_pattern: "structured logger / silent production",
      competing_pattern: "console.log()",
      dominant_count: Math.max(filesScanned - consoleLogCount, 0),
      competing_count: consoleLogCount,
      recommendation: "Ban console.log() in production source files and freeze legacy occurrences via Shrinking Baseline.",
      suggested_rule: {
        name: "noConsoleLogInProd",
        description: "Prevents stray console.log statements in production UI code.",
        pattern: "\\bconsole\\.log\\s*\\(",
        exclude_regex: "\\.(test|spec)\\.(ts|tsx)$",
        message: "Remove console.log() in production code or use an injected logger.",
        severity: "warning",
      },
    });
  }

  if (anyCount > 0) {
    proposals.push({
      id: "strict_no_any",
      category: "typing",
      dominant_pattern: "strict TypeScript / Zod schemas",
      competing_pattern: "explicit 'any'",
      dominant_count: Math.max(zodCount + ifaceCount, 1),
      competing_count: anyCount,
      recommendation: "Replace explicit 'any' with 'unknown' + Zod schema parsing.",
    });
  }

  if (ifaceCount > 0 && typeAliasCount > 0) {
    const dom = ifaceCount >= typeAliasCount ? "interface" : "type";
    proposals.push({
      id: "object_type_style",
      category: "style",
      dominant_pattern: dom,
      competing_pattern: dom === "interface" ? "type" : "interface",
      dominant_count: Math.max(ifaceCount, typeAliasCount),
      competing_count: Math.min(ifaceCount, typeAliasCount),
      recommendation: `Codebase leans toward '${dom}' (${Math.max(ifaceCount, typeAliasCount)} vs ${Math.min(ifaceCount, typeAliasCount)}); human decides whether to codify.`,
    });
  }

  return { workspace_dir: absRoot, files_scanned: filesScanned, proposals };
}

export function formatReceipt(entries: ReceiptEntry[]): string {
  const icons: Record<ReceiptEntry["status"], string> = {
    passed: "✓",
    healed: "🔧",
    skipped: "⊘",
    failed: "✗",
    info: "ℹ",
  };
  return (
    "📋 Guardrail Receipt: " +
    entries
      .map((e) => `${e.name} ${icons[e.status]}${e.detail ? ` [${e.detail}]` : ""}`)
      .join(" | ")
  );
}

export function runVerificationLadder(workspaceDir: string): VerificationReport {
  const absRoot = path.resolve(workspaceDir);
  const entries: ReceiptEntry[] = [];
  let passed = true;

  // 1. TypeScript compiler check (tsc --noEmit)
  const hasTsConfig = fs.existsSync(path.join(absRoot, "tsconfig.json"));
  if (hasTsConfig) {
    try {
      const tscBin = findLocalOrGlobalBin(absRoot, "tsc");
      if (tscBin) {
        execFileSync(tscBin, ["--noEmit"], { cwd: absRoot, stdio: "pipe", timeout: 30000 });
        entries.push({ id: "tsc", name: "tsc --noEmit", status: "passed" });
      } else {
        entries.push({ id: "tsc", name: "tsc --noEmit", status: "skipped", detail: "tsc not found" });
      }
    } catch (e: unknown) {
      passed = false;
      const errOut = extractExecErr(e);
      entries.push({ id: "tsc", name: "tsc --noEmit", status: "failed", detail: errOut });
    }
  } else {
    entries.push({ id: "tsc", name: "tsc --noEmit", status: "skipped", detail: "no tsconfig.json" });
  }

  // 2. ESLint (if config + binary exist)
  const hasEslintCfg = ["eslint.config.js", "eslint.config.mjs", ".eslintrc.json", ".eslintrc.js"].some((f) =>
    fs.existsSync(path.join(absRoot, f)),
  );
  const eslintBin = findLocalOrGlobalBin(absRoot, "eslint");
  if (hasEslintCfg && eslintBin) {
    try {
      execFileSync(eslintBin, ["--quiet", "."], { cwd: absRoot, stdio: "pipe", timeout: 30000 });
      entries.push({ id: "eslint", name: "eslint", status: "passed" });
    } catch (e: unknown) {
      passed = false;
      entries.push({ id: "eslint", name: "eslint", status: "failed", detail: extractExecErr(e) });
    }
  } else {
    entries.push({ id: "eslint", name: "eslint", status: "skipped", detail: hasEslintCfg ? "binary not installed" : "no eslint config" });
  }

  // 3. .tsjig AST Architectural Rules + Shrinking Baseline
  const rawViolations = evaluateWorkspaceRules(absRoot, true);
  const { newViolations, suppressed, shrunkBy } = applyShrinkingBaseline(absRoot, rawViolations);
  if (newViolations.length > 0) {
    passed = false;
    entries.push({
      id: "ast_rules",
      name: "tsjig rules",
      status: "failed",
      detail: `${newViolations.length} new (${suppressed} baseline)`,
    });
  } else {
    const det = suppressed > 0 ? `0 new · ${suppressed} frozen${shrunkBy > 0 ? ` · shrunk -${shrunkBy}` : ""}` : "0 violations";
    entries.push({ id: "ast_rules", name: "tsjig rules", status: "passed", detail: det });
  }

  // 4. Unit tests (vitest or node:test via package.json)
  const pkgPath = path.join(absRoot, "package.json");
  let ranTests = false;
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8")) as { scripts?: Record<string, string> };
      const scriptName = pkg.scripts?.["test:unit"] ? "test:unit" : pkg.scripts?.["test"] ? "test" : "";
      if (scriptName) {
        ranTests = true;
        execFileSync("npm", ["run", scriptName], { cwd: absRoot, stdio: "pipe", timeout: 60000 });
        entries.push({ id: "tests", name: `npm run ${scriptName}`, status: "passed" });
      }
    } catch (e: unknown) {
      passed = false;
      entries.push({ id: "tests", name: "unit tests", status: "failed", detail: extractExecErr(e) });
    }
  }
  if (!ranTests) {
    entries.push({ id: "tests", name: "unit tests", status: "skipped", detail: "no test script" });
  }

  return {
    workspace_dir: absRoot,
    passed,
    receipt: formatReceipt(entries),
    entries,
    new_violations: newViolations,
    baseline_suppressed: suppressed,
    baseline_shrunk_by: shrunkBy,
  };
}

export function findLocalOrGlobalBin(absRoot: string, binName: string): string | null {
  const local = path.join(absRoot, "node_modules", ".bin", binName);
  if (fs.existsSync(local)) return local;
  try {
    const out = execFileSync("which", [binName], { stdio: "pipe", encoding: "utf-8" }).trim();
    return out || null;
  } catch {
    return null;
  }
}

export function extractExecErr(e: unknown): string {
  if (e && typeof e === "object") {
    const err = e as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
    // In Node.js, an empty Buffer is truthy, so convert and trim before falling back.
    const stderrStr = err.stderr ? String(err.stderr).trim() : "";
    const stdoutStr = err.stdout ? String(err.stdout).trim() : "";
    const combined = [stderrStr, stdoutStr].filter(Boolean).join("\n") || String(err.message || "").trim();
    if (!combined) return "failed";
    const lines = combined
      .split("\n")
      .map((l) => l.trimEnd())
      .filter((l) => l.trim().length > 0);
    const compact = lines.slice(0, 20).join("\n");
    return compact.length > 1600 ? compact.slice(0, 1600) + "\n... [truncated]" : compact;
  }
  return "failed";
}
