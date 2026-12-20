import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DocSlice } from "./ast_inspector.js";
import { DocSliceRecord, DocState, loadDocState, scanWorkspaceDocSlices, validateDocAnswer } from "./doc_interview.js";
import {
  analyzeReactMap,
  ReactMapComponent,
  ReactMapComponentDetail,
  ReactMapJSXNode,
  ReactMapPage,
  ReactMapReport,
} from "./react_map.js";
import { analyzeHTMLTagMap, HTMLTagMapNode, HTMLTagMapReport, renderHTMLTagMapMermaid } from "./html_tag_map.js";
import { loadWorkspaceRules, StyleRuleSpec } from "./rules_engine.js";

export interface AntoraRenderOptions {
  outDir?: string; // default: "docs"
  moduleName?: string; // default: "ROOT"
}

interface GitSourceContext {
  blobBaseURL: string;
  workspaceRel: string;
}

function sanitizeSlug(s: string): string {
  const cleaned = s
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "tsjig-docs";
}

function sliceSlug(slice: DocSlice): string {
  return sanitizeSlug(slice.rel_dir === "." ? slice.module_name : slice.rel_dir);
}

function escapeAdocAttrRefs(s: string): string {
  return s.replace(/\{([a-zA-Z0-9_-]+)\}/g, "\\{$1}");
}

function sanitizeCell(s: string): string {
  return escapeAdocAttrRefs(s.replace(/\|/g, "\\|").replace(/\n/g, " ").trim());
}

function resolveGitSourceContext(absWorkspace: string): GitSourceContext {
  try {
    const repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: absWorkspace,
      stdio: "pipe",
      encoding: "utf-8",
    }).trim();
    const remoteRaw = execFileSync("git", ["remote", "get-url", "origin"], {
      cwd: absWorkspace,
      stdio: "pipe",
      encoding: "utf-8",
    }).trim();
    let repoURL = remoteRaw.replace(/\.git$/, "");
    if (repoURL.startsWith("git@")) {
      const rest = repoURL.slice(4);
      const idx = rest.indexOf(":");
      if (idx > 0) repoURL = `https://${rest.slice(0, idx)}/${rest.slice(idx + 1)}`;
    }
    if (!repoURL.startsWith("http")) return { blobBaseURL: "", workspaceRel: "." };
    let branch = "main";
    try {
      const b = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
        cwd: absWorkspace,
        stdio: "pipe",
        encoding: "utf-8",
      }).trim();
      if (b && b !== "HEAD") branch = b;
    } catch {
      // default main
    }
    const wsRel = path.relative(repoRoot, absWorkspace).replace(/\\/g, "/") || ".";
    const seg = repoURL.includes("gitlab.com") ? "/-/blob/" : "/blob/";
    return { blobBaseURL: `${repoURL}${seg}${branch}`, workspaceRel: wsRel };
  } catch {
    return { blobBaseURL: "", workspaceRel: "." };
  }
}

function formatSourceLink(relDir: string, file: string, line: number, gitSrc: GitSourceContext): string {
  const label = `${file}:${line}`;
  const url = sourceURL(relDir, file, line, gitSrc);
  return url ? `${url}[\`${label}\`,window=_blank]` : `\`${label}\``;
}

function sourceURL(relDir: string, file: string, line: number, gitSrc: GitSourceContext): string {
  if (!gitSrc.blobBaseURL) return "";
  const parts = [
    gitSrc.workspaceRel && gitSrc.workspaceRel !== "." ? gitSrc.workspaceRel : "",
    relDir && relDir !== "." ? relDir : "",
    file,
  ].filter(Boolean);
  return `${gitSrc.blobBaseURL}/${parts.join("/")}#L${line}`;
}

function findExistingDocumentation(absWorkspace: string): string[] {
  const docsRoot = path.join(absWorkspace, "docs");
  if (!fs.existsSync(docsRoot)) return [];
  const supported = new Set([".md", ".html", ".mp4", ".srt", ".vtt"]);
  const files: string[] = [];

  const visit = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "modules") visit(full);
      } else if (entry.isFile() && supported.has(path.extname(entry.name).toLowerCase())) {
        files.push(path.relative(absWorkspace, full).replace(/\\/g, "/"));
      }
    }
  };
  visit(docsRoot);
  return files.sort();
}

function renderExistingDocumentationPage(
  files: string[],
  gitSrc: GitSourceContext,
): string {
  const out = [
    "= Existing Guides and Tutorial Media",
    ":toc:",
    "",
    "Original Markdown guides and tutorial assets stay in the repository's `docs/` tree. This page links to those source files instead of copying or regenerating them.",
    "",
  ];
  if (files.length === 0) {
    out.push("No Markdown guides or supported tutorial assets were found under `docs/`.");
    return out.join("\n") + "\n";
  }

  const grouped = new Map<string, string[]>();
  for (const file of files) {
    const directory = path.posix.dirname(file);
    const entries = grouped.get(directory) ?? [];
    entries.push(file);
    grouped.set(directory, entries);
  }

  for (const [directory, entries] of grouped) {
    out.push(`== ${directory}`, "");
    for (const file of entries) {
      const url = sourceURL(".", file, 1, gitSrc).replace(/#L1$/, "");
      out.push(url ? `* link:${url}[\`${path.posix.basename(file)}\`]` : `* \`${file}\``);
    }
    out.push("");
  }
  return out.join("\n");
}

function escapeMermaidLabel(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\r?\n/g, " ");
}

function componentKey(component: ReactMapComponent): string {
  return `${component.file}#${component.name}`;
}

function componentSource(component: ReactMapComponent, gitSrc: GitSourceContext): string {
  return formatSourceLink(".", component.file, component.line, gitSrc);
}

function componentAnchor(component: ReactMapComponent): string {
  return `component-${sanitizeSlug(`${component.name}-${component.file}`)}`;
}

function componentCatalogRef(component: ReactMapComponent): string {
  return `xref:component-index.adoc#${componentAnchor(component)}[\`${component.name}\`]`;
}

function routeSource(page: ReactMapPage, gitSrc: GitSourceContext): string {
  return formatSourceLink(".", page.file, page.route_line, gitSrc);
}

function renderComponentHTMLDiagram(component: ReactMapComponentDetail): string[] {
  const lines = [
    "flowchart TB",
    `  subgraph component["${escapeMermaidLabel(`${component.name}<br/>${component.file}:${component.line}`)}"]`,
    "    direction TB",
  ];
  let nextId = 0;
  let remaining = 240;
  let truncated = component.tree_truncated;

  const renderNode = (node: ReactMapJSXNode, indent: string, parentId?: string): void => {
    if (node.kind === "fragment") {
      for (const child of node.children) renderNode(child, indent, parentId);
      return;
    }
    if (remaining <= 0) {
      truncated = true;
      return;
    }
    remaining--;
    const id = `element${nextId++}`;
    const tag = `<${node.name}>${node.kind === "component" ? " [React component]" : ""}`;
    const attributes = Object.entries(node.attributes)
      .map(([name, value]) => `${name}=${JSON.stringify(value)}`)
      .join(" ");
    lines.push(`${indent}${id}["${escapeMermaidLabel(`${tag}${attributes ? ` ${attributes}` : ""}`)}"]`);
    if (parentId) lines.push(`${indent}${parentId} --> ${id}`);
    for (const child of node.children) renderNode(child, indent, id);
  };

  for (const node of component.jsx_tree) renderNode(node, "      ");
  if (truncated) lines.push('      omitted["... JSX outline truncated"]');
  if (nextId === 0 && !truncated) lines.push('      empty["No JSX elements detected"]');
  lines.push("  end");
  return lines;
}

function componentSelectorText(component: ReactMapComponentDetail): string {
  if (component.selectors.length === 0) return "_none_";
  return component.selectors
    .map((selector) => `\`${sanitizeCell(`${selector.attribute}=${JSON.stringify(selector.value)}`)}\``)
    .join(", ");
}

function renderComponentIndexPage(
  title: string,
  report: ReactMapReport,
  gitSrc: GitSourceContext,
): string {
  const out = [
    `= ${title} — React Component Index`,
    ":toc:",
    "",
    "Search this page for component names, routes, HTML IDs, `data-testid`, accessible labels, visible JSX text, icon component names, or source comments. Each entry links to its direct parent components, routes, source, and a compact JSX/HTML box diagram.",
    "",
    "[NOTE]",
    "====",
    "Each component has its own collapsible box diagram, capped at 240 JSX elements. Conditional and repeated branches are shown together as a static approximation; selector values are scanned across the full component.",
    "Components marked `_unmapped_` have no statically resolved route; they may be unreferenced, dynamically composed, or referenced through an import the analyzer cannot resolve.",
    "====",
    "",
    "== Component Directory",
    "",
    '[cols="2,2,1,4", options="header"]',
    "|===",
    "| Component | Source | Routes | Selectors",
    "",
  ];
  for (const component of report.component_details) {
    const routes = component.routes.length > 0
      ? component.routes.map((route) => `\`${sanitizeCell(route)}\``).join(", ")
      : "_unmapped_";
    out.push(
      `| ${componentCatalogRef(component)} | ${componentSource(component, gitSrc)} | ${routes} | ${componentSelectorText(component)}`,
    );
  }
  out.push("|===", "", "== Component Details", "");

  for (const component of report.component_details) {
    const childComponents = report.component_edges
      .filter((edge) => componentKey(edge.parent) === componentKey(component))
      .map((edge) => edge.child)
      .sort((a, b) => componentKey(a).localeCompare(componentKey(b)));
    out.push(
      `[[${componentAnchor(component)}]]`,
      "[%collapsible]",
      `.${component.name} — \`${sanitizeCell(component.file)}:${component.line}\``,
      "====",
      `* Source: ${componentSource(component, gitSrc)}`,
      `* Routes: ${component.routes.length > 0 ? component.routes.map((route) => `\`${sanitizeCell(route)}\``).join(", ") : "_not mapped to a detected route_"}`,
      `* Used by: ${component.used_by.length > 0 ? component.used_by.map(componentCatalogRef).join(", ") : "_no direct component parents detected_"}`,
      `* Child components: ${childComponents.length > 0 ? childComponents.map(componentCatalogRef).join(", ") : "_none resolved in the workspace_"}`,
      `* Search terms: ${component.search_terms.length > 0 ? component.search_terms.map((term) => `\`${sanitizeCell(term)}\``).join(", ") : "_component name and selectors_"}`,
      "* Selectors:",
    );
    if (component.selectors.length === 0) {
      out.push("** No `id`, `data-testid`, `aria-label`, `title`, `role`, or `name` attributes detected.");
    } else {
      for (const selector of component.selectors) {
        out.push(
          `** \`${sanitizeCell(`${selector.attribute}=${JSON.stringify(selector.value)}`)}\` — line ${selector.line}`,
        );
      }
    }
    out.push("", "* JSX/HTML boxes:", "", "[mermaid, opts=inline]", "....");
    out.push(...renderComponentHTMLDiagram(component));
    out.push("....", "====", "");
  }
  return out.join("\n");
}

function renderNestedPageDiagram(page: ReactMapPage, report: ReactMapReport): string[] {
  const pageComponents = [...page.components, ...page.wrappers, page.entry_component];
  const pageKeys = new Set(pageComponents.map(componentKey));
  const childrenByParent = new Map<string, ReactMapComponent[]>();
  for (const edge of report.component_edges) {
    const parentKey = componentKey(edge.parent);
    const childKey = componentKey(edge.child);
    if (!pageKeys.has(parentKey) || !pageKeys.has(childKey)) continue;
    const children = childrenByParent.get(parentKey) ?? [];
    children.push(edge.child);
    childrenByParent.set(parentKey, children);
  }
  for (const children of childrenByParent.values()) {
    children.sort((a, b) => componentKey(a).localeCompare(componentKey(b)));
  }

  const sharedByKey = new Map(report.shared_components.map((component) => [componentKey(component), component]));
  let nextId = 0;
  const renderComponent = (
    component: ReactMapComponent,
    indent: string,
    ancestry: Set<string>,
    continuation?: (indent: string, ancestry: Set<string>) => string[],
  ): string[] => {
    const key = componentKey(component);
    const id = `box${nextId++}`;
    const isCycle = ancestry.has(key);
    const shared = sharedByKey.get(key);
    const sharedLabel = shared ? ` (shared by ${shared.page_count} routes)` : "";
    const cycleLabel = isCycle ? " (cycle)" : "";
    const label = `${escapeMermaidLabel(`${component.name}${sharedLabel}${cycleLabel}`)}<br/>${escapeMermaidLabel(`${component.file}:${component.line}`)}`;
    const children = isCycle ? [] : childrenByParent.get(key) ?? [];
    if (children.length === 0 && !continuation) {
      return [`${indent}${id}["${label}"]`];
    }

    const nextAncestry = new Set(ancestry);
    nextAncestry.add(key);
    const lines = [`${indent}subgraph ${id}["${label}"]`, `${indent}  direction TB`];
    for (const child of children) {
      lines.push(...renderComponent(child, `${indent}  `, nextAncestry));
    }
    if (continuation) lines.push(...continuation(`${indent}  `, nextAncestry));
    lines.push(`${indent}end`);
    return lines;
  };

  const renderWrappedPage = (index: number, indent: string, ancestry: Set<string>): string[] => {
    if (index >= page.wrappers.length) {
      return renderComponent(page.entry_component, indent, ancestry);
    }
    return renderComponent(
      page.wrappers[index],
      indent,
      ancestry,
      (childIndent, childAncestry) => renderWrappedPage(index + 1, childIndent, childAncestry),
    );
  };

  const routeLabel = `${escapeMermaidLabel(page.route)}<br/>${escapeMermaidLabel(`${page.file}:${page.route_line}`)}`;
  return [
    "flowchart TB",
    `  subgraph page["${routeLabel}"]`,
    "    direction TB",
    ...renderWrappedPage(0, "    ", new Set()),
    "  end",
  ];
}

function renderPageJSXDiagram(page: ReactMapPage, report: ReactMapReport): string[] {
  const entry = report.component_details.find((component) => componentKey(component) === componentKey(page.entry_component));
  if (!entry) return ["flowchart TB", `  missing["No JSX detail found for ${escapeMermaidLabel(page.entry_component.name)}"]`];

  const routeLabel = `${escapeMermaidLabel(page.route)}<br/>${escapeMermaidLabel(`${page.file}:${page.route_line}`)}`;
  const entryLabel = `${escapeMermaidLabel(entry.name)}<br/>${escapeMermaidLabel(`${entry.file}:${entry.line}`)}`;
  const lines = [
    "flowchart TB",
    `  subgraph page["${routeLabel}"]`,
    "    direction TB",
    `    subgraph entry["${entryLabel}"]`,
    "      direction TB",
  ];
  let nextId = 0;
  let remaining = 240;
  let truncated = entry.tree_truncated;

  const renderNode = (node: ReactMapJSXNode, indent: string, parentId?: string): void => {
    if (node.kind === "fragment") {
      for (const child of node.children) renderNode(child, indent, parentId);
      return;
    }
    if (remaining <= 0) {
      truncated = true;
      return;
    }
    remaining--;
    const id = `html${nextId++}`;
    const tag = `<${node.name}>${node.kind === "component" ? " [React component]" : ""}`;
    const attributes = Object.entries(node.attributes)
      .map(([name, value]) => `${name}=${JSON.stringify(value)}`)
      .join(" ");
    const label = escapeMermaidLabel(`${tag}${attributes ? ` ${attributes}` : ""}`);
    lines.push(`${indent}${id}["${label}"]`);
    if (parentId) lines.push(`${indent}${parentId} --> ${id}`);
    for (const child of node.children) renderNode(child, indent, id);
  };

  for (const node of entry.jsx_tree) renderNode(node, "      ");
  if (truncated) lines.push('      omitted["... JSX outline truncated"]');
  if (nextId === 0 && !truncated) lines.push('      empty["No JSX elements detected"]');
  lines.push("    end", "  end");
  return lines;
}

export function renderReactMapAntoraPage(
  title: string,
  report: ReactMapReport,
  gitSrc: GitSourceContext,
): string {
  const out = [
    `= ${title} — React UI Architecture Map`,
    ":toc:",
    "",
    "Generated from the TypeScript AST by `tsjig`. Solid arrows show route wrappers and JSX component composition; blue boxes are reused across routes. Click a box to open its source location.",
    "",
    "== Inventory",
    "",
    `[cols="1,1,1", options="header"]`,
    "|===",
    "| Files indexed | Components indexed | Routes detected",
    "",
    `| ${report.indexed_files} | ${report.indexed_components} | ${report.pages.length}`,
    "|===",
    "",
    "== Application Map",
    "",
  ];

  const componentIds = new Map<string, string>();
  const componentByKey = new Map<string, ReactMapComponent>();
  const componentId = (component: ReactMapComponent): string => {
    const key = componentKey(component);
    const existing = componentIds.get(key);
    if (existing) return existing;
    const id = `c${componentIds.size}`;
    componentIds.set(key, id);
    componentByKey.set(key, component);
    return id;
  };
  for (const page of report.pages) {
    for (const component of [...page.components, ...page.wrappers]) componentId(component);
  }

  const routeIds = report.pages.map((_, index) => `r${index}`);
  const edges: string[] = [];
  for (const [index, page] of report.pages.entries()) {
    const entry = page.entry_component;
    if (!entry) continue;
    let parentId = routeIds[index];
    for (const wrapper of page.wrappers) {
      const wrapperId = componentId(wrapper);
      edges.push(`  ${parentId} --> ${wrapperId}`);
      parentId = wrapperId;
    }
    edges.push(`  ${parentId} --> ${componentId(entry)}`);
  }
  for (const edge of report.component_edges) {
    const parentId = componentIds.get(componentKey(edge.parent));
    const childId = componentIds.get(componentKey(edge.child));
    if (parentId && childId) edges.push(`  ${parentId} --> ${childId}`);
  }

  const diagram = ["flowchart LR"];
  for (const [index, page] of report.pages.entries()) {
    const label = `${escapeMermaidLabel(page.route)}<br/>${escapeMermaidLabel(`${page.file}:${page.route_line}`)}`;
    diagram.push(`  ${routeIds[index]}["${label}"]`);
    const url = sourceURL(".", page.file, page.route_line, gitSrc);
    if (url) diagram.push(`  click ${routeIds[index]} "${url}" "Open route declaration"`);
  }
  for (const [key, id] of componentIds) {
    const component = componentByKey.get(key)!;
    const label = `${escapeMermaidLabel(component.name)}<br/>${escapeMermaidLabel(`${component.file}:${component.line}`)}`;
    diagram.push(`  ${id}["${label}"]`);
    const url = sourceURL(".", component.file, component.line, gitSrc);
    if (url) diagram.push(`  click ${id} "${url}" "Open component source"`);
  }
  diagram.push(...new Set(edges), "  classDef shared fill:#e6f4ff,stroke:#1677b8,stroke-width:2px");
  const sharedIds = report.shared_components
    .map((component) => componentIds.get(componentKey(component)))
    .filter((id): id is string => Boolean(id));
  if (sharedIds.length > 0) diagram.push(`  class ${sharedIds.join(",")} shared`);
  out.push("[mermaid, opts=inline]", "....", ...diagram, "....", "");

  out.push("== Routes and Component Files", "");
  for (const page of report.pages) {
    const entry = page.entry_component;
    out.push(
      `=== \`${page.route}\``,
      "",
      `* Route declaration: ${routeSource(page, gitSrc)}`,
      `* Entry component: ${entry ? `${componentCatalogRef(entry)} — ${componentSource(entry, gitSrc)}` : `\`${page.component}\``}`,
    );
    if (page.wrappers.length > 0) {
      out.push(`* Application wrappers: ${page.wrappers.map((component) => `${componentCatalogRef(component)} — ${componentSource(component, gitSrc)}`).join(", ")}`);
    }
    out.push("* Rendered components:");
    for (const component of page.components) {
      out.push(`** ${componentCatalogRef(component)} — ${componentSource(component, gitSrc)}`);
    }
    out.push(
      "",
      "[%collapsible]",
      ".Component composition",
      "====",
      "[mermaid, opts=inline]",
      "....",
      ...renderNestedPageDiagram(page, report),
      "....",
      "====",
      "",
      "[%collapsible]",
      ".Entry component JSX/HTML detail",
      "====",
      "This view shows up to 240 JSX elements from the entry component; nested React components are boundaries with individual box diagrams in the component index. Conditional and repeated branches are approximate.",
      "",
      "[mermaid, opts=inline]",
      "....",
      ...renderPageJSXDiagram(page, report),
      "....",
      "====",
    );
    out.push("");
  }

  out.push("== Components Shared Across Routes", "");
  if (report.shared_components.length === 0) {
    out.push("_No component is statically present in more than one detected route._", "");
  } else {
    out.push('[cols="2,1,3", options="header"]', "|===", "| Component and source | Routes | Used on", "");
    for (const component of report.shared_components) {
      out.push(
        `| ${componentCatalogRef(component)} — ${componentSource(component, gitSrc)} | ${component.page_count} | ${component.pages.map((page) => `\`${page}\``).join(", ")}`,
      );
    }
    out.push("|===", "");
  }
  if (report.notes.length > 0) {
    out.push("== Analysis Notes", "", ...report.notes.map((note) => `* ${note}`), "");
  }
  return out.join("\n");
}

function renderHTMLTree(nodes: HTMLTagMapNode[], indent = ""): string[] {
  const lines: string[] = [];
  for (const node of nodes) {
    const details = [
      node.attributes.join(" "),
      node.text ? `"${node.text}"` : "",
      node.line ? `L${node.line}` : "",
    ].filter(Boolean).join(" ");
    lines.push(`${indent}<${node.tag}>${details ? ` ${details}` : ""}`);
    lines.push(...renderHTMLTree(node.children, `${indent}  `));
    if (node.truncated) lines.push(`${indent}  ... outline truncated`);
  }
  return lines;
}

function renderHTMLTagMapAntoraPage(title: string, report: HTMLTagMapReport, gitSrc: GitSourceContext): string {
  const out = [
    `= ${title} — Vanilla HTML Tag & Template Map`,
    ":toc:",
    "",
    "Generated from HTML, linked CSS, and local asset references by `tsjig`. Each collapsible section includes a Mermaid tag-tree diagram. Use `ts_search_html_ui` to find examples by tag, ID, class, label, selector, or asset.",
    "",
    "== Inventory",
    "",
    `[cols="1,1", options="header"]`,
    "|===",
    "| HTML pages | Templates",
    "",
    `| ${report.indexed_pages} | ${report.indexed_templates}`,
    "|===",
    "",
  ];

  for (const surface of report.surfaces) {
    const label = surface.kind === "page" ? `Page: ${surface.file}` : `Template: ${surface.name} (${surface.file})`;
    out.push("[%collapsible]", `.${sanitizeCell(label)}`, "====");
    if (surface.title) out.push(`* Page title: \`${sanitizeCell(surface.title)}\``);
    if (surface.line) out.push(`* Source: ${formatSourceLink(".", surface.file, surface.line, gitSrc)}`);
    out.push(`* Tags: ${surface.tags.map((tag) => `\`<${sanitizeCell(tag)}>\``).join(", ") || "none"}`);
    if (surface.ids.length) out.push(`* IDs: ${surface.ids.map((id) => `\`${sanitizeCell(id)}\``).join(", ")}`);
    if (surface.classes.length) out.push(`* Classes: ${surface.classes.map((name) => `\`.${sanitizeCell(name)}\``).join(", ")}`);
    if (surface.scripts.length) out.push(`* Scripts: ${surface.scripts.map(sanitizeCell).join(", ")}`);
    if (surface.stylesheets.length) out.push(`* Stylesheets: ${surface.stylesheets.map(sanitizeCell).join(", ")}`);
    if (surface.css_selectors.length) out.push(`* CSS selectors: ${surface.css_selectors.map((selector) => `\`${sanitizeCell(selector)}\``).join(", ")}`);
    if (surface.custom_elements.length) {
      out.push(`* Custom element definitions: ${surface.custom_elements.map((item) =>
        `\`<${sanitizeCell(item.tag)}>\` → \`${sanitizeCell(item.class_name)}\` — ${formatSourceLink(".", item.file, item.line, gitSrc)}`).join(", ")}`);
    }
    out.push("", "[source,mermaid]", "----", ...renderHTMLTagMapMermaid(surface), "----");
    out.push("", "[source]", "----", ...renderHTMLTree(surface.outline), "----");
    if (surface.truncated) out.push("", "NOTE: This outline is truncated to keep the map compact.");
    out.push("====", "");
  }
  return out.join("\n");
}

export function writeReactMapAntoraDocs(
  workspaceDir: string,
  opts: AntoraRenderOptions = {},
): string[] {
  const absRoot = path.resolve(workspaceDir);
  const outDir = opts.outDir?.trim() || "docs";
  const moduleName = opts.moduleName?.trim() || "ROOT";
  const report = analyzeReactMap(absRoot);
  if (report.pages.length === 0) {
    throw new Error("No React page roots detected; Antora UI map was not written");
  }

  const modRel = path.posix.join(outDir, "modules", moduleName);
  const pageRel = path.posix.join(modRel, "pages", "react-ui-map.adoc");
  const componentIndexRel = path.posix.join(modRel, "pages", "component-index.adoc");
  const navRel = path.posix.join(modRel, "nav.adoc");
  const antoraRel = path.posix.join(outDir, "antora.yml");
  const gitSrc = resolveGitSourceContext(absRoot);
  const title = path.basename(absRoot);
  const written: string[] = [];
  const writeRel = (relPath: string, content: string) => {
    const fullPath = path.join(absRoot, relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, "utf-8");
    written.push(relPath.replace(/\\/g, "/"));
  };

  writeRel(pageRel, renderReactMapAntoraPage(title, report, gitSrc) + "\n");
  writeRel(componentIndexRel, renderComponentIndexPage(title, report, gitSrc) + "\n");
  const navEntry = "* xref:react-ui-map.adoc[React UI Map]";
  const componentIndexEntry = "* xref:component-index.adoc[React Component Index]";
  if (fs.existsSync(path.join(absRoot, navRel))) {
    const nav = fs.readFileSync(path.join(absRoot, navRel), "utf-8");
    const newEntries = [
      !nav.includes("xref:react-ui-map.adoc[") ? navEntry : "",
      !nav.includes("xref:component-index.adoc[") ? componentIndexEntry : "",
    ].filter(Boolean);
    if (newEntries.length > 0) {
      const overview = "* xref:index.adoc[Overview]";
      const updated = nav.includes(overview)
        ? nav.replace(overview, `${overview}\n${newEntries.join("\n")}`)
        : `${nav.trimEnd()}\n${newEntries.join("\n")}\n`;
      writeRel(navRel, updated);
    }
  } else {
    writeRel(navRel, `* xref:index.adoc[Overview]\n${navEntry}\n${componentIndexEntry}\n`);
  }

  const navRef = `modules/${moduleName}/nav.adoc`;
  const antoraAbs = path.join(absRoot, antoraRel);
  if (!fs.existsSync(antoraAbs)) {
    const componentName = sanitizeSlug(title);
    writeRel(antoraRel, `name: ${componentName}\ntitle: ${title}\nversion: 'dev'\nstart_page: ${moduleName}:index.adoc\nnav:\n  - ${navRef}\n`);
  }
  return written;
}

export function renderLLMRepoMap(title: string, slices: DocSlice[], state: DocState, rules: StyleRuleSpec[]): string {
  const lines: string[] = [`# ${title} — LLM Repo Map (auto-generated by tsjig, 0 tokens)`, "", "## Modules (leaf -> root)"];
  for (const s of slices) {
    const rec = state.slices[s.slice_id];
    const sum = rec?.answer.summary ? ` — ${rec.answer.summary}` : "";
    const deps = s.internal_deps?.length ? ` [deps: ${s.internal_deps.join(", ")}]` : "";
    lines.push(`- \`${s.module_name}\` (\`${s.rel_dir}\`, hash \`${s.ast_hash}\`, ${s.status})${deps}${sum}`);
    if (s.exported_symbols.length > 0) {
      lines.push(`  - Exports: ${s.exported_symbols.map((sym) => `\`${sym.name}\` (${sym.kind})`).join(", ")}`);
    }
  }
  if (rules.length > 0) {
    lines.push("", "## Active Executable Rules (.tsjig/rules.json)");
    for (const r of rules) {
      lines.push(`- \`${r.name}\`: ${r.message}`);
    }
  }
  return lines.join("\n") + "\n";
}

function renderFactsPartial(slice: DocSlice, gitSrc: GitSourceContext): string {
  const out: string[] = [
    "// Auto-generated by tsjig (0 LLM tokens). Do not edit manually.",
    `// slice_id=${slice.slice_id} ast_hash=${slice.ast_hash}`,
    "",
    "== Deterministic TypeScript AST Facts",
    "",
    `* *Module*: \`${slice.module_name}\` (\`${slice.rel_dir}\`)`,
    `* *Source files*: ${slice.files.map((f) => `\`${f}\``).join(", ")}`,
  ];
  if (slice.test_files?.length) {
    out.push(`* *Test files*: ${slice.test_files.map((f) => `\`${f}\``).join(", ")}`);
  }
  if (slice.internal_deps?.length) {
    out.push(`* *Internal dependencies*: ${slice.internal_deps.map((d) => `xref:${sanitizeSlug(d)}.adoc[\`${d}\`]`).join(", ")}`);
  }
  out.push(`* *AST fingerprint*: \`${slice.ast_hash}\``, "");

  if (slice.exported_symbols.length > 0) {
    out.push("=== Exported API", "", '[cols="2,1,5,2", options="header"]', "|===", "| Symbol | Kind | Signature | Location", "");
    for (const sym of slice.exported_symbols) {
      out.push(
        `| \`${sanitizeCell(sym.name)}\` | \`${sym.kind}\` | \`${sanitizeCell(sym.signature)}\` | ${formatSourceLink(slice.rel_dir, sym.file, sym.line, gitSrc)}`,
      );
    }
    out.push("|===", "");
  }

  if (slice.traits?.length) {
    out.push("=== Detected AST Traits", "");
    for (const t of slice.traits) {
      out.push(`* *[${t.category}]* ${escapeAdocAttrRefs(t.summary)}`);
    }
    out.push("");
  }
  return out.join("\n");
}

function renderModulePage(slice: DocSlice, slug: string, rec?: DocSliceRecord): string {
  const out: string[] = [
    `= Module \`${slice.rel_dir}\``,
    `:tsjig-slice: ${slice.slice_id}`,
    `:tsjig-ast-hash: ${slice.ast_hash}`,
    `:tsjig-status: ${slice.status}`,
    ":toc:",
    "",
  ];

  if (!rec) {
    out.push(
      "[NOTE]",
      "====",
      "This module has not been interviewed yet. Run `ts_doc_next_slice` (MCP) or `tsjig --doc-next` (CLI) to generate verified narrative documentation.",
      "====",
      "",
    );
  } else {
    if (slice.status === "stale") {
      out.push(
        "[WARNING]",
        "====",
        `AST changed since last interview (recorded \`${rec.ast_hash}\`, live \`${slice.ast_hash}\`). Re-run \`ts_doc_next_slice\` to refresh.`,
        "====",
        "",
      );
    }
    out.push("== Overview", "", escapeAdocAttrRefs(rec.answer.summary), "");
    const rendered = new Set<string>(["purpose"]);
    for (const q of slice.questions) {
      if (q.id === "purpose") continue;
      const ans = rec.answer.answers?.[q.id];
      if (ans?.trim()) {
        rendered.add(q.id);
        out.push(`== ${q.topic}`, "", escapeAdocAttrRefs(ans.trim()), "");
      }
    }
    for (const k of Object.keys(rec.answer.answers ?? {}).sort()) {
      const ans = rec.answer.answers?.[k];
      if (!rendered.has(k) && ans?.trim()) {
        out.push(`== ${k}`, "", escapeAdocAttrRefs(ans.trim()), "");
      }
    }
    if (rec.answer.usage_example?.trim()) {
      out.push("== Usage Example", "", "[source,tsx]", "----", rec.answer.usage_example.trim(), "----", "");
    }
  }
  out.push(`include::partial$${slug}-facts.adoc[]`, "");
  return out.join("\n");
}

function renderGlossaryPage(title: string, slices: DocSlice[], state: DocState, gitSrc: GitSourceContext): string {
  interface Entry {
    term: string;
    kind: string;
    modRef: string;
    link: string;
    def: string;
  }
  const entries: Entry[] = [];
  const seen = new Set<string>();

  for (const s of slices) {
    const rec = state.slices[s.slice_id];
    const slug = sliceSlug(s);
    for (const [term, def] of Object.entries(rec?.answer.glossary ?? {})) {
      if (!term.trim() || !def.trim()) continue;
      seen.add(term.toLowerCase());
      entries.push({
        term: term.trim(),
        kind: "domain-term",
        modRef: `xref:${slug}.adoc[\`${s.rel_dir}\`]`,
        link: "",
        def: escapeAdocAttrRefs(def.trim()),
      });
    }
  }

  for (const s of slices) {
    const slug = sliceSlug(s);
    const modRef = `xref:${slug}.adoc[\`${s.rel_dir}\`]`;
    for (const sym of s.exported_symbols) {
      if (!["component", "hook", "interface", "type", "zod_schema", "class", "page", "stylesheet"].includes(sym.kind)) continue;
      if (seen.has(sym.name.toLowerCase())) continue;
      seen.add(sym.name.toLowerCase());
      entries.push({
        term: sym.name,
        kind: sym.kind,
        modRef,
        link: formatSourceLink(s.rel_dir, sym.file, sym.line, gitSrc),
        def: sym.doc_comment ? escapeAdocAttrRefs(sym.doc_comment) : `\`${sanitizeCell(sym.signature)}\``,
      });
    }
  }

  entries.sort((a, b) => a.term.toLowerCase().localeCompare(b.term.toLowerCase()));
  const out: string[] = [
    `= ${title} — Domain & UI Glossary`,
    ":tsjig-generated: true",
    ":toc:",
    "",
    "Ubiquitous web application dictionary auto-built from JavaScript/TypeScript symbols, HTML pages, CSS stylesheets (0 tokens), and verified interview terms.",
    "",
    "[glossary]",
    "== Glossary",
    "",
  ];
  for (const e of entries) {
    out.push(`[[term-${sanitizeSlug(e.term)}]]`);
    out.push(`${e.term}::`);
    out.push(`_[${e.kind}]_ in ${e.modRef}${e.link ? ` (${e.link})` : ""} — ${e.def}`, "");
  }
  return out.join("\n");
}

function renderRulesPage(title: string, rules: StyleRuleSpec[]): string {
  const out: string[] = [
    `= ${title} — Architecture Rules (Executable ADRs)`,
    ":tsjig-generated: true",
    ":toc:",
    "",
    "Every architectural rule under `.tsjig/rules.json` is an **executable ADR** enforced at **0 LLM tokens**.",
    "",
    '[cols="2,1,4,4", options="header"]',
    "|===",
    "| Rule | Severity | Description | Prescriptive Diagnostic",
    "",
  ];
  for (const r of rules) {
    out.push(
      `| \`${sanitizeCell(r.name)}\` | \`${r.severity || "error"}\` | ${sanitizeCell(r.description || "")} | ${sanitizeCell(r.message)}`,
    );
  }
  out.push("|===", "");
  return out.join("\n");
}

function renderEvidencePage(absRoot: string, title: string, slices: DocSlice[], state: DocState): string {
  const out: string[] = [
    `= ${title} — Verification & Evidence`,
    ":tsjig-generated: true",
    ":toc:",
    "",
    "== Living Documentation Integrity (0 LLM Tokens)",
    "",
    '[cols="2,1,1,2,2", options="header"]',
    "|===",
    "| Slice | Status | Live AST Hash | Dead-Symbol Check | Last Verified (UTC)",
    "",
  ];
  for (const s of slices) {
    const slug = sliceSlug(s);
    const rec = state.slices[s.slice_id];
    let check = "Pending interview";
    let updated = "—";
    if (rec) {
      const unk = validateDocAnswer(s, rec.answer);
      check = unk.length === 0 ? "PASS (0 unknown symbols)" : `FAIL (${sanitizeCell(unk.join(", "))})`;
      updated = rec.answer.updated_at?.slice(0, 19).replace("T", " ") || "—";
    }
    out.push(`| xref:${slug}.adoc[\`${s.slice_id}\`] | ${s.status} | \`${s.ast_hash}\` | ${check} | \`${updated}\``);
  }
  out.push("|===", "");

  out.push("== Documentation Telemetry (Tokens & Time)", "", '[cols="2,2,2,1,1,1", options="header"]', "|===");
  out.push("| Phase / Slice | Mode | Model | Prompt Tok | Output Tok | Time", "");
  out.push("| TypeScript AST + Antora Render | `deterministic` | `tsc Compiler API` | 0 | 0 | `<50ms`");
  let totP = 0;
  let totO = 0;
  let totMs = 0;
  for (const s of slices) {
    const rec = state.slices[s.slice_id];
    if (!rec) continue;
    const t = rec.answer.telemetry;
    const p = t?.prompt_tokens ?? 0;
    const o = t?.output_tokens ?? 0;
    const ms = t?.duration_ms ?? 0;
    totP += p;
    totO += o;
    totMs += ms;
    out.push(
      `| \`${s.slice_id}\` | \`${t?.mode || "mcp-interview"}\` | \`${t?.model || "host-llm"}\` | ${p} | ${o} | ${ms > 0 ? `${(ms / 1000).toFixed(2)}s` : "—"}`,
    );
  }
  out.push(`| *Total* | — | — | *${totP}* | *${totO}* | *${totMs > 0 ? `${(totMs / 1000).toFixed(2)}s` : "—"}*`, "|===", "");

  out.push("== Workspace Harness Signals", "");
  out.push(`* *tsconfig.json*: ${fs.existsSync(path.join(absRoot, "tsconfig.json")) ? "present" : "absent"}`);
  out.push(`* *Shrinking baseline*: ${fs.existsSync(path.join(absRoot, ".tsjig", "baseline.json")) ? "`.tsjig/baseline.json` present" : "none"}`);
  out.push(`* *Exported symbols indexed*: ${slices.reduce((a, s) => a + s.exported_symbols.length, 0)} across ${slices.length} module(s)`);
  out.push("");
  return out.join("\n");
}

export function renderAntoraDocs(workspaceDir: string, opts: AntoraRenderOptions = {}): string[] {
  const absRoot = path.resolve(workspaceDir);
  const outDir = opts.outDir?.trim() || "docs";
  const moduleName = opts.moduleName?.trim() || "ROOT";

  const slices = scanWorkspaceDocSlices(absRoot);
  const state = loadDocState(absRoot);
  const rules = loadWorkspaceRules(absRoot);
  const gitSrc = resolveGitSourceContext(absRoot);
  const existingDocs = findExistingDocumentation(absRoot);
  const reactMap = analyzeReactMap(absRoot);
  const htmlTagMap = analyzeHTMLTagMap(absRoot);
  const title = path.basename(absRoot);
  const compName = sanitizeSlug(title);

  const modRel = path.posix.join(outDir, "modules", moduleName);
  const pagesDir = path.join(absRoot, modRel, "pages");
  const partialsDir = path.join(absRoot, modRel, "partials");
  fs.mkdirSync(pagesDir, { recursive: true });
  fs.mkdirSync(partialsDir, { recursive: true });

  const written: string[] = [];
  const writeRel = (relPath: string, content: string) => {
    const full = path.join(absRoot, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf-8");
    written.push(relPath.replace(/\\/g, "/"));
  };

  // Preserve existing Antora component navigation; only bootstrap antora.yml when absent.
  const antoraRel = path.posix.join(outDir, "antora.yml");
  const antoraAbs = path.join(absRoot, antoraRel);
  const navRef = `modules/${moduleName}/nav.adoc`;
  if (!fs.existsSync(antoraAbs)) {
    writeRel(
      antoraRel,
      `name: ${compName}\ntitle: ${title}\nversion: 'dev'\nstart_page: ${moduleName}:index.adoc\nnav:\n  - ${navRef}\n`,
    );
  }

  // 2. Per-module partials + pages
  const navEntries: string[] = [];
  const indexRows: string[] = [];
  let fresh = 0;
  let stale = 0;
  let missing = 0;

  for (const s of slices) {
    const slug = sliceSlug(s);
    const rec = state.slices[s.slice_id];
    if (s.status === "fresh") fresh++;
    else if (s.status === "stale") stale++;
    else missing++;

    writeRel(path.posix.join(modRel, "partials", `${slug}-facts.adoc`), renderFactsPartial(s, gitSrc));
    writeRel(path.posix.join(modRel, "pages", `${slug}.adoc`), renderModulePage(s, slug, rec));
    navEntries.push(`* xref:${slug}.adoc[Module \`${s.rel_dir}\`]`);

    const sum = rec?.answer.summary ? sanitizeCell(rec.answer.summary) : "_Pending interview (`ts_doc_next_slice`)_";
    indexRows.push(`| xref:${slug}.adoc[\`${s.rel_dir}\`] | ${s.status} | \`${s.ast_hash}\` | ${sum}`);
  }

  // 3. Glossary, Rules, Evidence, Repo Map
  writeRel(path.posix.join(modRel, "pages", "glossary.adoc"), renderGlossaryPage(title, slices, state, gitSrc));
  if (rules.length > 0) {
    writeRel(path.posix.join(modRel, "pages", "rules.adoc"), renderRulesPage(title, rules));
  }
  writeRel(path.posix.join(modRel, "pages", "evidence.adoc"), renderEvidencePage(absRoot, title, slices, state));
  if (existingDocs.length > 0) {
    writeRel(
      path.posix.join(modRel, "pages", "existing-documentation.adoc"),
      renderExistingDocumentationPage(existingDocs, gitSrc),
    );
  }
  if (reactMap.pages.length > 0) {
    writeRel(
      path.posix.join(modRel, "pages", "react-ui-map.adoc"),
      renderReactMapAntoraPage(title, reactMap, gitSrc) + "\n",
    );
    writeRel(
      path.posix.join(modRel, "pages", "component-index.adoc"),
      renderComponentIndexPage(title, reactMap, gitSrc) + "\n",
    );
  }
  if (htmlTagMap.indexed_pages > 0) {
    writeRel(
      path.posix.join(modRel, "pages", "html-tag-map.adoc"),
      renderHTMLTagMapAntoraPage(title, htmlTagMap, gitSrc) + "\n",
    );
  }
  writeRel(".tsjig/repo-map.md", renderLLMRepoMap(title, slices, state, rules));

  // 4. nav.adoc
  const navLines = ["* xref:index.adoc[Overview]", ...navEntries, "* xref:glossary.adoc[Domain & UI Glossary]"];
  if (reactMap.pages.length > 0) {
    navLines.push("* xref:react-ui-map.adoc[React UI Map]", "* xref:component-index.adoc[React Component Index]");
  }
  if (htmlTagMap.indexed_pages > 0) navLines.push("* xref:html-tag-map.adoc[Vanilla HTML Tag & Template Map]");
  if (rules.length > 0) navLines.push("* xref:rules.adoc[Architecture Rules (ADRs)]");
  if (existingDocs.length > 0) navLines.push("* xref:existing-documentation.adoc[Existing Guides & Tutorial Media]");
  navLines.push("* xref:evidence.adoc[Verification & Evidence]");
  writeRel(path.posix.join(modRel, "nav.adoc"), navLines.join("\n") + "\n");

  // 5. index.adoc
  const idx: string[] = [
    `= ${title} — Web Application Living Documentation`,
    ":tsjig-generated: true",
    ":toc:",
    "",
    "== About This Documentation",
    "",
    `Maintained incrementally by **\`tsjig\`** (JavaScript/TypeScript analysis, HTML/CSS structure, Reverse MCP Interview + Antora).`,
    "",
    "== Documentation Health",
    "",
    '[cols="1,1,1,1", options="header"]',
    "|===",
    "| Total Modules | Fresh | Stale | Pending",
    "",
    `| ${slices.length} | ${fresh} | ${stale} | ${missing}`,
    "|===",
    "",
    "== Module Inventory",
    "",
    '[cols="2,1,1,5", options="header"]',
    "|===",
    "| Module | Status | AST Hash | Summary",
    "",
    ...indexRows,
    "|===",
  ];

  if (slices.length > 1) {
    idx.push("", "== Module Dependency DAG (Leaf → Root)", "");
    for (const s of slices) {
      const slug = sliceSlug(s);
      if (!s.internal_deps?.length) {
        idx.push(`. xref:${slug}.adoc[\`${s.rel_dir}\`] — _leaf module (0 internal deps)_`);
      } else {
        const links = s.internal_deps.map((d) => `xref:${sanitizeSlug(d)}.adoc[\`${d}\`]`).join(", ");
        idx.push(`. xref:${slug}.adoc[\`${s.rel_dir}\`] → depends on ${links}`);
      }
    }
  }
  if (reactMap.pages.length > 0) {
    idx.push(
      "",
      "== React UI Architecture",
      "",
      "xref:react-ui-map.adoc[Open the route and component map] and xref:component-index.adoc[Browse component structure and selectors].",
    );
  }
  if (htmlTagMap.indexed_pages > 0) {
    idx.push(
      "",
      "== Vanilla HTML UI Discovery",
      "",
      `xref:html-tag-map.adoc[Open the tag and template map] (${htmlTagMap.indexed_pages} page(s), ${htmlTagMap.indexed_templates} template(s)).`,
    );
  }
  writeRel(path.posix.join(modRel, "pages", "index.adoc"), idx.join("\n") + "\n");

  return written;
}
