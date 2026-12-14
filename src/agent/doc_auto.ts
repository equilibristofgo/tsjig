import { renderAntoraDocs } from "./doc_antora.js";
import { commitDocSlice, DocAnswer, nextDocSlice } from "./doc_interview.js";

export interface AutoDocOptions {
  endpoint?: string;
  model?: string;
  outDir?: string;
  moduleName?: string;
  maxSlices?: number;
}

export interface AutoDocSummary {
  totalSlices: number;
  documentedCount: number;
  renderedFiles: string[];
  elapsedMs: number;
}

function stripUnknownBackticks(ans: DocAnswer, allowed: Set<string>): DocAnswer {
  const clean = (s: string) =>
    s.replace(/`([^`]+)`/g, (match, inner: string) => (allowed.has(inner) ? match : inner));
  const cleanedAnswers: Record<string, string> = {};
  for (const [k, v] of Object.entries(ans.answers ?? {})) {
    cleanedAnswers[k] = clean(v);
  }
  return {
    ...ans,
    summary: clean(ans.summary),
    answers: cleanedAnswers,
    usage_example: "",
  };
}

export async function autoDocumentWorkspace(
  workspaceDir: string,
  opts: AutoDocOptions = {}
): Promise<AutoDocSummary> {
  const endpoint = (opts.endpoint || process.env.SLM_ENDPOINT || "http://localhost:8081/v1/chat/completions").trim();
  const model = (opts.model || process.env.SLM_MODEL || "qwen3.5:9b").trim();
  const outDir = opts.outDir || "docs";
  const moduleName = opts.moduleName || "ROOT";
  const maxSlices = opts.maxSlices && opts.maxSlices > 0 ? opts.maxSlices : 200;

  const start = Date.now();
  let totalSlices = 0;
  let documentedCount = 0;

  for (let i = 0; i < maxSlices; i++) {
    const next = nextDocSlice(workspaceDir);
    totalSlices = next.total_slices;
    if (next.status !== "interview_ready" || !next.slice) {
      break;
    }
    const sl = next.slice;
    const allowed = new Set(sl.exported_symbols.map((s) => s.name));
    const allowedList = sl.exported_symbols.slice(0, 40).map((s) => s.name);
    const answerKeys = sl.questions.map((q) => `"${q.id}": "concise technical answer"`).join(", ");
    const skeleton = (sl.code_skeleton || "").slice(0, 3000);

    const userPrompt = `Document TypeScript/React module \`${sl.rel_dir}\` (slice_id: ${sl.slice_id}).
Files: ${sl.files.join(", ")}
Allowed exported symbols for backticks: ${allowedList.join(", ")}
Code skeleton:
\`\`\`ts
${skeleton}
\`\`\`
Questions to answer (ONLY put backticks around exact names from Allowed exported symbols; write all other terms in plain text without backticks):
${JSON.stringify(sl.questions, null, 2)}

Return ONLY valid JSON with:
{
  "summary": "1-2 concise sentences summarizing what this TypeScript/React module does.",
  "answers": {${answerKeys}},
  "usage_example": ""
}`;

    const resp = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [
          {
            role: "system",
            content:
              "You are a concise TypeScript/React technical documentation generator. Output ONLY valid JSON matching the requested schema. Never backtick symbols not in the allowed exported symbols list.",
          },
          { role: "user", content: userPrompt },
        ],
        max_tokens: 700,
        temperature: 0.1,
        response_format: { type: "json_object" },
        chat_template_kwargs: { enable_thinking: false },
      }),
    });

    if (!resp.ok) {
      const errTxt = await resp.text();
      throw new Error(`SLM HTTP ${resp.status} for ${sl.slice_id}: ${errTxt.slice(0, 200)}`);
    }

    const raw = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const content = (raw.choices?.[0]?.message?.content || "").trim();
    let parsed: { summary?: string; answers?: Record<string, string> } = {};
    try {
      parsed = JSON.parse(content) as { summary?: string; answers?: Record<string, string> };
    } catch {
      parsed = {};
    }

    const answers: Record<string, string> = {};
    for (const q of sl.questions) {
      const val = parsed.answers?.[q.id];
      answers[q.id] =
        typeof val === "string" && val.trim()
          ? val.trim()
          : `Module ${sl.module_name} (${sl.rel_dir}) implements ${sl.files.slice(0, 5).join(", ")}.`;
    }

    let ans: DocAnswer = {
      slice_id: sl.slice_id,
      ast_hash: sl.ast_hash,
      summary:
        typeof parsed.summary === "string" && parsed.summary.trim()
          ? parsed.summary.trim()
          : `Module ${sl.module_name} (${sl.rel_dir}).`,
      answers,
      usage_example: "",
    };

    try {
      commitDocSlice(workspaceDir, ans, false);
    } catch {
      ans = stripUnknownBackticks(ans, allowed);
      commitDocSlice(workspaceDir, ans, false);
    }

    documentedCount++;
    console.log(`📚 [DOC-AUTO ${documentedCount}/${totalSlices}] ${sl.slice_id} documented (${((Date.now() - start) / 1000).toFixed(1)}s)`);
  }

  const renderedFiles = renderAntoraDocs(workspaceDir, { outDir, moduleName });
  return {
    totalSlices,
    documentedCount,
    renderedFiles,
    elapsedMs: Date.now() - start,
  };
}
