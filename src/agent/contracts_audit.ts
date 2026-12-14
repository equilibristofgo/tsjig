import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { isTestFileName, walkWorkspaceTSFiles } from "./ast_inspector.js";
import { addStyleRule, extractExecErr } from "./rules_engine.js";

export interface ContractAuditFinding {
  category: "openapi" | "asyncapi" | "security" | "bundle";
  severity: "error" | "warning" | "info";
  file?: string;
  line?: number;
  rule: string;
  message: string;
}

export interface ContractAuditReport {
  workspace_dir: string;
  openapi_spec?: string;
  asyncapi_spec?: string;
  secret_findings: number;
  xss_findings: number;
  passed: boolean;
  findings: ContractAuditFinding[];
}

export interface ContractGenStep {
  kind: "openapi" | "rules";
  status: "generated" | "skipped" | "missing_tool" | "error";
  spec?: string;
  command?: string;
  detail: string;
}

export interface ContractGenReport {
  workspace_dir: string;
  steps: ContractGenStep[];
  rule_file?: string;
}

const SECRET_PATTERNS: Array<{ rule: string; re: RegExp }> = [
  { rule: "private_key", re: /-----BEGIN (RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
  { rule: "aws_access_key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { rule: "github_token", re: /\b(ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { rule: "hardcoded_secret_literal", re: /\b(api_key|secret_key|client_secret|auth_token|VITE_[A-Z0-9_]*SECRET)\s*[:=]\s*["'][A-Za-z0-9_\-.]{16,}["']/i },
];

export function findSpecFile(absRoot: string, names: string[]): { rel: string; abs: string; content: string } | null {
  for (const cand of names) {
    const full = path.resolve(absRoot, cand);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      return {
        rel: cand.replace(/\\/g, "/"),
        abs: full,
        content: fs.readFileSync(full, "utf-8"),
      };
    }
  }
  return null;
}

export function scanWorkspaceSecrets(workspaceDir: string): ContractAuditFinding[] {
  const absRoot = path.resolve(workspaceDir);
  const findings: ContractAuditFinding[] = [];
  const skipDirs = new Set(["node_modules", "dist", "build", ".git", "coverage", "playwright-report", "test-results"]);
  const allowedExts = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".yaml", ".yml", ".env", ".sh"]);

  function visit(dir: string) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name.startsWith(".") || skipDirs.has(ent.name)) continue;
        visit(full);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (!allowedExts.has(ext) || isTestFileName(ent.name)) continue;
        try {
          if (fs.statSync(full).size > 512 * 1024) continue;
          const lines = fs.readFileSync(full, "utf-8").split("\n");
          const rel = path.relative(absRoot, full).replace(/\\/g, "/");
          for (let i = 0; i < lines.length; i++) {
            for (const sp of SECRET_PATTERNS) {
              if (sp.re.test(lines[i])) {
                findings.push({
                  category: "security",
                  severity: "error",
                  file: rel,
                  line: i + 1,
                  rule: `hardcoded_${sp.rule}`,
                  message: `Potential hardcoded secret (${sp.rule}) detected; inject via runtime/env config instead`,
                });
              }
            }
          }
        } catch {
          // skip unreadable
        }
      }
    }
  }

  visit(absRoot);
  return findings;
}

export function auditContracts(workspaceDir: string): ContractAuditReport {
  const absRoot = path.resolve(workspaceDir);
  const findings: ContractAuditFinding[] = [];

  // 1. OpenAPI 3.x check (supports local openapi.yaml or ../docs/openapi.yaml like vericool/frontend)
  const oapi = findSpecFile(absRoot, [
    "openapi.yaml",
    "openapi.yml",
    "openapi.json",
    "docs/openapi.yaml",
    "../docs/openapi.yaml",
  ]);
  if (oapi) {
    if (!oapi.content.includes("openapi:") && !oapi.content.includes('"openapi"')) {
      findings.push({
        category: "openapi",
        severity: "error",
        file: oapi.rel,
        rule: "openapi_version_required",
        message: "OpenAPI spec missing top-level 'openapi: 3.x' declaration",
      });
    }
    if (!oapi.content.includes("paths:") && !oapi.content.includes('"paths"')) {
      findings.push({
        category: "openapi",
        severity: "error",
        file: oapi.rel,
        rule: "openapi_paths_required",
        message: "OpenAPI spec missing 'paths' section",
      });
    }
  }

  // 2. AsyncAPI / MQTT check
  const asyncSpec = findSpecFile(absRoot, [
    "asyncapi.yaml",
    "asyncapi.yml",
    "docs/asyncapi.yaml",
    "../docs/asyncapi.yaml",
  ]);
  if (asyncSpec) {
    if (!asyncSpec.content.includes("asyncapi:") && !asyncSpec.content.includes('"asyncapi"')) {
      findings.push({
        category: "asyncapi",
        severity: "error",
        file: asyncSpec.rel,
        rule: "asyncapi_version_required",
        message: "AsyncAPI spec missing top-level 'asyncapi:' declaration",
      });
    }
    if (!asyncSpec.content.includes("channels:") && !asyncSpec.content.includes('"channels"')) {
      findings.push({
        category: "asyncapi",
        severity: "error",
        file: asyncSpec.rel,
        rule: "asyncapi_channels_required",
        message: "AsyncAPI spec missing 'channels' section",
      });
    }
  }

  // 3. Cross-check TS/TSX AST for raw fetch route drift, MQTT topic drift, and XSS sinks
  const dirs = walkWorkspaceTSFiles(absRoot);
  let xssFindings = 0;

  for (const [, files] of dirs) {
    for (const fullPath of files) {
      if (isTestFileName(path.basename(fullPath))) continue;
      const rel = path.relative(absRoot, fullPath).replace(/\\/g, "/");
      const content = fs.readFileSync(fullPath, "utf-8");
      const sf = ts.createSourceFile(fullPath, content, ts.ScriptTarget.Latest, true, fullPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

      const walk = (n: ts.Node) => {
        if (ts.isJsxAttribute(n) && n.name.getText(sf) === "dangerouslySetInnerHTML") {
          xssFindings++;
          findings.push({
            category: "security",
            severity: "error",
            file: rel,
            line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
            rule: "react_xss_sink",
            message: "dangerouslySetInnerHTML detected; avoid raw HTML injection or sanitize explicitly",
          });
        }
        if (ts.isCallExpression(n)) {
          const exprTxt = n.expression.getText(sf);
          // Check direct fetch('/...') against openapi.yaml
          if (oapi && exprTxt === "fetch" && n.arguments.length > 0) {
            const arg0 = n.arguments[0];
            if (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0)) {
              const urlPath = arg0.text.split("?")[0];
              const strippedApi = urlPath.startsWith("/api/") ? urlPath.slice(4) : urlPath;
              if (urlPath.startsWith("/") && !oapi.content.includes(urlPath) && !oapi.content.includes(strippedApi)) {
                findings.push({
                  category: "openapi",
                  severity: "warning",
                  file: rel,
                  line: sf.getLineAndCharacterOfPosition(arg0.getStart(sf)).line + 1,
                  rule: "openapi_route_drift",
                  message: `Direct fetch(${JSON.stringify(urlPath)}) is not declared in ${oapi.rel}`,
                });
              }
            }
          }
          // Check MQTT .publish("...") / .subscribe("...") against asyncapi.yaml
          if (asyncSpec && ts.isPropertyAccessExpression(n.expression)) {
            const m = n.expression.name.text;
            if ((m === "publish" || m === "subscribe") && n.arguments.length > 0 && ts.isStringLiteral(n.arguments[0])) {
              const topic = n.arguments[0].text;
              if (topic && !asyncSpec.content.includes(topic)) {
                findings.push({
                  category: "asyncapi",
                  severity: "warning",
                  file: rel,
                  line: sf.getLineAndCharacterOfPosition(n.arguments[0].getStart(sf)).line + 1,
                  rule: "asyncapi_topic_drift",
                  message: `MQTT ${m}(${JSON.stringify(topic)}) is not declared in ${asyncSpec.rel}`,
                });
              }
            }
          }
        }
        ts.forEachChild(n, walk);
      };
      walk(sf);
    }
  }

  // 4. Native secret scan
  const secrets = scanWorkspaceSecrets(absRoot);
  findings.push(...secrets);

  // 5. Optional bundle size regression check (.tsjig/bundle_baseline.json + dist/assets/*.js)
  const bundleBasePath = path.join(absRoot, ".tsjig", "bundle_baseline.json");
  const distAssetsDir = path.join(absRoot, "dist", "assets");
  if (fs.existsSync(bundleBasePath) && fs.existsSync(distAssetsDir)) {
    try {
      const base = JSON.parse(fs.readFileSync(bundleBasePath, "utf-8")) as { max_total_js_kb: number };
      const jsFiles = fs.readdirSync(distAssetsDir).filter((f) => f.endsWith(".js"));
      const totalKB = jsFiles.reduce((acc, f) => acc + fs.statSync(path.join(distAssetsDir, f)).size, 0) / 1024;
      if (base.max_total_js_kb > 0 && totalKB > base.max_total_js_kb) {
        findings.push({
          category: "bundle",
          severity: "warning",
          file: "dist/assets",
          rule: "bundle_size_regression",
          message: `JS bundle size ${totalKB.toFixed(1)} KB exceeds baseline budget ${base.max_total_js_kb.toFixed(1)} KB`,
        });
      }
    } catch {
      // ignore malformed baseline
    }
  }

  const passed = !findings.some((f) => f.severity === "error");
  return {
    workspace_dir: absRoot,
    openapi_spec: oapi?.rel,
    asyncapi_spec: asyncSpec?.rel,
    secret_findings: secrets.length,
    xss_findings: xssFindings,
    passed,
    findings,
  };
}

export function generateContracts(workspaceDir: string, enforceRules = false): ContractGenReport {
  const absRoot = path.resolve(workspaceDir);
  const report: ContractGenReport = { workspace_dir: absRoot, steps: [] };

  const oapi = findSpecFile(absRoot, ["openapi.yaml", "openapi.yml", "docs/openapi.yaml", "../docs/openapi.yaml"]);
  const pkgPath = path.join(absRoot, "package.json");
  let hasGenerateApiScript = false;
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8")) as { scripts?: Record<string, string> };
      hasGenerateApiScript = Boolean(pkg.scripts?.["generate-api"]);
    } catch {
      // ignore
    }
  }

  if (oapi) {
    if (hasGenerateApiScript) {
      try {
        execFileSync("npm", ["run", "generate-api"], { cwd: absRoot, stdio: "pipe", timeout: 60000 });
        report.steps.push({
          kind: "openapi",
          status: "generated",
          spec: oapi.rel,
          command: "npm run generate-api",
          detail: "Executed OpenAPI + Zod client generation at 0 LLM tokens",
        });
      } catch (e: unknown) {
        report.steps.push({
          kind: "openapi",
          status: "error",
          spec: oapi.rel,
          command: "npm run generate-api",
          detail: extractExecErr(e),
        });
      }
    } else {
      report.steps.push({
        kind: "openapi",
        status: "missing_tool",
        spec: oapi.rel,
        command: `npx openapi-typescript-codegen --input ${oapi.rel} --output ./src/api --client fetch && npx openapi-zod-client ${oapi.rel} -o ./src/api/zod.ts --export-schemas`,
        detail: "OpenAPI spec detected; add a 'generate-api' script to package.json (like vericool/frontend) for 0-token client + Zod generation",
      });
    }
  } else {
    report.steps.push({
      kind: "openapi",
      status: "skipped",
      detail: "No openapi.yaml found in workspace or ../docs/openapi.yaml",
    });
  }

  if (enforceRules && oapi) {
    addStyleRule(absRoot, {
      name: "noDirectFetchOutsideApi",
      description: "Forces all HTTP calls through the OpenAPI-generated client in src/api/.",
      pattern: "\\bfetch\\s*\\(",
      exclude_regex: "(^src/api/|\\.(test|spec)\\.(ts|tsx)$)",
      message: "Contract-first API: update openapi.yaml and run ts_generate_contracts instead of calling fetch() directly.",
      canonical_example: "src/api/",
      severity: "error",
    });
    report.rule_file = ".tsjig/rules.json";
    report.steps.push({
      kind: "rules",
      status: "generated",
      spec: ".tsjig/rules.json",
      detail: "Installed contract-first rule noDirectFetchOutsideApi forcing HTTP changes through openapi.yaml",
    });
  }

  return report;
}
