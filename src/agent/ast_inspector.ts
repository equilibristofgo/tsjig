import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import postcss from "postcss";
import { parse as parseHTML } from "parse5";
import ts from "typescript";

export interface DocSymbol {
  name: string;
  kind: "component" | "hook" | "function" | "class" | "interface" | "type" | "enum" | "zod_schema" | "const" | "page" | "stylesheet";
  signature: string;
  file: string;
  line: number;
  doc_comment?: string;
}

export interface DocTrait {
  id: string;
  category:
    | "react"
    | "hooks"
    | "zod"
    | "routes"
    | "api_fetch"
    | "mqtt"
    | "typing"
    | "security"
    | "docs"
    | "testing"
    | "architecture"
    | "markup"
    | "styles"
    | "vanilla_js";
  summary: string;
  evidence?: string;
}

export interface DocQuestion {
  id: string;
  topic: string;
  prompt: string;
  trigger_trait?: string;
}

export interface DocSlice {
  slice_id: string;
  module_name: string;
  rel_dir: string;
  ast_hash: string;
  status: "missing" | "stale" | "fresh";
  files: string[];
  test_files?: string[];
  internal_deps?: string[];
  exported_symbols: DocSymbol[];
  traits?: DocTrait[];
  questions: DocQuestion[];
  code_skeleton?: string;
  remaining: number;
  total_slices: number;
  /** Internal sets (stripped before JSON serialization) */
  _knownSymbols?: Set<string>;
  _rawImports?: string[];
}

export interface ImpactPlan {
  workspace_dir: string;
  goal: string;
  candidate_symbols: Array<{ name: string; kind: string; file: string; line: number; slice_id: string }>;
  referencing_files: string[];
  package_dag_order: string[];
  suggested_workflow: string;
}

const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  ".git",
  ".tsjig",
  ".clef",
  "docs",
  "coverage",
  "playwright-report",
  "test-results",
  ".features-gen",
  "sandboxes",
]);

export function isTestFileName(name: string): boolean {
  return /(?:^test[-_]|(?:^|\.)(?:test|spec)\.)/.test(name) && /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(name) ||
    name.endsWith(".d.ts");
}

export function isSourceFileName(name: string): boolean {
  return /\.(ts|tsx|js|jsx|mjs|cjs|html|css)$/i.test(name) &&
    !name.endsWith(".d.ts") &&
    !/\.min\.(?:js|jsx|css)$/i.test(name);
}

export function walkWorkspaceSourceFiles(workspaceDir: string, includeSandboxes = false): Map<string, string[]> {
  const absRoot = path.resolve(workspaceDir);
  const dirs = new Map<string, string[]>();

  function visit(dir: string) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name.startsWith(".") || (!includeSandboxes && SKIP_DIRS.has(ent.name)) || (includeSandboxes && SKIP_DIRS.has(ent.name) && ent.name !== "sandboxes")) {
          continue;
        }
        visit(full);
      } else if (ent.isFile() && isSourceFileName(ent.name)) {
        const list = dirs.get(dir) ?? [];
        list.push(full);
        dirs.set(dir, list);
      }
    }
  }

  visit(absRoot);
  for (const [, files] of dirs) {
    files.sort();
  }
  return dirs;
}

export function walkWorkspaceTSFiles(workspaceDir: string, includeSandboxes = false): Map<string, string[]> {
  const dirs = walkWorkspaceSourceFiles(workspaceDir, includeSandboxes);
  for (const [dir, files] of dirs) {
    const typescriptFiles = files.filter((file) => /\.(?:ts|tsx)$/i.test(file) && !file.endsWith(".d.ts"));
    if (typescriptFiles.length > 0) dirs.set(dir, typescriptFiles);
    else dirs.delete(dir);
  }
  return dirs;
}

function getJSDocComment(node: ts.Node, sf: ts.SourceFile): string {
  const ranges = ts.getLeadingCommentRanges(sf.text, node.getFullStart());
  if (!ranges || ranges.length === 0) return "";
  const last = ranges[ranges.length - 1];
  const raw = sf.text.slice(last.pos, last.end);
  if (!raw.startsWith("/**") && !raw.startsWith("//")) return "";
  return raw
    .replace(/^\/\*\*/, "")
    .replace(/\*\/$/, "")
    .split("\n")
    .map((l) => l.replace(/^\s*\*?\s?/, "").replace(/^\/\/\s?/, "").trim())
    .filter(Boolean)
    .join(" ")
    .trim();
}

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const mods = ts.getModifiers(node);
  return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function nodeContainsJSX(node: ts.Node): boolean {
  let found = false;
  function walk(n: ts.Node) {
    if (found) return;
    if (
      ts.isJsxElement(n) ||
      ts.isJsxSelfClosingElement(n) ||
      ts.isJsxFragment(n)
    ) {
      found = true;
      return;
    }
    ts.forEachChild(n, walk);
  }
  walk(node);
  return found;
}

function cleanSig(text: string, maxLen = 140): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > maxLen ? oneLine.slice(0, maxLen - 3) + "..." : oneLine;
}

interface ParsedHTMLNode {
  nodeName?: string;
  tagName?: string;
  value?: string;
  attrs?: Array<{ name: string; value: string }>;
  childNodes?: ParsedHTMLNode[];
}

function isLocalSourceReference(value: string): boolean {
  const ref = value.trim();
  return Boolean(ref) &&
    !ref.startsWith("#") &&
    !ref.startsWith("//") &&
    !/^(?:[a-z][a-z0-9+.-]*:)/i.test(ref);
}

function inspectHTML(content: string): {
  tags: string[];
  ids: string[];
  classes: string[];
  sources: string[];
  title: string;
  inlineScripts: string[];
  inlineStyles: string[];
} {
  const document = parseHTML(content) as ParsedHTMLNode;
  const tags = new Set<string>();
  const ids = new Set<string>();
  const classes = new Set<string>();
  const sources = new Set<string>();
  const inlineScripts: string[] = [];
  const inlineStyles: string[] = [];
  let title = "";
  let inTitle = false;
  let captureInline: "script" | "style" | undefined;

  const visit = (node: ParsedHTMLNode): void => {
    let previousCapture = captureInline;
    if (node.tagName) {
      tags.add(node.tagName);
      if (node.tagName === "title") inTitle = true;
      const attrs = new Map((node.attrs ?? []).map((attr) => [attr.name, attr.value]));
      const id = attrs.get("id");
      if (id) ids.add(id);
      for (const className of (attrs.get("class") ?? "").split(/\s+/).filter(Boolean)) classes.add(className);
      const type = (attrs.get("type") ?? "").trim().toLowerCase();

      const rel = (attrs.get("rel") ?? "").toLowerCase().split(/\s+/);
      const ref = node.tagName === "script"
        ? attrs.get("src")
        : node.tagName === "link" && rel.includes("stylesheet")
          ? attrs.get("href")
          : undefined;
      if (
        node.tagName === "script" &&
        !attrs.has("src") &&
        (!type || ["module", "text/javascript", "application/javascript", "text/ecmascript", "application/ecmascript"].includes(type))
      ) {
        captureInline = "script";
      }
      if (node.tagName === "style" && (!type || type === "text/css")) captureInline = "style";
      if (ref && isLocalSourceReference(ref) && /\.(?:js|jsx|mjs|cjs|css)(?:[?#].*)?$/i.test(ref)) {
        sources.add(ref.split(/[?#]/, 1)[0]);
      }
    } else if (node.nodeName === "#text" && node.value) {
      if (inTitle) title += node.value;
      if (captureInline === "script" && node.value.trim()) inlineScripts.push(node.value.trim());
      if (captureInline === "style" && node.value.trim()) inlineStyles.push(node.value.trim());
    }

    for (const child of node.childNodes ?? []) visit(child);
    if (node.tagName === "title") inTitle = false;
    captureInline = previousCapture;
  };
  visit(document);
  return {
    tags: [...tags].sort(),
    ids: [...ids].sort(),
    classes: [...classes].sort(),
    sources: [...sources].sort(),
    title: title.replace(/\s+/g, " ").trim(),
    inlineScripts,
    inlineStyles,
  };
}

function inspectCSS(content: string, filename: string): {
  selectors: string[];
  properties: string[];
  media: string[];
  imports: string[];
} {
  const root = postcss.parse(content, { from: filename });
  const selectors = new Set<string>();
  const properties = new Set<string>();
  const media = new Set<string>();
  const imports = new Set<string>();

  root.walkRules((rule) => {
    for (const selector of rule.selectors ?? []) {
      selectors.add(selector.trim());
    }
  });
  root.walkDecls((decl) => {
    properties.add(decl.prop);
  });
  root.walkAtRules("media", (rule) => {
    media.add(rule.params.trim());
  });
  root.walkAtRules("import", (rule) => {
    const ref = rule.params.match(/^(?:url\(\s*)?["']?([^"')\s]+)["']?\s*\)?/i)?.[1];
    if (ref && isLocalSourceReference(ref) && /\.css(?:[?#].*)?$/i.test(ref)) {
      imports.add(ref.split(/[?#]/, 1)[0]);
    }
  });
  return {
    selectors: [...selectors].sort(),
    properties: [...properties].sort(),
    media: [...media].sort(),
    imports: [...imports].sort(),
  };
}

export function inspectDirectorySlice(absRoot: string, dir: string, files: string[]): DocSlice {
  const relDirRaw = path.relative(absRoot, dir).replace(/\\/g, "/") || ".";
  const relDir = relDirRaw === "" ? "." : relDirRaw;
  const moduleName = relDir === "." ? path.basename(absRoot) : path.basename(relDir);
  const sliceID = relDir === "." ? `mod:${moduleName}` : `mod:${relDir}`;

  const hash = crypto.createHash("sha256");
  const knownSymbols = new Set<string>([moduleName]);
  const rawImports: string[] = [];
  const srcFiles: string[] = [];
  const testFiles: string[] = [];
  const exportedSymbols: DocSymbol[] = [];
  const skeletonLines: string[] = [];

  const reactComponents: string[] = [];
  const customHooks: string[] = [];
  const zodSchemas: string[] = [];
  const routes: string[] = [];
  const fetchCalls: string[] = [];
  const mqttTopics: string[] = [];
  const anyLocations: string[] = [];
  const xssLocations: string[] = [];
  const htmlPages: string[] = [];
  const htmlTags = new Set<string>();
  const htmlIds = new Set<string>();
  const htmlClasses = new Set<string>();
  const styleFiles: string[] = [];
  const cssSelectors = new Set<string>();
  const cssProperties = new Set<string>();
  const cssMedia = new Set<string>();
  let inlineScriptPages = 0;
  let inlineStylePages = 0;
  const testedIdents = new Set<string>();

  for (const fullPath of files) {
    const base = path.basename(fullPath);
    const content = fs.readFileSync(fullPath, "utf-8");
    hash.update(base);
    hash.update("\0");
    hash.update(content);
    hash.update("\0");

    if (/\.html?$/i.test(base)) {
      srcFiles.push(base);
      const markup = inspectHTML(content);
      const pageName = markup.title || path.basename(base, path.extname(base));
      if (markup.inlineScripts.length > 0) inlineScriptPages++;
      if (markup.inlineStyles.length > 0) inlineStylePages++;
      htmlPages.push(
        `${base}${markup.title ? ` (“${markup.title}”)` : ""}${markup.inlineScripts.length ? `, ${markup.inlineScripts.length} inline script block(s)` : ""}${markup.inlineStyles.length ? `, ${markup.inlineStyles.length} inline style block(s)` : ""}`,
      );
      rawImports.push(...markup.sources);
      for (const tag of markup.tags) htmlTags.add(tag);
      for (const id of markup.ids) htmlIds.add(id);
      for (const className of markup.classes) htmlClasses.add(className);
      for (const style of markup.inlineStyles) {
        const styles = inspectCSS(style, `${fullPath}#inline-style`);
        for (const selector of styles.selectors) cssSelectors.add(selector);
        for (const property of styles.properties) cssProperties.add(property);
        for (const media of styles.media) cssMedia.add(media);
        rawImports.push(...styles.imports);
      }
      exportedSymbols.push({
        name: pageName,
        kind: "page",
        signature: `HTML page ${base}; tags: ${markup.tags.slice(0, 12).join(", ") || "none"}`,
        file: base,
        line: 1,
      });
      knownSymbols.add(pageName);
      skeletonLines.push(
        `HTML ${base}: tags [${markup.tags.slice(0, 20).join(", ")}]; ids [${markup.ids.slice(0, 30).join(", ")}]; classes [${markup.classes.slice(0, 30).join(", ")}]; scripts/styles [${markup.sources.join(", ")}]`,
      );
      for (const script of markup.inlineScripts.slice(0, 3)) {
        skeletonLines.push(`Inline JavaScript in ${base}:\n${script.slice(0, 1200)}`);
      }
      for (const style of markup.inlineStyles.slice(0, 3)) {
        skeletonLines.push(`Inline CSS in ${base}:\n${style.slice(0, 800)}`);
      }
      continue;
    }

    if (/\.css$/i.test(base)) {
      srcFiles.push(base);
      const styles = inspectCSS(content, fullPath);
      styleFiles.push(base);
      rawImports.push(...styles.imports);
      for (const selector of styles.selectors) cssSelectors.add(selector);
      for (const property of styles.properties) cssProperties.add(property);
      for (const media of styles.media) cssMedia.add(media);
      const styleName = path.basename(base, path.extname(base));
      exportedSymbols.push({
        name: styleName,
        kind: "stylesheet",
        signature: `CSS stylesheet ${base}; ${styles.selectors.length} selectors, ${styles.properties.length} properties`,
        file: base,
        line: 1,
      });
      knownSymbols.add(styleName);
      skeletonLines.push(
        `CSS ${base}: selectors [${styles.selectors.slice(0, 40).join(", ")}]; properties [${styles.properties.slice(0, 30).join(", ")}]; media [${styles.media.slice(0, 12).join(", ")}]`,
      );
      continue;
    }

    const isJavaScript = /\.(?:js|jsx|mjs|cjs)$/i.test(base);
    const scriptKind = base.endsWith(".tsx")
      ? ts.ScriptKind.TSX
      : base.endsWith(".jsx")
        ? ts.ScriptKind.JSX
        : isJavaScript
          ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(fullPath, content, ts.ScriptTarget.Latest, true, scriptKind);
    knownSymbols.add(base);

    if (isTestFileName(base)) {
      testFiles.push(base);
      const visitTest = (n: ts.Node) => {
        if (ts.isIdentifier(n)) {
          testedIdents.add(n.text);
          knownSymbols.add(n.text);
        }
        ts.forEachChild(n, visitTest);
      };
      visitTest(sf);
      continue;
    }

    srcFiles.push(base);

    // Top-level statements: imports + exported declarations
    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        rawImports.push(stmt.moduleSpecifier.text);
        if (stmt.importClause?.name) knownSymbols.add(stmt.importClause.name.text);
        if (stmt.importClause?.namedBindings && ts.isNamedImports(stmt.importClause.namedBindings)) {
          for (const el of stmt.importClause.namedBindings.elements) {
            knownSymbols.add(el.name.text);
          }
        }
      }

      const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
      const doc = getJSDocComment(stmt, sf);

      if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        const name = stmt.name.text;
        knownSymbols.add(name);
        if (hasExportModifier(stmt) || isJavaScript) {
          const isComp = /^[A-Z]/.test(name) && nodeContainsJSX(stmt);
          const isHook = /^use[A-Z]/.test(name);
          const kind: DocSymbol["kind"] = isComp ? "component" : isHook ? "hook" : "function";
          const params = stmt.parameters.map((p) => p.getText(sf)).join(", ");
          const ret = stmt.type ? `: ${stmt.type.getText(sf)}` : "";
          const sig = cleanSig(`export function ${name}(${params})${ret}`);
          exportedSymbols.push({ name, kind, signature: sig, file: base, line, doc_comment: doc || undefined });
          skeletonLines.push(sig);
          if (isComp) reactComponents.push(name);
          if (isHook) customHooks.push(name);
        }
      } else if (ts.isInterfaceDeclaration(stmt)) {
        const name = stmt.name.text;
        knownSymbols.add(name);
        for (const m of stmt.members) {
          if (m.name && ts.isIdentifier(m.name)) {
            knownSymbols.add(m.name.text);
            knownSymbols.add(`${name}.${m.name.text}`);
          }
        }
        if (hasExportModifier(stmt)) {
          const sig = cleanSig(`export interface ${name} { ${stmt.members.length} members }`);
          exportedSymbols.push({ name, kind: "interface", signature: sig, file: base, line, doc_comment: doc || undefined });
          skeletonLines.push(cleanSig(stmt.getText(sf), 220));
        }
      } else if (ts.isTypeAliasDeclaration(stmt)) {
        const name = stmt.name.text;
        knownSymbols.add(name);
        if (hasExportModifier(stmt)) {
          const sig = cleanSig(`export type ${name} = ${stmt.type.getText(sf)}`);
          exportedSymbols.push({ name, kind: "type", signature: sig, file: base, line, doc_comment: doc || undefined });
          skeletonLines.push(sig);
        }
      } else if (ts.isClassDeclaration(stmt) && stmt.name) {
        const name = stmt.name.text;
        knownSymbols.add(name);
        for (const m of stmt.members) {
          if (m.name && ts.isIdentifier(m.name)) {
            knownSymbols.add(m.name.text);
            knownSymbols.add(`${name}.${m.name.text}`);
          }
        }
        if (hasExportModifier(stmt) || isJavaScript) {
          const sig = cleanSig(`export class ${name}`);
          exportedSymbols.push({ name, kind: "class", signature: sig, file: base, line, doc_comment: doc || undefined });
          skeletonLines.push(sig);
        }
      } else if (ts.isEnumDeclaration(stmt)) {
        const name = stmt.name.text;
        knownSymbols.add(name);
        if (hasExportModifier(stmt)) {
          const sig = cleanSig(`export enum ${name} { ${stmt.members.map((m) => m.name.getText(sf)).join(", ")} }`);
          exportedSymbols.push({ name, kind: "enum", signature: sig, file: base, line, doc_comment: doc || undefined });
          skeletonLines.push(sig);
        }
      } else if (ts.isVariableStatement(stmt)) {
        const exported = hasExportModifier(stmt) || isJavaScript;
        for (const decl of stmt.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name)) continue;
          const name = decl.name.text;
          knownSymbols.add(name);
          if (!exported) continue;
          const init = decl.initializer;
          const initTxt = init ? init.getText(sf) : "";
          const isZod = /\bz\.(object|enum|union|string|number|array|discriminatedUnion|record)\s*\(/.test(initTxt);
          const isFn = Boolean(init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)));
          const isComp = isFn && /^[A-Z]/.test(name) && init && nodeContainsJSX(init);
          const isHook = isFn && /^use[A-Z]/.test(name);
          const kind: DocSymbol["kind"] = isZod
            ? "zod_schema"
            : isComp
              ? "component"
              : isHook
                ? "hook"
                : isFn
                  ? "function"
                  : "const";
          const sig = isFn
            ? cleanSig(`export const ${name} = ${initTxt.split("=>")[0]}=> ...`)
            : cleanSig(`export const ${name}${decl.type ? ": " + decl.type.getText(sf) : ""} = ${initTxt}`);
          exportedSymbols.push({ name, kind, signature: sig, file: base, line, doc_comment: doc || undefined });
          skeletonLines.push(sig);
          if (isComp) reactComponents.push(name);
          if (isHook) customHooks.push(name);
          if (isZod) zodSchemas.push(name);
        }
      }
    }

    // Deep AST walk for traits (routes, fetch, MQTT, any, XSS)
    const walkDeep = (n: ts.Node) => {
      if (n.kind === ts.SyntaxKind.AnyKeyword) {
        const ln = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
        anyLocations.push(`${base}:${ln}`);
      }
      if (ts.isJsxAttribute(n) && n.name.getText(sf) === "dangerouslySetInnerHTML") {
        const ln = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
        xssLocations.push(`${base}:${ln}`);
      }
      if (ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) {
        const tag = n.tagName.getText(sf);
        if (tag === "Route") {
          for (const prop of n.attributes.properties) {
            if (ts.isJsxAttribute(prop) && prop.name.getText(sf) === "path" && prop.initializer) {
              const rawVal = prop.initializer.getText(sf).replace(/^["'{`]|["'}`]$/g, "");
              if (rawVal) routes.push(rawVal);
            }
          }
        }
      }
      if (ts.isCallExpression(n)) {
        const exprTxt = n.expression.getText(sf);
        if (
          (exprTxt === "require" || exprTxt === "import") &&
          n.arguments[0] &&
          ts.isStringLiteralLike(n.arguments[0])
        ) {
          rawImports.push(n.arguments[0].text);
        }
        if (exprTxt === "fetch" || exprTxt.endsWith(".fetch")) {
          const arg0 = n.arguments[0]?.getText(sf) ?? "";
          fetchCalls.push(`${base}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1} (${cleanSig(arg0, 50)})`);
        }
        if (ts.isPropertyAccessExpression(n.expression)) {
          const m = n.expression.name.text;
          if ((m === "publish" || m === "subscribe") && n.arguments.length > 0 && ts.isStringLiteral(n.arguments[0])) {
            mqttTopics.push(`${m}(${n.arguments[0].text})`);
          }
        }
      }
      ts.forEachChild(n, walkDeep);
    };
    walkDeep(sf);
  }

  const traits: DocTrait[] = [];
  if (htmlPages.length > 0) {
    traits.push({
      id: "html_pages",
      category: "markup",
      summary: `Contains ${htmlPages.length} HTML page(s): ${htmlPages.join(", ")}`,
      evidence: `tags: ${[...htmlTags].sort().join(", ")}; ids: ${[...htmlIds].sort().slice(0, 30).join(", ")}; classes: ${[...htmlClasses].sort().slice(0, 30).join(", ")}`,
    });
  }
  if (styleFiles.length > 0 || cssSelectors.size > 0) {
    traits.push({
      id: "css_styles",
      category: "styles",
      summary: `Contains ${styleFiles.length} CSS stylesheet(s) and ${inlineStylePages} HTML page(s) with inline styles${styleFiles.length ? `: ${styleFiles.join(", ")}` : "."}`,
      evidence: `selectors: ${[...cssSelectors].sort().slice(0, 40).join(", ")}; properties: ${[...cssProperties].sort().slice(0, 30).join(", ")}; media: ${[...cssMedia].sort().slice(0, 12).join(", ")}`,
    });
  }
  if (
    srcFiles.some((file) => /\.(?:js|jsx|mjs|cjs)$/i.test(file)) ||
    htmlPages.some((page) => page.includes("inline script block"))
  ) {
    traits.push({
      id: "vanilla_javascript",
      category: "vanilla_js",
      summary: `Contains ${srcFiles.filter((file) => /\.(?:js|jsx|mjs|cjs)$/i.test(file)).length} JavaScript module(s) and inline scripts in ${inlineScriptPages} HTML page(s).`,
      evidence: exportedSymbols.filter((symbol) => ["function", "class", "const", "component", "hook"].includes(symbol.kind)).map((symbol) => symbol.name).slice(0, 40).join(", "),
    });
  }
  if (reactComponents.length > 0) {
    traits.push({
      id: "react_components",
      category: "react",
      summary: `Exports ${reactComponents.length} React component(s): ${reactComponents.join(", ")}`,
      evidence: reactComponents.join(", "),
    });
  }
  if (customHooks.length > 0) {
    traits.push({
      id: "custom_hooks",
      category: "hooks",
      summary: `Exports ${customHooks.length} custom hook(s): ${customHooks.join(", ")}`,
      evidence: customHooks.join(", "),
    });
  }
  if (zodSchemas.length > 0) {
    traits.push({
      id: "zod_schemas",
      category: "zod",
      summary: `Defines ${zodSchemas.length} runtime Zod schema(s): ${zodSchemas.join(", ")}`,
      evidence: zodSchemas.join(", "),
    });
  }
  if (routes.length > 0) {
    const uniq = [...new Set(routes)].sort();
    traits.push({
      id: "router_routes",
      category: "routes",
      summary: `Declares ${uniq.length} UI route(s): ${uniq.join(", ")}`,
      evidence: uniq.join(", "),
    });
  }
  if (fetchCalls.length > 0) {
    traits.push({
      id: "api_fetch_direct",
      category: "api_fetch",
      summary: `Contains ${fetchCalls.length} direct fetch() call(s): ${fetchCalls.join("; ")}`,
      evidence: fetchCalls.join("; "),
    });
  }
  if (mqttTopics.length > 0) {
    const uniq = [...new Set(mqttTopics)].sort();
    traits.push({
      id: "mqtt_topics",
      category: "mqtt",
      summary: `Interacts with ${uniq.length} MQTT channel call(s): ${uniq.join(", ")}`,
      evidence: uniq.join(", "),
    });
  }
  if (anyLocations.length > 0) {
    traits.push({
      id: "any_escape_hatch",
      category: "typing",
      summary: `Uses explicit 'any' type in ${anyLocations.length} location(s): ${anyLocations.slice(0, 6).join(", ")}`,
      evidence: anyLocations.join(", "),
    });
  }
  if (xssLocations.length > 0) {
    traits.push({
      id: "xss_sink",
      category: "security",
      summary: `Uses dangerouslySetInnerHTML at ${xssLocations.join(", ")}`,
      evidence: xssLocations.join(", "),
    });
  }
  if (exportedSymbols.length > 0) {
    const docCount = exportedSymbols.filter((s) => Boolean(s.doc_comment)).length;
    const pct = Math.floor((100 * docCount) / exportedSymbols.length);
    if (docCount < exportedSymbols.length) {
      traits.push({
        id: "jsdoc_coverage",
        category: "docs",
        summary: `Exported JSDoc coverage: ${docCount}/${exportedSymbols.length} (${pct}%)`,
        evidence: `${docCount}/${exportedSymbols.length}`,
      });
    }
  }
  const untested = exportedSymbols
    .filter((s) => ["component", "hook", "function", "class"].includes(s.kind) && !testedIdents.has(s.name))
    .map((s) => s.name);
  if (untested.length > 0) {
    traits.push({
      id: "test_gaps",
      category: "testing",
      summary: `Untested exported symbols: ${untested.join(", ")}`,
      evidence: untested.join(", "),
    });
  }

  const slice: DocSlice = {
    slice_id: sliceID,
    module_name: moduleName,
    rel_dir: relDir,
    ast_hash: hash.digest("hex").slice(0, 12),
    status: "missing",
    files: srcFiles,
    test_files: testFiles.length > 0 ? testFiles : undefined,
    exported_symbols: exportedSymbols,
    traits: traits.length > 0 ? traits : undefined,
    questions: [],
    code_skeleton: skeletonLines.join("\n"),
    remaining: 0,
    total_slices: 1,
    _knownSymbols: knownSymbols,
    _rawImports: rawImports,
  };
  slice.questions = buildQuestionsForSlice(slice);
  return slice;
}

export function buildQuestionsForSlice(slice: DocSlice): DocQuestion[] {
  const qs: DocQuestion[] = [
    {
      id: "purpose",
      topic: "Purpose & Entry Point",
      prompt: `In 1-2 sentences, what responsibility does web module \`${slice.rel_dir}\` own and what is its main entry point?`,
    },
  ];
  const byCat = new Map<string, DocTrait>();
  for (const t of slice.traits ?? []) {
    if (!byCat.has(t.category)) byCat.set(t.category, t);
  }
  if (byCat.has("react") || byCat.has("hooks")) {
    const ev = [byCat.get("react")?.evidence, byCat.get("hooks")?.evidence].filter(Boolean).join("; ");
    qs.push({
      id: "ui_state",
      topic: "UI Components, Hooks & State Flow",
      prompt: `Describe props, state lifecycle, and side effects for ${ev}.`,
      trigger_trait: byCat.get("react")?.id ?? byCat.get("hooks")?.id,
    });
  }
  if (byCat.has("zod") || byCat.has("api_fetch")) {
    const ev = [byCat.get("zod")?.evidence, byCat.get("api_fetch")?.evidence].filter(Boolean).join("; ");
    qs.push({
      id: "contracts_and_validation",
      topic: "API Contracts & Runtime Validation",
      prompt: `Explain how runtime validation and API communication work here (${ev}).`,
      trigger_trait: byCat.get("zod")?.id ?? byCat.get("api_fetch")?.id,
    });
  }
  if (byCat.has("mqtt")) {
    qs.push({
      id: "mqtt_events",
      topic: "MQTT Event Choreography",
      prompt: `Document each MQTT topic (${byCat.get("mqtt")!.evidence}), payload shape, and UI/state reaction.`,
      trigger_trait: byCat.get("mqtt")!.id,
    });
  }
  if (byCat.has("architecture")) {
    qs.push({
      id: "architecture",
      topic: "Architecture & Layer Boundaries",
      prompt: `Explain how \`${slice.rel_dir}\` interacts with internal dependencies (${byCat.get("architecture")!.evidence}).`,
      trigger_trait: byCat.get("architecture")!.id,
    });
  }
  if (byCat.has("markup")) {
    qs.push({
      id: "html_pages",
      topic: "HTML Pages & Browser Entry Points",
      prompt: `Describe the pages, key DOM landmarks, and linked scripts/styles (${byCat.get("markup")!.evidence}).`,
      trigger_trait: byCat.get("markup")!.id,
    });
  }
  if (byCat.has("styles")) {
    qs.push({
      id: "styles",
      topic: "CSS Styling & Responsive Behavior",
      prompt: `Explain the stylesheet responsibilities, important selector groups, and responsive rules (${byCat.get("styles")!.evidence}).`,
      trigger_trait: byCat.get("styles")!.id,
    });
  }
  if (byCat.has("vanilla_js")) {
    qs.push({
      id: "javascript",
      topic: "JavaScript Behavior & DOM Integration",
      prompt: `Describe the browser behavior, initialization flow, and DOM/API interactions of this JavaScript module (${byCat.get("vanilla_js")!.evidence}).`,
      trigger_trait: byCat.get("vanilla_js")!.id,
    });
  }
  if (byCat.has("testing")) {
    qs.push({
      id: "testing_notes",
      topic: "Testing & Verification Notes",
      prompt: `Note key behaviors to cover with Vitest/React Testing Library (${byCat.get("testing")!.summary}).`,
      trigger_trait: byCat.get("testing")!.id,
    });
  }
  return qs;
}

export function resolveInternalDepsAndOrder(absRoot: string, slices: DocSlice[]): DocSlice[] {
  if (slices.length <= 1) return slices;
  const dirToSlice = new Map<string, DocSlice>();
  for (const s of slices) {
    dirToSlice.set(s.rel_dir, s);
  }

  for (const s of slices) {
    const deps = new Set<string>();
    const fromDir = s.rel_dir === "." ? absRoot : path.join(absRoot, s.rel_dir);
    for (const rawImp of s._rawImports ?? []) {
      let resolvedDir = "";
      if (rawImp.startsWith(".")) {
        const target = path.resolve(fromDir, rawImp);
        const rel = path.relative(absRoot, target).replace(/\\/g, "/");
        if (dirToSlice.has(rel)) {
          resolvedDir = rel;
        } else {
          const parentRel = path.posix.dirname(rel);
          if (dirToSlice.has(parentRel)) resolvedDir = parentRel;
        }
      } else if (rawImp.startsWith("@/")) {
        const stripped = "src/" + rawImp.slice(2);
        if (dirToSlice.has(stripped)) {
          resolvedDir = stripped;
        } else {
          const parentRel = path.posix.dirname(stripped);
          if (dirToSlice.has(parentRel)) resolvedDir = parentRel;
        }
      }
      if (resolvedDir && resolvedDir !== s.rel_dir) {
        deps.add(resolvedDir);
        const depSlice = dirToSlice.get(resolvedDir);
        if (depSlice?._knownSymbols && s._knownSymbols) {
          for (const sym of depSlice._knownSymbols) {
            s._knownSymbols.add(sym);
          }
        }
      }
    }

    if (deps.size > 0) {
      const sortedDeps = [...deps].sort();
      s.internal_deps = sortedDeps;
      s.traits = s.traits ?? [];
      s.traits.push({
        id: "internal_deps",
        category: "architecture",
        summary: `Depends on internal module(s): ${sortedDeps.join(", ")}`,
        evidence: sortedDeps.join(", "),
      });
      s.questions = buildQuestionsForSlice(s);
    }
  }

  // Kahn's topological sort (leaf -> root)
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  const byID = new Map<string, DocSlice>();
  const relToID = new Map<string, string>();
  for (const s of slices) {
    byID.set(s.slice_id, s);
    relToID.set(s.rel_dir, s.slice_id);
    inDegree.set(s.slice_id, 0);
  }
  for (const s of slices) {
    for (const depRel of s.internal_deps ?? []) {
      const depID = relToID.get(depRel);
      if (depID) {
        const arr = dependents.get(depID) ?? [];
        arr.push(s.slice_id);
        dependents.set(depID, arr);
        inDegree.set(s.slice_id, (inDegree.get(s.slice_id) ?? 0) + 1);
      }
    }
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) queue.push(id);
  }
  queue.sort();

  const ordered: DocSlice[] = [];
  const visited = new Set<string>();
  while (queue.length > 0) {
    const curr = queue.shift()!;
    if (visited.has(curr)) continue;
    visited.add(curr);
    ordered.push(byID.get(curr)!);
    for (const nextID of dependents.get(curr) ?? []) {
      const nextDeg = (inDegree.get(nextID) ?? 1) - 1;
      inDegree.set(nextID, nextDeg);
      if (nextDeg === 0) {
        queue.push(nextID);
        queue.sort();
      }
    }
  }
  for (const s of slices) {
    if (!visited.has(s.slice_id)) ordered.push(s);
  }
  return ordered;
}

export function planImpact(workspaceDir: string, goal: string): ImpactPlan {
  const absRoot = path.resolve(workspaceDir);
  const dirs = walkWorkspaceSourceFiles(absRoot);
  const rawSlices = [...dirs.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([dir, files]) => inspectDirectorySlice(absRoot, dir, files))
    .filter((s) => s.files.length > 0);
  const ordered = resolveInternalDepsAndOrder(absRoot, rawSlices);

  const tokens = goal
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((t) => t.length >= 3);

  const candidates: ImpactPlan["candidate_symbols"] = [];
  for (const s of ordered) {
    for (const sym of s.exported_symbols) {
      const hay = `${sym.name} ${sym.signature} ${sym.doc_comment ?? ""} ${s.rel_dir}`.toLowerCase();
      if (tokens.some((tok) => hay.includes(tok))) {
        candidates.push({
          name: sym.name,
          kind: sym.kind,
          file: s.rel_dir === "." ? sym.file : `${s.rel_dir}/${sym.file}`,
          line: sym.line,
          slice_id: s.slice_id,
        });
      }
    }
  }

  const refFiles = new Set<string>();
  const targetNames = new Set(candidates.slice(0, 8).map((c) => c.name));
  for (const [, files] of dirs) {
    for (const f of files) {
      const txt = fs.readFileSync(f, "utf-8");
      for (const name of targetNames) {
        if (txt.includes(name)) {
          refFiles.add(path.relative(absRoot, f).replace(/\\/g, "/"));
          break;
        }
      }
    }
  }

  return {
    workspace_dir: absRoot,
    goal,
    candidate_symbols: candidates.slice(0, 12),
    referencing_files: [...refFiles].sort(),
    package_dag_order: ordered.map((s) => s.rel_dir),
    suggested_workflow:
      "1) Edit openapi.yaml/asyncapi.yaml first if API/MQTT changes -> 2) ts_generate_contracts -> 3) apply surgical edit -> 4) ts_verify -> 5) ts_doc_next_slice -> 6) ts_prepare_pr",
  };
}
