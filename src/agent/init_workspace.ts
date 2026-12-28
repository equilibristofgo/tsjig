import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderLLMRepoMap } from "./doc_antora.js";
import { loadDocState, scanWorkspaceDocSlices } from "./doc_interview.js";
import { findLocalOrGlobalBin, loadWorkspaceRules } from "./rules_engine.js";

export interface InitWorkspaceOptions {
  cliScriptPath?: string;
  includeRoo?: boolean;
}

export interface InitWorkspaceReport {
  workspace_dir: string;
  binaries: Record<string, string>;
  created_files: string[];
  preserved_files: string[];
  next_steps: string[];
}

export function resolveWorkspacePath(workspaceDir: string): string {
  let expanded = workspaceDir;
  if (expanded === "~") {
    expanded = os.homedir();
  } else if (expanded.startsWith("~/") || expanded.startsWith("~\\")) {
    expanded = path.join(os.homedir(), expanded.slice(2));
  }
  return path.resolve(expanded);
}

function getPackageVersion(): string {
  const packagePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../package.json");
  const packageData: unknown = JSON.parse(fs.readFileSync(packagePath, "utf-8"));
  if (
    typeof packageData !== "object" ||
    packageData === null ||
    !("version" in packageData) ||
    typeof packageData.version !== "string"
  ) {
    throw new Error(`Missing package version in ${packagePath}`);
  }
  return packageData.version;
}

export function initWorkspace(
  workspaceDir: string,
  optionsOrCliScriptPath: InitWorkspaceOptions | string = {},
): InitWorkspaceReport {
  const options = typeof optionsOrCliScriptPath === "string"
    ? { cliScriptPath: optionsOrCliScriptPath }
    : optionsOrCliScriptPath;
  const absRoot = resolveWorkspacePath(workspaceDir);
  const binaries: Record<string, string> = {};
  for (const bin of ["node", "npm", "tsc", "eslint", "vitest", "playwright", "stryker"]) {
    binaries[bin] = findLocalOrGlobalBin(absRoot, bin) ? "installed" : "missing";
  }

  const created: string[] = [];
  const preserved: string[] = [];
  const tsjigDir = path.join(absRoot, ".tsjig");
  fs.mkdirSync(tsjigDir, { recursive: true });

  const cliScriptPath = options.cliScriptPath ? resolveWorkspacePath(options.cliScriptPath) : undefined;
  const serverCommand = cliScriptPath ? "node" : "npx";
  const serverArgs = cliScriptPath
    ? [cliScriptPath, "--serve-mcp", "--workspace", absRoot]
    : ["--yes", `tsjig@${getPackageVersion()}`, "--serve-mcp", "--workspace", absRoot, "--mcp-phase", "build"];
  const continueConfig = path.join(absRoot, ".continue", "mcpServers", "tsjig.yaml");
  if (fs.existsSync(continueConfig)) {
    preserved.push(".continue/mcpServers/tsjig.yaml");
  } else {
    fs.mkdirSync(path.dirname(continueConfig), { recursive: true });
    const config = [
      "name: tsjig",
      "version: 1.0.0",
      "schema: v1",
      "mcpServers:",
      "  - name: tsjig",
      `    command: ${serverCommand}`,
      "    connectionTimeout: 300000",
      "    args:",
      ...serverArgs.map((arg) => `      - ${JSON.stringify(arg)}`),
      "",
    ].join("\n");
    fs.writeFileSync(continueConfig, config, "utf-8");
    created.push(".continue/mcpServers/tsjig.yaml");
  }

  if (options.includeRoo) {
    const rooConfig = path.join(absRoot, ".roo", "mcp.json");
    if (fs.existsSync(rooConfig)) {
      preserved.push(".roo/mcp.json");
    } else {
      fs.mkdirSync(path.dirname(rooConfig), { recursive: true });
      const config = {
        mcpServers: {
          tsjig: {
              command: serverCommand,
              args: serverArgs,
          },
        },
      };
      fs.writeFileSync(rooConfig, JSON.stringify(config, null, 2) + "\n", "utf-8");
      created.push(".roo/mcp.json");
    }
  }

  // Generate deterministic .tsjig/repo-map.md (0 tokens)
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
      "5. Continue MCP is configured in .continue/mcpServers/tsjig.yaml.",
      ...(options.includeRoo ? ["6. Roo Code MCP is configured in .roo/mcp.json."] : []),
    ],
  };
}
