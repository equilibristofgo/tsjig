import fs from "node:fs";
import path from "node:path";
import postcss from "postcss";
import { parse as parseHTML } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import { walkWorkspaceSourceFiles } from "./ast_inspector.js";

type HTMLNode = DefaultTreeAdapterTypes.Node;
type HTMLElementNode = DefaultTreeAdapterTypes.Element;

const MAX_TREE_NODES = 120;
const MAX_TREE_DEPTH = 10;

export interface HTMLTagMapNode {
  tag: string;
  line: number | null;
  attributes: string[];
  text?: string;
  children: HTMLTagMapNode[];
  truncated?: boolean;
}

export interface HTMLUISurface {
  kind: "page" | "template";
  file: string;
  name: string;
  line: number | null;
  title?: string;
  tags: string[];
  ids: string[];
  classes: string[];
  labels: string[];
  scripts: string[];
  stylesheets: string[];
  css_selectors: string[];
  custom_elements: HTMLCustomElementDefinition[];
  outline: HTMLTagMapNode[];
  truncated: boolean;
}

export interface HTMLCustomElementDefinition {
  tag: string;
  class_name: string;
  file: string;
  line: number;
}

export interface HTMLTagMapReport {
  workspace: string;
  indexed_files: number;
  indexed_pages: number;
  indexed_templates: number;
  custom_elements: HTMLCustomElementDefinition[];
  surfaces: HTMLUISurface[];
}

export interface HTMLUISearchMatch {
  kind: HTMLUISurface["kind"];
  file: string;
  name: string;
  line: number | null;
  title?: string;
  score: number;
  matched_terms: string[];
  matched_fields: string[];
  tags: string[];
  ids: string[];
  classes: string[];
  scripts: string[];
  stylesheets: string[];
  css_selectors: string[];
  custom_elements: HTMLCustomElementDefinition[];
  outline: HTMLTagMapNode[];
}

function isElement(node: HTMLNode): node is HTMLElementNode {
  return "tagName" in node;
}

function isTemplate(node: HTMLElementNode): node is DefaultTreeAdapterTypes.Template {
  return node.tagName === "template" && "content" in node;
}

function isTextNode(node: HTMLNode): node is DefaultTreeAdapterTypes.TextNode {
  return node.nodeName === "#text";
}

function childNodes(node: HTMLNode): HTMLNode[] {
  return "childNodes" in node ? node.childNodes : [];
}

function elementChildren(node: HTMLNode): HTMLElementNode[] {
  return childNodes(node).filter(isElement);
}

function attribute(element: HTMLElementNode, name: string): string | undefined {
  return element.attrs.find((item) => item.name === name)?.value;
}

function relativePath(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join("/");
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function readDirectText(element: HTMLElementNode): string | undefined {
  const text = childNodes(element)
    .filter((child) => child.nodeName === "#text")
    .map(collectText)
    .join(" ");
  const normalized = normalizeText(text);
  return normalized ? normalized.slice(0, 100) : undefined;
}

function collectText(node: HTMLNode): string {
  if (isTextNode(node)) return node.value;
  if (isElement(node) && isTemplate(node)) return childNodes(node.content).map(collectText).join(" ");
  return childNodes(node).map(collectText).join(" ");
}

function visitElements(
  nodes: HTMLNode[],
  visitor: (element: HTMLElementNode) => void,
  expandTemplates = true,
): void {
  for (const node of nodes) {
    if (isElement(node)) {
      visitor(node);
      if (isTemplate(node)) {
        if (expandTemplates) visitElements(childNodes(node.content), visitor, expandTemplates);
      } else {
        visitElements(childNodes(node), visitor, expandTemplates);
      }
    } else {
      visitElements(childNodes(node), visitor, expandTemplates);
    }
  }
}

function visibleAttributes(element: HTMLElementNode): string[] {
  return element.attrs
    .map(({ name, value }) => `${name}="${normalizeText(value).replace(/"/g, "&quot;").slice(0, 120)}"`)
    .slice(0, 20);
}

function buildOutline(nodes: HTMLNode[], expandTemplates: boolean): { outline: HTMLTagMapNode[]; truncated: boolean } {
  const budget = { remaining: MAX_TREE_NODES, truncated: false };

  function buildNode(node: HTMLElementNode, depth: number): HTMLTagMapNode {
    budget.remaining--;
    const sourceLine = node.sourceCodeLocation?.startLine ?? null;
    const children = isTemplate(node) && !expandTemplates ? [] : elementChildren(node);
    const childOutlines: HTMLTagMapNode[] = [];

    if (depth >= MAX_TREE_DEPTH && children.length > 0) {
      budget.truncated = true;
    } else {
      for (let index = 0; index < children.length; index++) {
        if (budget.remaining <= 0) {
          budget.truncated = true;
          break;
        }
        childOutlines.push(buildNode(children[index], depth + 1));
      }
    }

    const text = readDirectText(node);
    return {
      tag: node.tagName,
      line: sourceLine,
      attributes: visibleAttributes(node),
      ...(text ? { text } : {}),
      children: childOutlines,
      ...(childOutlines.length < children.length ? { truncated: true } : {}),
    };
  }

  const outline: HTMLTagMapNode[] = [];
  for (const node of nodes) {
    if (!isElement(node)) continue;
    if (budget.remaining <= 0) {
      budget.truncated = true;
      break;
    }
    outline.push(buildNode(node, 0));
  }
  return { outline, truncated: budget.truncated };
}

function localStylesheetFiles(root: string, htmlFile: string, document: HTMLNode): { hrefs: string[]; files: string[] } {
  const hrefs: string[] = [];
  const files: string[] = [];
  const realRoot = fs.realpathSync(root);
  const rootPrefix = `${realRoot}${path.sep}`;

  visitElements([document], (element) => {
    if (element.tagName !== "link" || !attribute(element, "rel")?.toLowerCase().split(/\s+/).includes("stylesheet")) return;
    const href = attribute(element, "href");
    if (!href) return;
    hrefs.push(href);
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(href)) return;
    const localPath = href.split(/[?#]/, 1)[0];
    const candidates = localPath.startsWith("/")
      ? [
          path.resolve(root, `.${localPath}`),
          ...publicDirectoryCandidates(root, htmlFile, localPath),
        ]
      : [path.resolve(path.dirname(htmlFile), localPath)];
    for (const resolved of candidates) {
      if (!resolved.startsWith(`${path.resolve(root)}${path.sep}`) || !fs.existsSync(resolved) || !resolved.toLowerCase().endsWith(".css")) continue;
      const realResolved = fs.realpathSync(resolved);
      if (!realResolved.startsWith(rootPrefix)) continue;
      files.push(realResolved);
      break;
    }
  });
  return { hrefs: [...new Set(hrefs)], files: [...new Set(files)] };
}

function publicDirectoryCandidates(root: string, htmlFile: string, href: string): string[] {
  const candidates: string[] = [];
  const rootAbs = path.resolve(root);
  for (let dir = path.dirname(htmlFile); dir.startsWith(rootAbs); dir = path.dirname(dir)) {
    candidates.push(path.resolve(dir, "public", `.${href}`));
    if (dir === rootAbs) break;
  }
  return candidates;
}

function cssSelectors(files: string[], document: HTMLNode): string[] {
  const selectors = new Set<string>();
  const cssTexts = files.map((file) => fs.readFileSync(file, "utf8"));
  visitElements([document], (element) => {
    if (element.tagName === "style") cssTexts.push(collectText(element));
  });
  for (const text of cssTexts) {
    const root = postcss.parse(text);
    root.walkRules((rule) => {
      selectors.add(rule.selector);
    });
  }
  return [...selectors].slice(0, 100);
}

function scriptReferences(document: HTMLNode): string[] {
  const scripts: string[] = [];
  visitElements([document], (element) => {
    if (element.tagName !== "script") return;
    const src = attribute(element, "src");
    if (src) scripts.push(src);
  });
  return [...new Set(scripts)];
}

function titleFrom(document: HTMLNode): string | undefined {
  let title: string | undefined;
  visitElements([document], (element) => {
    if (!title && element.tagName === "title") title = normalizeText(collectText(element));
  });
  return title;
}

function findCustomElementDefinitions(root: string): HTMLCustomElementDefinition[] {
  const sourceFiles = [...walkWorkspaceSourceFiles(root).values()]
    .flat()
    .filter((file) => /\.(?:[cm]?[jt]sx?)$/i.test(file) && !file.endsWith(".d.ts"))
    .sort();
  const definitions: HTMLCustomElementDefinition[] = [];
  const pattern = /\bcustomElements\s*\.\s*define\s*\(\s*(['"])([a-z][a-z\d._]*-[a-z\d._-]+)\1\s*,\s*(?:([A-Za-z_$][\w$]*)|class\s+([A-Za-z_$][\w$]*))/g;

  for (const file of sourceFiles) {
    const source = fs.readFileSync(file, "utf8");
    for (const match of source.matchAll(pattern)) {
      const offset = match.index ?? 0;
      definitions.push({
        tag: match[2],
        class_name: match[3] ?? match[4] ?? "anonymous",
        file: relativePath(root, file),
        line: source.slice(0, offset).split("\n").length,
      });
    }
  }
  return definitions;
}

function collectPageRoots(document: HTMLNode): HTMLNode[] {
  let body: HTMLElementNode | undefined;
  visitElements([document], (element) => {
    if (!body && element.tagName === "body") body = element;
  });
  return body ? childNodes(body) : childNodes(document);
}

function allTagsAndAttributes(nodes: HTMLNode[]): { tags: string[]; ids: string[]; classes: string[]; labels: string[] } {
  const tags = new Set<string>();
  const ids = new Set<string>();
  const classes = new Set<string>();
  const labels = new Set<string>();
  visitElements(nodes, (element) => {
    tags.add(element.tagName);
    const id = attribute(element, "id");
    if (id) ids.add(id);
    for (const name of (attribute(element, "class") ?? "").split(/\s+/).filter(Boolean)) classes.add(name);
    const ariaLabel = attribute(element, "aria-label");
    const title = attribute(element, "title");
    if (ariaLabel) labels.add(ariaLabel);
    if (title) labels.add(title);
    const text = readDirectText(element);
    if (text) labels.add(text);
  }, false);
  return {
    tags: [...tags].sort(),
    ids: [...ids].sort(),
    classes: [...classes].sort(),
    labels: [...labels].slice(0, 200),
  };
}

export function analyzeHTMLTagMap(workspaceDir: string): HTMLTagMapReport {
  const root = path.resolve(workspaceDir);
  const htmlFiles = [...walkWorkspaceSourceFiles(root).values()]
    .flat()
    .filter((file) => /\.html?$/i.test(file))
    .sort();
  const surfaces: HTMLUISurface[] = [];
  const customElementDefinitions = findCustomElementDefinitions(root);

  for (const htmlFile of htmlFiles) {
    const document = parseHTML(fs.readFileSync(htmlFile, "utf8"), { sourceCodeLocationInfo: true });
    const pageRoots = collectPageRoots(document);
    const pageTree = buildOutline(pageRoots, false);
    const metadata = allTagsAndAttributes(pageRoots);
    const styles = localStylesheetFiles(root, htmlFile, document);
    const title = titleFrom(document);
    const scripts = scriptReferences(document);
    const selectors = cssSelectors(styles.files, document);
    const customElements = customElementDefinitions.filter((definition) => metadata.tags.includes(definition.tag));
    const page: HTMLUISurface = {
      kind: "page",
      file: relativePath(root, htmlFile),
      name: path.basename(htmlFile),
      line: 1,
      ...(title ? { title } : {}),
      ...metadata,
      scripts,
      stylesheets: styles.hrefs,
      css_selectors: selectors,
      custom_elements: customElements,
      outline: pageTree.outline,
      truncated: pageTree.truncated,
    };
    surfaces.push(page);

    let templateIndex = 0;
    visitElements([document], (element) => {
      if (!isTemplate(element)) return;
      templateIndex++;
      const templateRoots = childNodes(element.content);
      const tree = buildOutline(templateRoots, false);
      const templateMetadata = allTagsAndAttributes(templateRoots);
      const id = attribute(element, "id");
      const classes = (attribute(element, "class") ?? "").split(/\s+/).filter(Boolean);
      const name = id ? `template#${id}` : classes.length ? `template.${classes.join(".")}` : `template-${templateIndex}`;
      const surface: HTMLUISurface = {
        kind: "template",
        file: relativePath(root, htmlFile),
        name,
        line: element.sourceCodeLocation?.startLine ?? null,
        ...(title ? { title } : {}),
        ...templateMetadata,
        scripts,
        stylesheets: styles.hrefs,
        css_selectors: selectors,
        custom_elements: customElementDefinitions.filter((definition) => templateMetadata.tags.includes(definition.tag)),
        outline: tree.outline,
        truncated: tree.truncated,
      };
      surfaces.push(surface);
    });
  }

  return {
    workspace: root,
    indexed_files: htmlFiles.length,
    indexed_pages: htmlFiles.length,
    indexed_templates: surfaces.filter((surface) => surface.kind === "template").length,
    custom_elements: customElementDefinitions,
    surfaces,
  };
}

function normalizeSearchText(value: string): string {
  return value.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
}

function surfaceFields(surface: HTMLUISurface): Record<string, string[]> {
  const texts: string[] = [];
  const visit = (nodes: HTMLTagMapNode[]) => {
    for (const node of nodes) {
      if (node.text) texts.push(node.text);
      visit(node.children);
    }
  };
  visit(surface.outline);
  return {
    tags: surface.tags,
    ids: surface.ids,
    classes: surface.classes,
    labels: surface.labels,
    text: texts,
    css_selectors: surface.css_selectors,
    custom_elements: surface.custom_elements.map((definition) => `${definition.tag} ${definition.class_name} ${definition.file}`),
    scripts: surface.scripts,
    stylesheets: surface.stylesheets,
    source: [surface.file, surface.name, surface.title ?? ""],
  };
}

function relevantOutline(nodes: HTMLTagMapNode[], terms: string[], maxNodes = 50): HTMLTagMapNode[] {
  const budget = { remaining: maxNodes, hits: 0 };

  function boundedCopy(node: HTMLTagMapNode): HTMLTagMapNode {
    budget.remaining--;
    const children: HTMLTagMapNode[] = [];
    for (const child of node.children) {
      if (budget.remaining <= 0) break;
      children.push(boundedCopy(child));
    }
    return {
      ...node,
      children,
      ...(children.length < node.children.length ? { truncated: true } : {}),
    };
  }

  function findMatches(node: HTMLTagMapNode): HTMLTagMapNode | undefined {
    const content = normalizeSearchText([
      node.tag,
      ...node.attributes,
      node.text ?? "",
    ].join(" "));
    if (terms.some((term) => content.includes(term))) {
      if (budget.hits >= 10 || budget.remaining <= 0) return undefined;
      budget.hits++;
      return boundedCopy(node);
    }
    const children = node.children
      .map(findMatches)
      .filter((child): child is HTMLTagMapNode => Boolean(child));
    if (children.length === 0) return undefined;
    budget.remaining--;
    if (budget.remaining < 0) return undefined;
    return { ...node, children };
  }

  return nodes.map(findMatches).filter((node): node is HTMLTagMapNode => Boolean(node));
}

function matchingValues(values: string[], terms: string[], limit = 20): string[] {
  return values
    .filter((value) => terms.some((term) => normalizeSearchText(value).includes(term)))
    .slice(0, limit);
}

export function searchHTMLUI(workspaceDir: string, query: string, limit = 5): {
  query: string;
  indexed_pages: number;
  indexed_templates: number;
  matches: HTMLUISearchMatch[];
} {
  const report = analyzeHTMLTagMap(workspaceDir);
  const terms = [...new Set(normalizeSearchText(query).match(/[\p{L}\p{N}_-]+/gu) ?? [])];
  if (terms.length === 0) {
    throw new Error("HTML UI search query must contain at least one searchable word.");
  }

  const weights: Record<string, number> = {
    tags: 5,
    ids: 6,
    classes: 6,
    labels: 3,
    text: 2,
    css_selectors: 2,
    custom_elements: 7,
    scripts: 1,
    stylesheets: 1,
    source: 1,
  };
  const matches: HTMLUISearchMatch[] = [];

  for (const surface of report.surfaces) {
    const fields = surfaceFields(surface);
    const matchedFields = new Set<string>();
    const matchedTerms = new Set<string>();
    let score = 0;
    for (const term of terms) {
      for (const [field, values] of Object.entries(fields)) {
        if (values.some((value) => normalizeSearchText(value).includes(term))) {
          matchedFields.add(field);
          matchedTerms.add(term);
          score += weights[field] ?? 1;
        }
      }
    }
    if (score === 0) continue;
    matches.push({
      kind: surface.kind,
      file: surface.file,
      name: surface.name,
      line: surface.line,
      ...(surface.title ? { title: surface.title } : {}),
      score,
      matched_terms: [...matchedTerms],
      matched_fields: [...matchedFields],
      tags: matchingValues(surface.tags, terms),
      ids: matchingValues(surface.ids, terms),
      classes: matchingValues(surface.classes, terms),
      scripts: surface.scripts.slice(0, 10),
      stylesheets: surface.stylesheets.slice(0, 10),
      css_selectors: matchingValues(surface.css_selectors, terms),
      custom_elements: surface.custom_elements.filter((definition) =>
        terms.some((term) => normalizeSearchText(`${definition.tag} ${definition.class_name} ${definition.file}`).includes(term))),
      outline: relevantOutline(surface.outline, terms),
    });
  }

  matches.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file) || a.name.localeCompare(b.name));
  return {
    query,
    indexed_pages: report.indexed_pages,
    indexed_templates: report.indexed_templates,
    matches: matches.slice(0, Math.max(1, Math.min(20, Math.floor(limit)))),
  };
}

function renderOutline(nodes: HTMLTagMapNode[], indent = ""): string[] {
  const lines: string[] = [];
  for (const node of nodes) {
    const details = [
      node.attributes.length ? node.attributes.join(" ") : "",
      node.text ? `"${node.text}"` : "",
      node.line ? `L${node.line}` : "",
    ].filter(Boolean).join(" ");
    lines.push(`${indent}<${node.tag}>${details ? ` ${details}` : ""}`);
    lines.push(...renderOutline(node.children, `${indent}  `));
    if (node.truncated) lines.push(`${indent}  … outline truncated`);
  }
  return lines;
}

export function renderHTMLTagMapMermaid(surface: HTMLUISurface): string[] {
  const lines = ["flowchart TD"];
  let nextId = 0;

  function addNode(node: HTMLTagMapNode, parentId?: string): void {
    const id = `n${nextId++}`;
    const details = [
      `<${node.tag}>`,
      node.attributes.slice(0, 4).join(" ").slice(0, 160),
      node.text ? `"${node.text}"` : "",
      node.line ? `L${node.line}` : "",
    ].filter(Boolean).join(" | ");
    lines.push(`  ${id}["${escapeMermaidLabel(details)}"]`);
    if (parentId) lines.push(`  ${parentId} --> ${id}`);
    for (const child of node.children) addNode(child, id);
    if (node.truncated) {
      const truncationId = `n${nextId++}`;
      lines.push(`  ${truncationId}["... outline truncated"]`, `  ${id} --> ${truncationId}`);
    }
  }

  for (const node of surface.outline) addNode(node);
  if (surface.outline.length === 0) lines.push('  empty["No visible elements"]');
  if (surface.truncated) lines.push('  mapTruncated["... map truncated"]');
  return lines;
}

function escapeMermaidLabel(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\r?\n/g, " ");
}

export function renderHTMLTagMapMarkdown(report: HTMLTagMapReport): string {
  const lines = [
    "# Vanilla HTML Tag Map",
    "",
    `Indexed ${report.indexed_pages} HTML page(s) and ${report.indexed_templates} template(s).`,
    "",
  ];
  for (const surface of report.surfaces) {
    const heading = surface.kind === "page" ? `Page: ${surface.file}` : `Template: ${surface.file} — ${surface.name}`;
    lines.push(`## ${heading}`, "");
    if (surface.title) lines.push(`Title: ${surface.title}`, "");
    lines.push(`Tags: ${surface.tags.map((tag) => `\`<${tag}>\``).join(", ") || "none"}`);
    if (surface.ids.length) lines.push(`IDs: ${surface.ids.map((id) => `\`${id}\``).join(", ")}`);
    if (surface.classes.length) lines.push(`Classes: ${surface.classes.map((name) => `\`.${name}\``).join(", ")}`);
    if (surface.scripts.length) lines.push(`Scripts: ${surface.scripts.join(", ")}`);
    if (surface.stylesheets.length) lines.push(`Stylesheets: ${surface.stylesheets.join(", ")}`);
    if (surface.css_selectors.length) lines.push(`CSS selectors: ${surface.css_selectors.join(", ")}`);
    if (surface.custom_elements.length) {
      lines.push(`Custom elements: ${surface.custom_elements.map((item) => `<${item.tag}> → ${item.class_name} (${item.file}:${item.line})`).join(", ")}`);
    }
    lines.push("", "```mermaid", ...renderHTMLTagMapMermaid(surface), "```", "");
    lines.push("", "```text", ...renderOutline(surface.outline), "```", "");
    if (surface.truncated) lines.push("_Outline truncated to keep the map compact._", "");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}
