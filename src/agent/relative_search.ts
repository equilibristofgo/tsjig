import fs from "node:fs";
import path from "node:path";
import { loadDocState, scanWorkspaceDocSlices } from "./doc_interview.js";

export interface SearchChunk {
  id: string;
  type: "component" | "hook" | "function" | "class" | "interface" | "type" | "enum" | "zod_schema" | "const" | "page" | "stylesheet" | "living_doc" | "glossary" | "repo_map";
  name: string;
  module: string;
  file: string;
  line: number;
  signature: string;
  doc: string;
  fullText: string;
}

export interface SearchMatch {
  chunk: Omit<SearchChunk, "fullText">;
  score: number;
}

export interface RelativeSearchResult {
  query: string;
  target_type?: string;
  matches: SearchMatch[];
  indexed_code_chunks: number;
  indexed_doc_chunks: number;
  summary: string;
}

function tokenize(text: string): string[] {
  return text
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((t) => t.length >= 2);
}

function trigrams(text: string): Set<string> {
  const clean = text.toLowerCase().replace(/[^a-z0-9]+/g, " ");
  const out = new Set<string>();
  for (let i = 0; i <= clean.length - 3; i++) {
    out.add(clean.slice(i, i + 3));
  }
  return out;
}

export function searchRelativeCode(workspaceDir: string, query: string, targetType = "", limit = 5): RelativeSearchResult {
  const absRoot = path.resolve(workspaceDir);
  const slices = scanWorkspaceDocSlices(absRoot);
  const state = loadDocState(absRoot);

  const chunks: SearchChunk[] = [];
  let codeCount = 0;
  let docCount = 0;

  // 1. Web source symbols and structural entries
  for (const s of slices) {
    for (const sym of s.exported_symbols) {
      codeCount++;
      const relFile = s.rel_dir === "." ? sym.file : `${s.rel_dir}/${sym.file}`;
      chunks.push({
        id: `${s.slice_id}:${sym.name}`,
        type: sym.kind,
        name: sym.name,
        module: s.rel_dir,
        file: relFile,
        line: sym.line,
        signature: sym.signature,
        doc: sym.doc_comment || "",
        fullText: `${sym.name} ${sym.kind} ${s.rel_dir} ${sym.signature} ${sym.doc_comment ?? ""}`,
      });
    }
  }

  // 2. Verified living docs & glossary terms (.tsjig/doc_state.json + .tsjig/repo-map.md)
  for (const rec of Object.values(state.slices)) {
    const parts = [rec.answer.summary, ...Object.values(rec.answer.answers ?? {})].filter(Boolean);
    if (parts.length > 0) {
      docCount++;
      chunks.push({
        id: `doc:${rec.slice_id}`,
        type: "living_doc",
        name: rec.slice_id,
        module: rec.rel_dir,
        file: ".tsjig/doc_state.json",
        line: 1,
        signature: `living-doc ${rec.rel_dir}`,
        doc: rec.answer.summary,
        fullText: `${rec.module_name} ${rec.rel_dir} ${parts.join(" ")}`,
      });
    }
    for (const [term, def] of Object.entries(rec.answer.glossary ?? {})) {
      docCount++;
      chunks.push({
        id: `glossary:${rec.slice_id}:${term}`,
        type: "glossary",
        name: term,
        module: rec.rel_dir,
        file: "docs/modules/ROOT/pages/glossary.adoc",
        line: 1,
        signature: `glossary ${term}`,
        doc: def,
        fullText: `${term} ${rec.rel_dir} ${def}`,
      });
    }
  }

  const repoMapPath = path.join(absRoot, ".tsjig", "repo-map.md");
  if (fs.existsSync(repoMapPath)) {
    docCount++;
    const raw = fs.readFileSync(repoMapPath, "utf-8").slice(0, 4000);
    chunks.push({
      id: "doc:repo-map",
      type: "repo_map",
      name: "repo-map",
      module: "workspace",
      file: ".tsjig/repo-map.md",
      line: 1,
      signature: ".tsjig/repo-map.md",
      doc: "Deterministic TypeScript/React module map and active .tsjig rules",
      fullText: raw,
    });
  }

  const effectiveQuery = targetType ? `${targetType} ${query}` : query;
  const qTokens = tokenize(effectiveQuery);
  const qTris = trigrams(effectiveQuery);

  // Compute IDF
  const docFreq = new Map<string, number>();
  const tokenizedDocs = chunks.map((c) => {
    const toks = tokenize(c.fullText);
    for (const t of new Set(toks)) {
      docFreq.set(t, (docFreq.get(t) ?? 0) + 1);
    }
    return toks;
  });

  const N = Math.max(chunks.length, 1);
  const avgLen = tokenizedDocs.reduce((a, t) => a + t.length, 0) / N || 1;
  const k1 = 1.5;
  const b = 0.75;

  const scored: SearchMatch[] = [];
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    const toks = tokenizedDocs[i];
    const tfMap = new Map<string, number>();
    for (const t of toks) tfMap.set(t, (tfMap.get(t) ?? 0) + 1);

    let bm25 = 0;
    for (const qt of qTokens) {
      const tf = tfMap.get(qt) ?? 0;
      if (tf === 0) continue;
      const df = docFreq.get(qt) ?? 0;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      bm25 += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (toks.length / avgLen))));
    }

    // Trigram Jaccard bonus for fuzzy symbol hits
    const cTris = trigrams(c.name + " " + c.signature);
    let overlap = 0;
    for (const tri of qTris) {
      if (cTris.has(tri)) overlap++;
    }
    const triScore = qTris.size > 0 ? (overlap / qTris.size) * 1.5 : 0;

    let boost = 0;
    if (targetType && (c.signature.includes(targetType) || c.name.includes(targetType))) {
      boost = 2.0;
    }

    const score = Number((bm25 + triScore + boost).toFixed(4));
    if (score > 0.05) {
      const { fullText: _ft, ...pubChunk } = c;
      scored.push({ chunk: pubChunk, score });
    }
  }

  scored.sort((a, b2) => b2.score - a.score);
  const top = scored.slice(0, Math.max(limit, 1));
  return {
    query,
    target_type: targetType || undefined,
    matches: top,
    indexed_code_chunks: codeCount,
    indexed_doc_chunks: docCount,
    summary: `Found ${top.length} match(es) across ${codeCount} TS/React code chunk(s) and ${docCount} living-doc/glossary chunk(s).`,
  };
}
