import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { scanWorkspaceSecrets } from "./contracts_audit.js";
import { DOC_STATE_REL, scanWorkspaceDocSlices } from "./doc_interview.js";
import { runVerificationLadder } from "./rules_engine.js";

export interface PRPrepReport {
  branch: string;
  changed_files: string[];
  verify_passed: boolean;
  receipt: string;
  secrets_clean: boolean;
  living_docs_checked: boolean;
  living_docs_fresh: boolean;
  stale_doc_slices?: string[];
  ready_for_sign_off: boolean;
  suggested_title: string;
  markdown_body: string;
  blocking_reasons?: string[];
}

function currentGitBranch(dir: string): string {
  try {
    return execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: dir, stdio: "pipe", encoding: "utf-8" }).trim() || "unknown";
  } catch {
    return "unknown";
  }
}

function gitChangedFiles(dir: string): string[] {
  try {
    const out = execFileSync("git", ["status", "--short"], { cwd: dir, stdio: "pipe", encoding: "utf-8" });
    return out
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => l.split(/\s+/).pop() || "")
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function prepareVerifiedPR(workspaceDir: string, titleHint = ""): PRPrepReport {
  const absRoot = path.resolve(workspaceDir);
  const branch = currentGitBranch(absRoot);
  const changed = gitChangedFiles(absRoot);
  const blocking: string[] = [];

  // 1. Secret scan (0 tokens)
  const secrets = scanWorkspaceSecrets(absRoot);
  const secretsClean = secrets.length === 0;
  if (!secretsClean) {
    blocking.push(`${secrets.length} potential hardcoded secret(s) detected`);
  }

  // 2. Living-docs freshness gate (when .tsjig/doc_state.json exists)
  let docsChecked = false;
  let docsFresh = true;
  const staleSlices: string[] = [];
  if (fs.existsSync(path.join(absRoot, DOC_STATE_REL))) {
    docsChecked = true;
    for (const s of scanWorkspaceDocSlices(absRoot)) {
      if (s.status !== "fresh") {
        docsFresh = false;
        staleSlices.push(`${s.slice_id} (${s.status})`);
      }
    }
    if (!docsFresh) {
      blocking.push(`living docs stale for ${staleSlices.length} slice(s): ${staleSlices.join(", ")} — run ts_doc_next_slice / ts_doc_commit_slice`);
    }
  }

  // 3. Verification ladder (tsc --noEmit, eslint, .tsjig AST rules + baseline, unit tests)
  const verify = runVerificationLadder(absRoot);
  if (!verify.passed) {
    blocking.push(`verification ladder failed (${verify.receipt})`);
  }

  const ready = blocking.length === 0;
  const title = titleHint.trim() || `chore(${path.basename(absRoot)}): verified TypeScript/React changes on ${branch}`;

  const md: string[] = [
    `## ${title}`,
    "",
    "### Verification Evidence (`tsjig`)",
    "",
    `- **Branch:** \`${branch}\``,
    `- **Verification Ladder:** ${verify.passed ? "PASS" : "FAIL"} — \`${verify.receipt}\``,
    `- **Secret scan (0 tokens):** ${secretsClean ? "PASS" : "FAIL"}`,
  ];
  if (docsChecked) {
    md.push(`- **Living docs freshness (\`.tsjig/doc_state.json\`):** ${docsFresh ? "PASS" : "FAIL"}`);
  }
  if (changed.length > 0) {
    md.push("", `### Changed Files (${changed.length})`, "");
    for (const f of changed.slice(0, 40)) {
      md.push(`- \`${f}\``);
    }
  }
  if (blocking.length > 0) {
    md.push("", "### Blocking Items Before PR", "");
    for (const b of blocking) md.push(`- ❌ ${b}`);
  } else {
    md.push("", `> **Human sign-off required:** review diff and push manually (\`git push -u origin ${branch}\`). \`tsjig\` never auto-pushes.`);
  }

  return {
    branch,
    changed_files: changed,
    verify_passed: verify.passed,
    receipt: verify.receipt,
    secrets_clean: secretsClean,
    living_docs_checked: docsChecked,
    living_docs_fresh: docsFresh,
    stale_doc_slices: staleSlices.length > 0 ? staleSlices : undefined,
    ready_for_sign_off: ready,
    suggested_title: title,
    markdown_body: md.join("\n"),
    blocking_reasons: blocking.length > 0 ? blocking : undefined,
  };
}
