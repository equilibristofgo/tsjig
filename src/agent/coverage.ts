import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface TsFileCoverage {
  file: string;
  lines_pct: number;
  statements_pct: number;
  branches_pct: number;
  functions_pct: number;
}

export interface TsCoverageReport {
  workspace_dir: string;
  passed: boolean;
  total_lines_pct: number;
  total_statements_pct: number;
  total_branches_pct: number;
  total_functions_pct: number;
  lowest_files: TsFileCoverage[];
  note?: string;
}

interface CoverageMetric {
  pct?: number;
}
interface CoverageSummaryEntry {
  lines?: CoverageMetric;
  statements?: CoverageMetric;
  branches?: CoverageMetric;
  functions?: CoverageMetric;
}

/**
 * Runs Vitest coverage (json-summary) at 0 LLM tokens and returns total coverage
 * plus the lowest-covered source files to guide targeted test generation.
 */
export function analyzeTsCoverage(workspaceDir: string, filter?: string): TsCoverageReport {
  const args = ["vitest", "run", "--coverage", "--coverage.reporter=json-summary"];
  if (filter && filter.trim()) {
    args.push(filter.trim());
  }

  let runErr = "";
  try {
    execFileSync("npx", args, {
      cwd: workspaceDir,
      encoding: "utf-8",
      timeout: 180_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err: unknown) {
    const e = err as { stdout?: string | Buffer; stderr?: string | Buffer; message?: string };
    const out = [e.stderr, e.stdout, e.message]
      .map((x) => (Buffer.isBuffer(x) ? x.toString("utf-8") : typeof x === "string" ? x : ""))
      .filter((s) => s.trim().length > 0)
      .join("\n");
    runErr = out.slice(0, 1500);
  }

  const summaryPath = path.join(workspaceDir, "coverage", "coverage-summary.json");
  if (!fs.existsSync(summaryPath)) {
    return {
      workspace_dir: workspaceDir,
      passed: false,
      total_lines_pct: 0,
      total_statements_pct: 0,
      total_branches_pct: 0,
      total_functions_pct: 0,
      lowest_files: [],
      note: runErr || "coverage/coverage-summary.json not generated (install @vitest/coverage-v8 to enable coverage reports).",
    };
  }

  const raw = JSON.parse(fs.readFileSync(summaryPath, "utf-8")) as Record<string, CoverageSummaryEntry>;
  const total = raw.total || {};
  const files: TsFileCoverage[] = [];

  for (const [absFile, entry] of Object.entries(raw)) {
    if (absFile === "total") continue;
    const rel = path.relative(workspaceDir, absFile).replace(/\\/g, "/");
    files.push({
      file: rel,
      lines_pct: entry.lines?.pct ?? 0,
      statements_pct: entry.statements?.pct ?? 0,
      branches_pct: entry.branches?.pct ?? 0,
      functions_pct: entry.functions?.pct ?? 0,
    });
  }

  files.sort((a, b) => a.statements_pct - b.statements_pct);

  return {
    workspace_dir: workspaceDir,
    passed: runErr === "",
    total_lines_pct: total.lines?.pct ?? 0,
    total_statements_pct: total.statements?.pct ?? 0,
    total_branches_pct: total.branches?.pct ?? 0,
    total_functions_pct: total.functions?.pct ?? 0,
    lowest_files: files.slice(0, 15),
    ...(runErr ? { note: runErr } : {}),
  };
}
