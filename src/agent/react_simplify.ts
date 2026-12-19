import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import {
  analyzeReactMap,
  planReactUIInsertion,
  type ReactMapComponentDetail,
  type ReactMapReport,
  type ReactTargetSizeAssessment,
  type ReactUIInsertionPlan,
} from "./react_map.js";

export interface ReactJSXOccurrence {
  line: number;
  column: number;
  end_line: number;
  end_column: number;
  start_offset: number;
  end_offset: number;
  snippet: string;
  snippet_truncated: boolean;
}

export interface ReactJSXReuseCandidate {
  id: string;
  occurrence_count: number;
  jsx_elements: number;
  varying_attributes: string[];
  varying_components: string[];
  content_varies: boolean;
  overlaps_with: string[];
  occurrences: ReactJSXOccurrence[];
}

export interface ReactSimplificationSuggestion {
  candidate_id: string;
  component_name: string;
  rationale: string;
  props_to_parameterize: string[];
  confidence: "high" | "medium" | "low";
}

export interface ReactSimplificationReport {
  target: { name: string; file: string; line: number };
  candidate_count: number;
  candidates: ReactJSXReuseCandidate[];
  model_called: boolean;
  model?: string;
  suggestions: ReactSimplificationSuggestion[];
}

interface SimplificationOptions {
  endpoint?: string;
  model?: string;
  maxCandidates?: number;
  fetcher?: typeof fetch;
  requestModel?: boolean;
  precomputedReport?: ReactMapReport;
}

interface JSXCandidateGroup {
  signature: string;
  nodes: Array<ts.JsxElement | ts.JsxSelfClosingElement>;
  jsxElements: number;
  exactSignatures: Set<string>;
}

function isComponentDeclaration(node: ts.Node): boolean {
  if (ts.isFunctionDeclaration(node)) {
    return Boolean(node.name && /^[A-Z]/.test(node.name.text));
  }
  return ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    /^[A-Z]/.test(node.name.text) &&
    Boolean(node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)));
}

function declarationName(node: ts.Node): string | undefined {
  if (ts.isFunctionDeclaration(node)) return node.name?.text;
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) return node.name.text;
  return undefined;
}

function getTargetDeclaration(sourceFile: ts.SourceFile, target: ReactMapComponentDetail): ts.Node {
  let match: ts.Node | undefined;
  const visit = (node: ts.Node) => {
    if (isComponentDeclaration(node) && declarationName(node) === target.name) {
      const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
      if (line === target.line) match = node;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  if (!match) throw new Error(`Could not resolve component ${target.name} at ${target.file}:${target.line}`);
  return match;
}

function getComponentBody(declaration: ts.Node): ts.Node {
  if (ts.isFunctionDeclaration(declaration)) return declaration.body ?? declaration;
  if (ts.isVariableDeclaration(declaration) && declaration.initializer) {
    const initializer = declaration.initializer;
    if (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) return initializer.body;
  }
  return declaration;
}

function normalizeExpression(expression: string): string {
  return expression.replace(/\s+/g, " ").trim();
}

function jsxExactSignature(node: ts.JsxElement | ts.JsxSelfClosingElement): string {
  const opening = ts.isJsxElement(node) ? node.openingElement : node;
  const attributes = [...opening.attributes.properties]
    .map((attribute) => {
      if (ts.isJsxSpreadAttribute(attribute)) return `...${normalizeExpression(attribute.expression.getText())}`;
      const value = attribute.initializer
        ? ts.isStringLiteral(attribute.initializer)
          ? JSON.stringify(attribute.initializer.text)
          : normalizeExpression(attribute.initializer.getText())
        : "true";
      return `${attribute.name.getText()}=${value}`;
    })
    .sort();
  const children = ts.isJsxElement(node)
    ? node.children.map((child) => {
        if (ts.isJsxText(child)) return normalizeExpression(child.text);
        if (ts.isJsxExpression(child)) {
          return child.expression ? `{${normalizeExpression(child.expression.getText())}}` : "";
        }
        if (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child)) return jsxExactSignature(child);
        return child.getText();
      }).filter(Boolean)
    : [];
  return `<${opening.tagName.getText()} ${attributes.join(" ")}>${children.join("")}</${opening.tagName.getText()}>`;
}

function jsxDescendantSignatures(
  node: ts.Node,
  signature: (jsx: ts.JsxElement | ts.JsxSelfClosingElement) => string,
): string[] {
  const signatures: string[] = [];
  const visit = (child: ts.Node) => {
    if (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child)) {
      signatures.push(signature(child));
      return;
    }
    ts.forEachChild(child, visit);
  };
  visit(node);
  return signatures;
}

function jsxShapeSignature(node: ts.JsxElement | ts.JsxSelfClosingElement): string {
  const opening = ts.isJsxElement(node) ? node.openingElement : node;
  const tagName = opening.tagName.getText();
  const normalizedTag = /^[A-Z]/.test(tagName) ? "$Component" : tagName;
  const attributes = [...opening.attributes.properties]
    .map((attribute) => ts.isJsxSpreadAttribute(attribute) ? "$spread" : attribute.name.getText())
    .sort();
  const children = ts.isJsxElement(node)
    ? node.children.map((child) => {
        if (ts.isJsxText(child)) return normalizeExpression(child.text) ? "$text" : "";
      if (ts.isJsxExpression(child)) {
        if (!child.expression) return "";
        const rendered = jsxDescendantSignatures(child.expression, jsxShapeSignature);
        return rendered.length > 0 ? `$expression(${rendered.join("")})` : "$expression";
      }
        if (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child)) return jsxShapeSignature(child);
        return child.getText();
      }).filter(Boolean)
    : [];
  return `<${normalizedTag} ${attributes.join(" ")}>${children.join("")}</${normalizedTag}>`;
}

function countJSXElements(node: ts.JsxElement | ts.JsxSelfClosingElement): number {
  let count = 0;
  const visit = (child: ts.Node) => {
    if (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child)) count++;
    ts.forEachChild(child, visit);
  };
  visit(node);
  return count;
}

function flattenJSX(node: ts.JsxElement | ts.JsxSelfClosingElement): Array<ts.JsxElement | ts.JsxSelfClosingElement> {
  const elements: Array<ts.JsxElement | ts.JsxSelfClosingElement> = [];
  const visit = (child: ts.Node) => {
    if (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child)) elements.push(child);
    ts.forEachChild(child, visit);
  };
  visit(node);
  return elements;
}

function nodeTagName(node: ts.JsxElement | ts.JsxSelfClosingElement): string {
  return (ts.isJsxElement(node) ? node.openingElement : node).tagName.getText();
}

function nodeAttributes(node: ts.JsxElement | ts.JsxSelfClosingElement): Map<string, string> {
  const opening = ts.isJsxElement(node) ? node.openingElement : node;
  const attributes = new Map<string, string>();
  for (const attribute of opening.attributes.properties) {
    if (ts.isJsxSpreadAttribute(attribute)) {
      attributes.set("$spread", normalizeExpression(attribute.expression.getText()));
    } else {
      const value = attribute.initializer
        ? ts.isStringLiteral(attribute.initializer)
          ? JSON.stringify(attribute.initializer.text)
          : normalizeExpression(attribute.initializer.getText())
        : "true";
      attributes.set(attribute.name.getText(), value);
    }
  }
  return attributes;
}

function describeVariations(
  nodes: Array<ts.JsxElement | ts.JsxSelfClosingElement>,
  exactSignatures: Set<string>,
): Pick<ReactJSXReuseCandidate, "varying_attributes" | "varying_components" | "content_varies"> {
  const flattened = nodes.map(flattenJSX);
  const varyingAttributes = new Set<string>();
  const varyingComponents = new Set<string>();
  const elementCount = flattened[0]?.length ?? 0;
  for (let index = 0; index < elementCount; index++) {
    const peers = flattened.map((elements) => elements[index]).filter(
      (node): node is ts.JsxElement | ts.JsxSelfClosingElement => Boolean(node),
    );
    const names = [...new Set(peers.map(nodeTagName))].sort();
    const nodePath = `${index + 1}:${names.join("/")}`;
    if (names.length > 1 && names.some((name) => /^[A-Z]/.test(name))) {
      varyingComponents.add(nodePath);
    }

    const attributeNames = new Set(peers.flatMap((node) => [...nodeAttributes(node).keys()]));
    for (const attributeName of attributeNames) {
      const values = new Set(peers.map((node) => nodeAttributes(node).get(attributeName) ?? "$missing"));
      if (values.size > 1) varyingAttributes.add(`${nodePath}.${attributeName}`);
    }
  }
  return {
    varying_attributes: [...varyingAttributes].sort(),
    varying_components: [...varyingComponents].sort(),
    content_varies: exactSignatures.size > 1,
  };
}

function isNestedOneToOne(
  child: JSXCandidateGroup,
  parent: JSXCandidateGroup,
  sourceFile: ts.SourceFile,
): boolean {
  if (child.nodes.length !== parent.nodes.length) return false;
  const unmatchedParents = [...parent.nodes];
  return child.nodes.every((childNode) => {
    const childStart = childNode.getStart(sourceFile);
    const childEnd = childNode.getEnd();
    const parentIndex = unmatchedParents.findIndex((parentNode) =>
      parentNode !== childNode &&
      parentNode.getStart(sourceFile) < childStart &&
      parentNode.getEnd() >= childEnd,
    );
    if (parentIndex < 0) return false;
    unmatchedParents.splice(parentIndex, 1);
    return true;
  });
}

function collectRepeatedJSX(
  declaration: ts.Node,
  sourceFile: ts.SourceFile,
  maxCandidates: number,
): ReactJSXReuseCandidate[] {
  const groups = new Map<string, JSXCandidateGroup>();
  const body = getComponentBody(declaration);

  const visit = (node: ts.Node) => {
    if (node !== declaration && isComponentDeclaration(node)) return;
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const jsxElements = countJSXElements(node);
      if (jsxElements >= 2) {
        const signature = jsxShapeSignature(node);
        const group = groups.get(signature) ?? {
          signature,
          nodes: [],
          jsxElements,
          exactSignatures: new Set<string>(),
        };
        group.nodes.push(node);
        group.exactSignatures.add(jsxExactSignature(node));
        groups.set(signature, group);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(body);

  const rankedGroups = [...groups.values()]
    .filter((group) => group.nodes.length > 1)
    .sort((a, b) =>
      (b.jsxElements * (b.nodes.length - 1)) - (a.jsxElements * (a.nodes.length - 1)) ||
      a.nodes[0]!.getStart(sourceFile) - b.nodes[0]!.getStart(sourceFile),
    );
  const selectedGroups: JSXCandidateGroup[] = [];
  for (const group of rankedGroups) {
    if (selectedGroups.some((parent) => isNestedOneToOne(group, parent, sourceFile))) continue;
    selectedGroups.push(group);
  }

  const selectedCandidateGroups = selectedGroups.slice(0, maxCandidates);
  const candidateIds = selectedCandidateGroups.map((_, index) => `candidate-${index + 1}`);
  const overlaps = selectedCandidateGroups.map((group, index) => selectedCandidateGroups.flatMap((other, otherIndex) => {
    if (index === otherIndex) return [];
    const intersects = group.nodes.some((node) =>
      other.nodes.some((otherNode) =>
        node.getStart(sourceFile) < otherNode.getEnd() &&
        otherNode.getStart(sourceFile) < node.getEnd(),
      ),
    );
    return intersects ? [candidateIds[otherIndex]!] : [];
  }));
  let snippetBudget = 24_000;

  return selectedCandidateGroups
    .map((group, index) => ({
      id: `candidate-${index + 1}`,
      occurrence_count: group.nodes.length,
      jsx_elements: group.jsxElements,
      ...describeVariations(group.nodes, group.exactSignatures),
      overlaps_with: overlaps[index]!,
      occurrences: group.nodes.map((node) => {
        const start = node.getStart(sourceFile);
        const end = node.getEnd();
        const startPosition = sourceFile.getLineAndCharacterOfPosition(start);
        const endPosition = sourceFile.getLineAndCharacterOfPosition(end);
        const source = node.getText(sourceFile);
        const snippet = source.slice(0, Math.max(0, Math.min(source.length, snippetBudget)));
        snippetBudget -= snippet.length;
        return {
          line: startPosition.line + 1,
          column: startPosition.character + 1,
          end_line: endPosition.line + 1,
          end_column: endPosition.character + 1,
          start_offset: start,
          end_offset: end,
          snippet,
          snippet_truncated: snippet.length < source.length,
        };
      }),
    }));
}

function resolveTarget(
  workspaceDir: string,
  targetComponent: string,
  precomputedReport?: ReactMapReport,
): ReactMapComponentDetail {
  const target = targetComponent.trim().replace(/\\/g, "/");
  if (!target) throw new Error("target_component is required");

  const report = precomputedReport ?? analyzeReactMap(workspaceDir);
  const matches = report.component_details.filter((component) =>
    component.name === target || component.file.replace(/\\/g, "/") === target,
  );
  if (matches.length === 0) throw new Error(`React component '${target}' was not found`);
  if (matches.length > 1) {
    throw new Error(`React component '${target}' is ambiguous; pass its source file path`);
  }
  return matches[0]!;
}

function localEndpoint(endpoint: string): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error(`Invalid SLM_ENDPOINT URL: ${endpoint}`);
  }
  if (!["http:", "https:"].includes(url.protocol) ||
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error("React simplification sends source snippets only to a local SLM endpoint (localhost/loopback)");
  }
  return url.toString();
}

function parseSuggestions(content: string, candidates: ReactJSXReuseCandidate[]): ReactSimplificationSuggestion[] {
  const clean = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(clean);
  } catch {
    throw new Error("SLM returned invalid JSON for React simplification suggestions");
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { suggestions?: unknown }).suggestions)) {
    throw new Error("SLM response must contain a suggestions array");
  }
  const knownIds = new Set(candidates.map((candidate) => candidate.id));
  return (parsed as { suggestions: unknown[] }).suggestions.map((entry, index) => {
    if (!entry || typeof entry !== "object") throw new Error(`SLM suggestion ${index + 1} is not an object`);
    const item = entry as Record<string, unknown>;
    if (typeof item.candidate_id !== "string" || !knownIds.has(item.candidate_id)) {
      throw new Error(`SLM suggestion ${index + 1} references an unknown candidate`);
    }
    if (typeof item.component_name !== "string" || !/^[A-Z][A-Za-z0-9]*$/.test(item.component_name)) {
      throw new Error(`SLM suggestion ${index + 1} has an invalid component_name`);
    }
    if (typeof item.rationale !== "string" || !item.rationale.trim()) {
      throw new Error(`SLM suggestion ${index + 1} is missing a rationale`);
    }
    if (!Array.isArray(item.props_to_parameterize) ||
        item.props_to_parameterize.some((prop) => typeof prop !== "string")) {
      throw new Error(`SLM suggestion ${index + 1} has invalid props_to_parameterize`);
    }
    if (!["high", "medium", "low"].includes(String(item.confidence))) {
      throw new Error(`SLM suggestion ${index + 1} has invalid confidence`);
    }
    return {
      candidate_id: item.candidate_id,
      component_name: item.component_name,
      rationale: item.rationale.trim(),
      props_to_parameterize: item.props_to_parameterize as string[],
      confidence: item.confidence as ReactSimplificationSuggestion["confidence"],
    };
  });
}

export async function suggestReactSimplifications(
  workspaceDir: string,
  targetComponent: string,
  options: SimplificationOptions = {},
): Promise<ReactSimplificationReport> {
  const root = path.resolve(workspaceDir);
  const target = resolveTarget(root, targetComponent, options.precomputedReport);
  const targetPath = path.resolve(root, target.file);
  const sourceText = fs.readFileSync(targetPath, "utf-8");
  const sourceFile = ts.createSourceFile(
    targetPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    targetPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const errors = (ts.transpileModule(sourceText, {
    fileName: targetPath,
    compilerOptions: { jsx: ts.JsxEmit.Preserve },
    reportDiagnostics: true,
  }).diagnostics ?? []).filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error);
  if (errors.length > 0) {
    const first = errors[0]!;
    const location = first.start === undefined ? undefined : sourceFile.getLineAndCharacterOfPosition(first.start);
    throw new Error(
      `Cannot inspect JSX with syntax errors in ${target.file}${location ? `:${location.line + 1}:${location.character + 1}` : ""}: ${ts.flattenDiagnosticMessageText(first.messageText, "\n")}`,
    );
  }
  const declaration = getTargetDeclaration(sourceFile, target);
  const maxCandidates = Number.isInteger(options.maxCandidates) && options.maxCandidates! > 0
    ? Math.min(options.maxCandidates!, 5)
    : 3;
  const candidates = collectRepeatedJSX(declaration, sourceFile, maxCandidates);
  const report: ReactSimplificationReport = {
    target: { name: target.name, file: target.file, line: target.line },
    candidate_count: candidates.length,
    candidates,
    model_called: false,
    suggestions: [],
  };
  if (candidates.length === 0 || options.requestModel === false) return report;

  const endpoint = localEndpoint(
    (options.endpoint || process.env.SLM_ENDPOINT || "http://localhost:8081/v1/chat/completions").trim(),
  );
  const model = (options.model || process.env.SLM_MODEL || "qwen3.5:9b").trim();
  const fetcher = options.fetcher || fetch;
  const response = await fetcher(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    redirect: "error",
    body: JSON.stringify({
      model,
      messages: [
        {
          role: "system",
          content: "You review React JSX for safe component reuse. Candidate groups were matched by normalized JSX shape, not exact equality. Compare the included occurrence snippets before suggesting extraction. Return only JSON with a suggestions array. Never claim to edit files. Suggest extraction only when reuse improves clarity; preserve behavior.",
        },
        {
          role: "user",
          content: JSON.stringify({
            task: "Assess repeated JSX candidates and suggest whether each should become a reusable React component.",
            target_component: target.name,
            source_file: target.file,
            candidates,
            response_shape: {
              suggestions: [{
                candidate_id: "candidate-1",
                component_name: "ReusableComponent",
                rationale: "Why extraction improves reuse or readability.",
                props_to_parameterize: ["value"],
                confidence: ["high", "medium", "low"],
              }],
            },
          }),
        },
      ],
      max_tokens: 1200,
      temperature: 0.1,
      response_format: { type: "json_object" },
      chat_template_kwargs: { enable_thinking: false },
    }),
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`SLM HTTP ${response.status} for React simplification: ${body.slice(0, 200)}`);
  }
  const payload = await response.json() as {
    choices?: Array<{ message?: { content?: unknown } }>;
  };
  const content = payload.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) {
    throw new Error("SLM response is missing message content for React simplification");
  }

  report.model_called = true;
  report.model = model;
  report.suggestions = parseSuggestions(content, candidates);
  return report;
}

export interface ReactUIInsertionPreflightPlan extends ReactUIInsertionPlan {
  preflight: {
    status: "not_applicable" | "not_large" | "large_with_options" | "large_without_options" | "large_analysis_failed";
    requires_user_decision: boolean;
    size: ReactTargetSizeAssessment | null;
    simplification: ReactSimplificationReport | null;
    analysis_error?: string;
    next_step: string;
  };
}

export async function planReactUIInsertionWithPreflight(
  workspaceDir: string,
  targetComponent: string,
  query: string,
  limit = 5,
  options: Pick<SimplificationOptions, "endpoint" | "model" | "fetcher" | "maxCandidates"> = {},
): Promise<ReactUIInsertionPreflightPlan> {
  const root = path.resolve(workspaceDir);
  const reactMap = analyzeReactMap(root);
  const plan = planReactUIInsertion(root, targetComponent, query, limit, reactMap);
  if (plan.status !== "ready" || !plan.target || !plan.target_size) {
    return {
      ...plan,
      preflight: {
        status: "not_applicable",
        requires_user_decision: false,
        size: plan.target_size,
        simplification: null,
        next_step: "Resolve the insertion plan before considering a large-file refactor.",
      },
    };
  }
  if (!plan.target_size.is_large) {
    return {
      ...plan,
      preflight: {
        status: "not_large",
        requires_user_decision: false,
        size: plan.target_size,
        simplification: null,
        next_step: "Continue with the planned insertion.",
      },
    };
  }

  try {
    const simplification = await suggestReactSimplifications(root, plan.target.name, {
      maxCandidates: options.maxCandidates,
      requestModel: false,
      precomputedReport: reactMap,
    });
    const hasOptions = simplification.candidate_count > 0;
    return {
      ...plan,
      preflight: {
        status: hasOptions ? "large_with_options" : "large_without_options",
        requires_user_decision: true,
        size: plan.target_size,
        simplification,
        next_step: hasOptions
          ? "Use the included occurrence snippets and source ranges to explain a focused refactor; do not load the full target file. Ask whether to refactor first or continue, and re-plan after any edit."
          : "Tell the user the target is large but no repeated JSX was found; ask whether to continue with the insertion.",
      },
    };
  } catch (error: unknown) {
    return {
      ...plan,
      preflight: {
        status: "large_analysis_failed",
        requires_user_decision: true,
        size: plan.target_size,
        simplification: null,
        analysis_error: error instanceof Error ? error.message : String(error),
        next_step: "Show the size warning and analysis error; ask whether to retry, continue with explicit confirmation, or cancel.",
      },
    };
  }
}

export interface CrossPageJSXCandidate {
  id: string;
  page_count: number;
  jsx_elements: number;
  score: number;
  locations: Record<string, number[]>;
  shape_preview: string;
}

export interface CrossPageJSXReport {
  workspace_dir: string;
  total_files_scanned: number;
  candidate_count: number;
  candidates: CrossPageJSXCandidate[];
}

function visibleTagCount(signature: string): number {
  const matches = signature.match(/<[a-zA-Z0-9_$]+/g);
  return matches ? matches.length : 0;
}

export function findCrossPageJSXDuplicates(
  workspaceDir: string,
  options: { maxCandidates?: number; minElements?: number; precomputedReport?: ReactMapReport } = {},
): CrossPageJSXReport {
  const report = options.precomputedReport ?? analyzeReactMap(workspaceDir);
  const maxCandidates = Math.max(1, options.maxCandidates ?? 10);
  const minElements = Math.max(3, options.minElements ?? 4);
  const absRoot = path.resolve(report.workspace_dir);

  const uniqueFiles = [...new Set(report.component_details.map((d) => d.file))];
  const groups = new Map<
    string,
    {
      signature: string;
      jsxElements: number;
      files: Map<string, number[]>;
      nodesByFile: Map<string, Array<{ start: number; end: number }>>;
    }
  >();

  for (const relFile of uniqueFiles) {
    const absFile = path.join(absRoot, relFile);
    if (!fs.existsSync(absFile)) continue;
    const source = fs.readFileSync(absFile, "utf-8");
    const sf = ts.createSourceFile(absFile, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

    const visit = (node: ts.Node) => {
      if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = nodeTagName(node);
        if (tag === "Route" || tag === "Routes") return;
        const jsxElements = countJSXElements(node);
        if (jsxElements >= minElements) {
          const sig = jsxShapeSignature(node);
          if (visibleTagCount(sig) >= 3) {
            const g = groups.get(sig) ?? {
              signature: sig,
              jsxElements,
              files: new Map<string, number[]>(),
              nodesByFile: new Map<string, Array<{ start: number; end: number }>>(),
            };
            const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
            const lines = g.files.get(relFile) ?? [];
            lines.push(line);
            g.files.set(relFile, lines);

            const spans = g.nodesByFile.get(relFile) ?? [];
            spans.push({ start: node.getStart(sf), end: node.getEnd() });
            g.nodesByFile.set(relFile, spans);

            groups.set(sig, g);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  const ranked = [...groups.values()]
    .filter((g) => g.files.size >= 2)
    .sort((a, b) => b.jsxElements * (b.files.size - 1) - a.jsxElements * (a.files.size - 1));

  const selected: typeof ranked = [];
  for (const g of ranked) {
    const isNested = selected.some((parent) => {
      if (parent.files.size !== g.files.size) return false;
      for (const [file, childSpans] of g.nodesByFile.entries()) {
        const parentSpans = parent.nodesByFile.get(file);
        if (!parentSpans || parentSpans.length !== childSpans.length) return false;
        const allInside = childSpans.every((cs, idx) => {
          const ps = parentSpans[idx]!;
          return cs.start >= ps.start && cs.end <= ps.end;
        });
        if (!allInside) return false;
      }
      return true;
    });
    if (!isNested) selected.push(g);
  }

  const candidates = selected.slice(0, maxCandidates).map((g, idx) => ({
    id: `cross-${idx + 1}`,
    page_count: g.files.size,
    jsx_elements: g.jsxElements,
    score: g.jsxElements * (g.files.size - 1),
    locations: Object.fromEntries(g.files),
    shape_preview: g.signature.slice(0, 140),
  }));

  return {
    workspace_dir: report.workspace_dir,
    total_files_scanned: uniqueFiles.length,
    candidate_count: candidates.length,
    candidates,
  };
}
