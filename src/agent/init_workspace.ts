import fs from "node:fs";
import path from "node:path";
import { renderLLMRepoMap } from "./doc_antora.js";
import { loadDocState, scanWorkspaceDocSlices } from "./doc_interview.js";
import { findLocalOrGlobalBin, loadWorkspaceRules } from "./rules_engine.js";

export interface InitWorkspaceReport {
  workspace_dir: string;
  binaries: Record<string, string>;
  created_files: string[];
  preserved_files: string[];
  next_steps: string[];
}

export function initWorkspace(workspaceDir: string, cliScriptPath?: string): InitWorkspaceReport {
  const absRoot = path.resolve(workspaceDir);
  const binaries: Record<string, string> = {};
  for (const bin of ["node", "npm", "tsc", "eslint", "vitest", "playwright", "stryker"]) {
    binaries[bin] = findLocalOrGlobalBin(absRoot, bin) ? "installed" : "missing";
  }

  const created: string[] = [];
  const preserved: string[] = [];
  const tsjigDir = path.join(absRoot, ".tsjig");
  fs.mkdirSync(tsjigDir, { recursive: true });

  // 1. Write .roo/mcp.json only if absent (non-destructive)
  const mcpAbs = path.join(absRoot, ".roo", "mcp.json");
  if (fs.existsSync(mcpAbs)) {
    preserved.push(".roo/mcp.json");
  } else {
    fs.mkdirSync(path.dirname(mcpAbs), { recursive: true });
    const entry = cliScriptPath || path.resolve(process.argv[1] || "dist/src/cli/main.js");
    const cfg = {
      mcpServers: {
        tsjig: {
          command: "node",
          args: [entry, "--serve-mcp", "--workspace", absRoot],
        },
      },
    };
    fs.writeFileSync(mcpAbs, JSON.stringify(cfg, null, 2) + "\n", "utf-8");
    created.push(".roo/mcp.json");
  }

  // 2. Generate deterministic .tsjig/repo-map.md (0 tokens)
  const slices = scanWorkspaceDocSlices(absRoot);
  if (slices.length > 0) {
    const state = loadDocState(absRoot);
    const rules = loadWorkspaceRules(absRoot);
    const repoMap = renderLLMRepoMap(path.basename(absRoot), slices, state, rules);
    fs.writeFileSync(path.join(tsjigDir, "repo-map.md"), repoMap, "utf-8");
    created.push(".tsjig/repo-map.md");
  }

  return {
    workspace_dir: absRoot,
    binaries,
    created_files: created,
    preserved_files: preserved,
    next_steps: [
      `1. Inspect active guardrails: tsjig --explain --workspace ${absRoot} --explain-format=html --explain-out=harness.html`,
      `2. Freeze legacy TS/React debt: tsjig --baseline-snapshot --workspace ${absRoot} && tsjig --mine-conventions --workspace ${absRoot}`,
      `3. Audit OpenAPI/AsyncAPI/secrets: tsjig --audit --workspace ${absRoot}`,
      `4. Build living Antora docs without overwriting existing docs/: tsjig --doc-render --doc-module=tech --workspace ${absRoot}`,
    ],
  };
}
