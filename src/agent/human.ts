import fs from "node:fs";
import path from "node:path";
import { planImpact } from "./ast_inspector.js";
import { loadDocState } from "./doc_interview.js";
import { loadWorkspaceRules } from "./rules_engine.js";

export const HUMAN_PROMPT_FILE = ".tsjig_human_prompt.md";

export function generateHumanBrief(workspaceDir: string, goal: string): { file_path: string; markdown: string } {
  const absRoot = path.resolve(workspaceDir);
  const plan = planImpact(absRoot, goal);
  const rules = loadWorkspaceRules(absRoot);
  const state = loadDocState(absRoot);

  const lines: string[] = [
    "# 🧑‍💻 tsjig — Human Workbench Brief (0 LLM Tokens)",
    "",
    `> **Goal:** \`${goal}\``,
    `> **Workspace:** \`${absRoot}\``,
  ];
  if (plan.package_dag_order.length > 0) {
    lines.push(`> **Topological Module Order:** \`${plan.package_dag_order.join(" -> ")}\``);
  }
  lines.push("");

  if (plan.candidate_symbols.length > 0) {
    lines.push("## 🎯 Candidate Target Symbols (Clickable)", "");
    for (const c of plan.candidate_symbols) {
      const absFile = path.join(absRoot, c.file);
      lines.push(`- [\`${c.name}\` (\`${c.kind}\` at \`${c.file}:${c.line}\`)](file://${absFile}#L${c.line})`);
    }
    lines.push("");
  }

  if (plan.referencing_files.length > 0) {
    lines.push("## 🔗 Referencing Files", "");
    for (const rf of plan.referencing_files) {
      const absFile = path.join(absRoot, rf);
      lines.push(`- [\`${rf}\`](file://${absFile})`);
    }
    lines.push("");
  }

  lines.push("## 🧭 Human Workbench Context (Quick Links)", "");
  const repoMap = path.join(absRoot, ".tsjig", "repo-map.md");
  if (fs.existsSync(repoMap)) {
    lines.push(`- **Repo Map (DAG + Exports + Rules):** [\`.tsjig/repo-map.md\`](file://${repoMap})`);
  }
  const glossary = path.join(absRoot, "docs", "modules", "ROOT", "pages", "glossary.adoc");
  if (fs.existsSync(glossary)) {
    lines.push(`- **Domain & UI Glossary (Antora):** [\`glossary.adoc\`](file://${glossary})`);
  }
  if (rules.length > 0) {
    lines.push(`- **Active \`.tsjig/rules.json\` Architectural Rules (${rules.length}):**`);
    for (const r of rules.slice(0, 8)) {
      lines.push(`  - \`${r.name}\`: ${r.message}`);
    }
  }
  const matchedSliceIDs = new Set(plan.candidate_symbols.map((c) => c.slice_id));
  for (const sid of matchedSliceIDs) {
    const rec = state.slices[sid];
    if (rec?.answer.summary) {
      lines.push(`- **Living Doc Summary (\`${sid}\`):** ${rec.answer.summary}`);
    }
  }
  lines.push("- **Fast local verification:** `npx tsc --noEmit && npm run test:unit` (or `tsjig --verify`)", "");

  const markdown = lines.join("\n");
  const outPath = path.join(absRoot, HUMAN_PROMPT_FILE);
  fs.writeFileSync(outPath, markdown, "utf-8");
  return { file_path: outPath, markdown };
}
