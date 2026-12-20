import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { isTestFileName, walkWorkspaceSourceFiles } from "./ast_inspector.js";

export interface ReactMapComponent {
  name: string;
  file: string;
  line: number;
}

export interface ReactMapPage {
  route: string;
  file: string;
  route_line: number;
  component: string;
  entry_component: ReactMapComponent;
  components: ReactMapComponent[];
  wrappers: ReactMapComponent[];
}

export interface ReactMapSharedComponent extends ReactMapComponent {
  page_count: number;
  pages: string[];
}

export interface ReactMapComponentEdge {
  parent: ReactMapComponent;
  child: ReactMapComponent;
}

export interface ReactMapJSXNode {
  kind: "html" | "component" | "fragment";
  name: string;
  line: number;
  column: number;
  closing_line?: number;
  closing_column?: number;
  attributes: Record<string, string>;
  children: ReactMapJSXNode[];
}

export interface ReactMapSelector {
  attribute: string;
  value: string;
  line: number;
}

export interface ReactMapComponentDetail extends ReactMapComponent {
  routes: string[];
  used_by: ReactMapComponent[];
  search_terms: string[];
  jsx_tree: ReactMapJSXNode[];
  selectors: ReactMapSelector[];
  tree_truncated: boolean;
}

export interface ReactUISearchNeighbor {
  relation: "used_by" | "contains";
  component: ReactMapComponent;
  routes: string[];
}

export interface ReactUIInsertionPoint {
  file: string;
  line: number;
  column: number;
  container: string;
  container_opening: { line: number; column: number };
  container_closing: { line: number; column: number } | null;
  insert_before: string;
  insert_before_location: { line: number; column: number };
}

export interface ReactTargetSizeAssessment {
  file_lines: number;
  file_chars: number;
  jsx_elements_seen: number;
  jsx_tree_truncated: boolean;
  is_large: boolean;
  reasons: string[];
}

export interface ReactUIInsertionPlan {
  query: string;
  target_component: string;
  status: "ready" | "target_not_found" | "no_anchor" | "invalid_target_jsx";
  target: ReactMapComponent | null;
  target_size: ReactTargetSizeAssessment | null;
  target_candidates: ReactMapComponent[];
  related_matches: ReactUISearchMatch[];
  insertion_point: ReactUIInsertionPoint | null;
  recommended_imports?: Array<{
    component: string;
    from: string;
    statement: string;
    already_imported: boolean;
  }>;
  context: string[];
  diagnostics: Array<{ code: number; message: string; line: number; column: number }>;
  summary: string;
}

export interface ReactUISearchMatch {
  component: ReactMapComponent;
  score: number;
  matched_terms: string[];
  matched_fields: string[];
  routes: string[];
  neighbors: ReactUISearchNeighbor[];
}

export interface ReactUISearchResult {
  query: string;
  matches: ReactUISearchMatch[];
  indexed_components: number;
  summary: string;
  analysis: string;
}

export interface ReactMapReport {
  workspace_dir: string;
  indexed_files: number;
  indexed_components: number;
  pages: ReactMapPage[];
  shared_components: ReactMapSharedComponent[];
  component_edges: ReactMapComponentEdge[];
  component_details: ReactMapComponentDetail[];
  notes: string[];
}

interface ComponentNode extends ReactMapComponent {
  id: string;
  sourceFile: ts.SourceFile;
  declaration: ts.Node;
  children: Set<string>;
}

interface PageRoot {
  route: string;
  file: string;
  routeLine: number;
  componentId: string;
  wrapperIds: string[];
}

function containsJSX(node: ts.Node): boolean {
  let found = false;
  const visit = (child: ts.Node) => {
    if (found) return;
    if (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child) || ts.isJsxFragment(child)) {
      found = true;
      return;
    }
    ts.forEachChild(child, visit);
  };
  visit(node);
  return found;
}

function componentName(node: ts.Node): string | undefined {
  if (ts.isFunctionDeclaration(node) && node.name) return node.name.text;
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) return node.name.text;
  return undefined;
}

function isComponentDeclaration(node: ts.Node): boolean {
  const name = componentName(node);
  if (!name || !/^[A-Z]/.test(name)) return false;
  if (ts.isFunctionDeclaration(node)) return containsJSX(node);
  if (ts.isVariableDeclaration(node) && node.initializer) {
    return (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) &&
      containsJSX(node.initializer);
  }
  return false;
}

function readCompilerOptions(root: string): ts.CompilerOptions {
  const configPath = ts.findConfigFile(root, ts.sys.fileExists, "tsconfig.json");
  if (!configPath) return { jsx: ts.JsxEmit.Preserve, allowJs: true, moduleResolution: ts.ModuleResolutionKind.Bundler };
  const readOptions = (filePath: string): ts.CompilerOptions => {
    const config = ts.readConfigFile(filePath, ts.sys.readFile);
    if (config.error) {
      throw new Error(`Unable to read ${path.relative(root, filePath)}: ${ts.flattenDiagnosticMessageText(config.error.messageText, "\n")}`);
    }
    return ts.parseJsonConfigFileContent(config.config, ts.sys, path.dirname(filePath)).options;
  };
  const rootConfig = ts.readConfigFile(configPath, ts.sys.readFile);
  if (rootConfig.error) {
    throw new Error(`Unable to read ${path.relative(root, configPath)}: ${ts.flattenDiagnosticMessageText(rootConfig.error.messageText, "\n")}`);
  }
  const references = Array.isArray(rootConfig.config.references)
    ? rootConfig.config.references as Array<{ path?: string }>
    : [];
  const referencedConfigs = references
    .map((reference) => {
      if (!reference.path) return undefined;
      const target = path.resolve(path.dirname(configPath), reference.path);
      const configFile = fs.existsSync(target) && fs.statSync(target).isDirectory()
        ? path.join(target, "tsconfig.json")
        : target;
      return fs.existsSync(configFile) ? configFile : undefined;
    })
    .filter((filePath): filePath is string => Boolean(filePath));
  const appConfig = referencedConfigs.find((filePath) => /tsconfig\.(app|web|client|frontend)\.json$/i.test(path.basename(filePath)));
  if (appConfig) return readOptions(appConfig);
  for (const filePath of referencedConfigs) {
    const options = readOptions(filePath);
    if (options.jsx !== undefined) return options;
  }
  return readOptions(configPath);
}

function staticString(node: ts.Expression | undefined): string | undefined {
  if (!node) return undefined;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return undefined;
}

const selectorAttributes = new Set(["id", "data-testid", "aria-label", "title", "role", "name"]);

function componentFunctionBody(component: ComponentNode): ts.Node {
  if (ts.isFunctionDeclaration(component.declaration)) return component.declaration.body ?? component.declaration;
  if (ts.isVariableDeclaration(component.declaration) && component.declaration.initializer) {
    const initializer = component.declaration.initializer;
    if (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) return initializer.body;
  }
  return component.declaration;
}

function jsxAttributeValue(attribute: ts.JsxAttribute, sourceFile: ts.SourceFile): string {
  if (!attribute.initializer) return "true";
  if (ts.isStringLiteral(attribute.initializer)) return attribute.initializer.text;
  if (ts.isJsxExpression(attribute.initializer) && attribute.initializer.expression) {
    const expression = attribute.initializer.expression;
    return staticString(expression) ?? `{${expression.getText(sourceFile)}}`;
  }
  return `{${attribute.initializer.getText(sourceFile)}}`;
}

function componentSearchTerms(component: ComponentNode): string[] {
  const sourceFile = component.sourceFile;
  const body = componentFunctionBody(component);
  const comments: string[] = [];
  const visibleTerms: string[] = [];
  const add = (target: string[], value: string) => {
    const normalized = value.replace(/\s+/g, " ").trim();
    if (normalized && !target.includes(normalized)) target.push(normalized);
  };
  const textVisit = (node: ts.Node) => {
    if (ts.isJsxText(node)) add(visibleTerms, node.text);
    if (ts.isJsxExpression(node) && !node.expression) {
      const jsxComment = node.getText(sourceFile).match(/^\{\s*\/\*([\s\S]*?)\*\/\s*\}$/);
      if (jsxComment) add(comments, jsxComment[1]);
    }
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = ts.isJsxElement(node) ? node.openingElement.tagName : node.tagName;
      if (ts.isIdentifier(tag) && /^[A-Z]/.test(tag.text)) add(visibleTerms, tag.text);
    }
    for (const range of ts.getLeadingCommentRanges(sourceFile.text, node.getFullStart()) ?? []) {
      const comment = sourceFile.text.slice(range.pos, range.end)
        .replace(/^\/\//, "")
        .replace(/^\/\*/, "")
        .replace(/\*\/$/, "")
        .replace(/^\s*\* ?/gm, "")
        .trim();
      add(comments, comment);
    }
    ts.forEachChild(node, textVisit);
  };
  textVisit(body);
  return [...comments, ...visibleTerms].slice(0, 100);
}

function createJSXTree(component: ComponentNode, componentDeclarations: Map<ts.Node, ComponentNode>): {
  tree: ReactMapJSXNode[];
  selectors: ReactMapSelector[];
  truncated: boolean;
} {
  const sourceFile = component.sourceFile;
  const body = componentFunctionBody(component);
  const selectors: ReactMapSelector[] = [];
  const treeBudget = { remaining: 240, truncated: false };
  const maxDepth = 24;

  const getOpeningElement = (node: ts.JsxElement | ts.JsxSelfClosingElement) =>
    ts.isJsxElement(node) ? node.openingElement : node;

  const selectorValues = (node: ts.JsxElement | ts.JsxSelfClosingElement): Record<string, string> => {
    const attributes: Record<string, string> = {};
    for (const property of getOpeningElement(node).attributes.properties) {
      if (!ts.isJsxAttribute(property)) continue;
      const name = property.name.getText(sourceFile);
      if (!selectorAttributes.has(name)) continue;
      const value = jsxAttributeValue(property, sourceFile);
      attributes[name] = value;
      selectors.push({
        attribute: name,
        value,
        line: sourceFile.getLineAndCharacterOfPosition(property.getStart(sourceFile)).line + 1,
      });
    }
    return attributes;
  };

  const renderNode = (node: ts.JsxElement | ts.JsxSelfClosingElement | ts.JsxFragment, depth: number): ReactMapJSXNode | undefined => {
    if (treeBudget.remaining <= 0 || depth > maxDepth) {
      treeBudget.truncated = true;
      return undefined;
    }
    treeBudget.remaining--;
    if (ts.isJsxFragment(node)) {
      const location = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      const closing = sourceFile.getLineAndCharacterOfPosition(node.closingFragment.getStart(sourceFile));
      return {
        kind: "fragment",
        name: "Fragment",
        line: location.line + 1,
        column: location.character + 1,
        closing_line: closing.line + 1,
        closing_column: closing.character + 1,
        attributes: {},
        children: collectChildren(node.children, depth + 1),
      };
    }
    const opening = getOpeningElement(node);
    const name = opening.tagName.getText(sourceFile);
    const kind = /^[A-Z]/.test(name) ? "component" : "html";
    const location = sourceFile.getLineAndCharacterOfPosition(opening.getStart(sourceFile));
    const closing = ts.isJsxElement(node)
      ? sourceFile.getLineAndCharacterOfPosition(node.closingElement.getStart(sourceFile))
      : undefined;
    return {
      kind,
      name,
      line: location.line + 1,
      column: location.character + 1,
      ...(closing ? { closing_line: closing.line + 1, closing_column: closing.character + 1 } : {}),
      attributes: selectorValues(node),
      children: ts.isJsxElement(node) ? collectChildren(node.children, depth + 1) : [],
    };
  };

  const collectRenderedNodes = (node: ts.Node, depth: number): ReactMapJSXNode[] => {
    if (treeBudget.remaining <= 0 || depth > maxDepth) {
      treeBudget.truncated = true;
      return [];
    }
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) {
      const rendered = renderNode(node, depth);
      return rendered ? [rendered] : [];
    }
    if (node !== body && componentDeclarations.has(node)) return [];
    const result: ReactMapJSXNode[] = [];
    ts.forEachChild(node, (child) => {
      if (treeBudget.remaining > 0) result.push(...collectRenderedNodes(child, depth));
      else treeBudget.truncated = true;
    });
    return result;
  };

  function collectChildren(children: ts.NodeArray<ts.JsxChild>, depth: number): ReactMapJSXNode[] {
    const result: ReactMapJSXNode[] = [];
    for (const child of children) {
      if (treeBudget.remaining <= 0) {
        treeBudget.truncated = true;
        break;
      }
      result.push(...collectRenderedNodes(child, depth));
    }
    return result;
  }

  const tree = collectRenderedNodes(body, 0);
  const selectorVisit = (node: ts.Node) => {
    if (node !== body && componentDeclarations.has(node)) return;
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) selectorValues(node);
    ts.forEachChild(node, selectorVisit);
  };
  selectorVisit(body);
  const uniqueSelectors = new Map<string, ReactMapSelector>();
  for (const selector of selectors) {
    const key = `${selector.attribute}\0${selector.value}\0${selector.line}`;
    uniqueSelectors.set(key, selector);
  }
  return { tree, selectors: [...uniqueSelectors.values()], truncated: treeBudget.truncated };
}

function isNextWorkspace(root: string): boolean {
  const packagePath = path.join(root, "package.json");
  if (!fs.existsSync(packagePath)) return false;
  const manifest = JSON.parse(fs.readFileSync(packagePath, "utf-8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
  };
  const sections: Array<keyof typeof manifest> = ["dependencies", "devDependencies", "peerDependencies"];
  return sections.some((section) =>
    Boolean(manifest[section]?.next),
  );
}

function routeFromFile(root: string, file: string): string | undefined {
  const segments = path.relative(root, file).replace(/\\/g, "/").split("/");
  const routeFolder = segments.findIndex((part) => part === "app" || part === "pages");
  if (routeFolder < 0) return undefined;
  const routeKind = segments[routeFolder];
  const fileName = segments[segments.length - 1];
  if (routeKind === "app" && fileName !== "page.tsx" && fileName !== "page.ts") return undefined;
  if (routeKind === "pages" && /^_(app|document|error)\./.test(fileName)) return undefined;

  const routeSegments = segments
    .slice(routeFolder + 1, -1)
    .filter((part) => !(part.startsWith("(") && part.endsWith(")")))
    .map((part) => part.replace(/^\[\.\.\.(.+)\]$/, "*$1").replace(/^\[(.+)\]$/, ":$1"));
  const base = fileName.replace(/\.(tsx|ts)$/, "");
  if (base !== "page" && base !== "index") routeSegments.push(base);
  return routeSegments.length > 0 ? `/${routeSegments.join("/")}` : "/";
}

function tagName(tag: ts.JsxTagNameExpression): string | undefined {
  return ts.isIdentifier(tag) ? tag.text : undefined;
}

function firstComponentInJSX(
  node: ts.Node,
  checker: ts.TypeChecker,
  resolveComponent: (symbol: ts.Symbol | undefined) => ComponentNode | undefined,
): ComponentNode | undefined {
  if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
    const tag = ts.isJsxElement(node) ? node.openingElement.tagName : node.tagName;
    const name = tagName(tag);
    if (name && /^[A-Z]/.test(name)) {
      const component = resolveComponent(checker.getSymbolAtLocation(tag));
      if (component) return component;
    }
  }
  let found: ComponentNode | undefined;
  ts.forEachChild(node, (child) => {
    if (!found) found = firstComponentInJSX(child, checker, resolveComponent);
  });
  return found;
}

function exportedDefaultComponent(
  sourceFile: ts.SourceFile,
  checker: ts.TypeChecker,
  resolveComponent: (symbol: ts.Symbol | undefined) => ComponentNode | undefined,
): ComponentNode | undefined {
  const defaultStatement = sourceFile.statements.find((statement) =>
    ts.canHaveModifiers(statement) && Boolean(ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)),
  );
  if (defaultStatement) {
    const declaration = ts.isExportAssignment(defaultStatement)
      ? defaultStatement.expression
      : defaultStatement;
    const symbol = checker.getSymbolAtLocation(declaration);
    const resolved = resolveComponent(symbol);
    if (resolved) return resolved;
  }
  const moduleSymbol = checker.getSymbolAtLocation(sourceFile);
  const defaultExport = moduleSymbol && checker.getExportsOfModule(moduleSymbol).find((symbol) => symbol.getName() === "default");
  return resolveComponent(defaultExport);
}

export function analyzeReactMap(workspaceDir: string): ReactMapReport {
  const root = path.resolve(workspaceDir);
  const files = [...walkWorkspaceSourceFiles(root).values()]
    .flat()
    .filter((file) => /\.(?:ts|tsx|js|jsx)$/i.test(file) && !file.endsWith(".d.ts"))
    .filter((file) => !isTestFileName(path.basename(file)))
    .sort();
  const options = readCompilerOptions(root);
  const program = ts.createProgram(files, options);
  const checker = program.getTypeChecker();
  const componentsByDeclaration = new Map<ts.Node, ComponentNode>();
  const componentsById = new Map<string, ComponentNode>();
  const componentNodes: ComponentNode[] = [];
  const nextWorkspace = isNextWorkspace(root);

  for (const sourceFile of program.getSourceFiles()) {
    const file = path.resolve(sourceFile.fileName);
    if (!files.includes(file)) continue;
    const visit = (node: ts.Node) => {
      if (isComponentDeclaration(node)) {
        const name = componentName(node)!;
        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
        const relFile = path.relative(root, file).replace(/\\/g, "/");
        const component: ComponentNode = {
          id: `${file}#${name}`,
          name,
          file: relFile,
          line,
          sourceFile,
          declaration: node,
          children: new Set(),
        };
        componentsByDeclaration.set(node, component);
        if (ts.isVariableDeclaration(node)) componentsByDeclaration.set(node.name, component);
        componentsById.set(component.id, component);
        componentNodes.push(component);
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }

  const resolveComponent = (symbol: ts.Symbol | undefined): ComponentNode | undefined => {
    if (!symbol) return undefined;
    let resolved = symbol;
    if ((resolved.flags & ts.SymbolFlags.Alias) !== 0) {
      try {
        resolved = checker.getAliasedSymbol(resolved);
      } catch {
        return undefined;
      }
    }
    for (const declaration of resolved.getDeclarations() ?? []) {
      const direct = componentsByDeclaration.get(declaration);
      if (direct) return direct;
      if (ts.isFunctionDeclaration(declaration) && declaration.name) {
        const component = componentsByDeclaration.get(declaration);
        if (component) return component;
      }
      if (ts.isExportAssignment(declaration)) {
        const exported = checker.getSymbolAtLocation(declaration.expression);
        const component = exported && resolveComponent(exported);
        if (component) return component;
      }
    }
    return undefined;
  };

  const roots: PageRoot[] = [];
  for (const sourceFile of program.getSourceFiles()) {
    const file = path.resolve(sourceFile.fileName);
    if (!files.includes(file)) continue;
    const relFile = path.relative(root, file).replace(/\\/g, "/");
    const fileRoute = nextWorkspace ? routeFromFile(root, file) : undefined;
    const routeComponent = fileRoute
      ? exportedDefaultComponent(sourceFile, checker, resolveComponent) ??
        componentNodes.find((component) => component.sourceFile === sourceFile)
      : undefined;
    if (fileRoute && routeComponent) {
      roots.push({
        route: fileRoute,
        file: relFile,
        routeLine: routeComponent.line,
        componentId: routeComponent.id,
        wrapperIds: [],
      });
    }

    const visitRoutes = (node: ts.Node) => {
      if ((ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) && tagName(node.tagName) === "Route") {
        const pathAttribute = node.attributes.properties.find(
          (attribute): attribute is ts.JsxAttribute =>
            ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === "path",
        );
        const route = pathAttribute && ts.isJsxAttribute(pathAttribute)
          ? staticString(pathAttribute.initializer && ts.isStringLiteral(pathAttribute.initializer)
            ? pathAttribute.initializer
            : pathAttribute.initializer && ts.isJsxExpression(pathAttribute.initializer)
              ? pathAttribute.initializer.expression
              : undefined)
          : undefined;
        const elementAttribute = node.attributes.properties.find(
          (attribute): attribute is ts.JsxAttribute =>
            ts.isJsxAttribute(attribute) && ["element", "component"].includes(attribute.name.getText(sourceFile)),
        );
        if (route && elementAttribute?.initializer) {
          const element = ts.isJsxExpression(elementAttribute.initializer)
            ? elementAttribute.initializer.expression
            : elementAttribute.initializer;
          if (element) {
            const component = firstComponentInJSX(element, checker, resolveComponent);
              if (component) {
                const wrapperIds: string[] = [];
                let parent: ts.Node | undefined = node.parent;
                while (parent) {
                  if (componentsByDeclaration.has(parent)) break;
                  const parentTag = ts.isJsxElement(parent)
                    ? parent.openingElement.tagName
                    : ts.isJsxSelfClosingElement(parent) || ts.isJsxOpeningElement(parent)
                      ? parent.tagName
                      : undefined;
                  if (parentTag) {
                    const wrapper = resolveComponent(checker.getSymbolAtLocation(parentTag));
                    if (wrapper && wrapper.id !== component.id && !wrapperIds.includes(wrapper.id)) {
                      wrapperIds.push(wrapper.id);
                    }
                  }
                  parent = parent.parent;
                }
                roots.push({
                  route,
                  file: relFile,
                  routeLine: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
                  componentId: component.id,
                  wrapperIds: wrapperIds.reverse(),
                });
              }
          }
        }
      }
      ts.forEachChild(node, visitRoutes);
    };
    visitRoutes(sourceFile);
  }

  if (roots.length === 0) {
    for (const component of componentNodes) {
      if (/(Page|Screen)$/.test(component.name)) {
        roots.push({
          route: `(${component.name})`,
          file: component.file,
          routeLine: component.line,
          componentId: component.id,
          wrapperIds: [],
        });
      }
    }
  }

  for (const component of componentNodes) {
    const visit = (node: ts.Node) => {
      if (node !== component.declaration && componentsByDeclaration.has(node)) return;
      if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
        const name = tagName(node.tagName);
        if (name && /^[A-Z]/.test(name)) {
          const child = resolveComponent(checker.getSymbolAtLocation(node.tagName));
          if (child && child.id !== component.id) component.children.add(child.id);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(component.declaration);
  }

  const pageEntries = roots
    .filter((page, index, list) => list.findIndex((candidate) => candidate.route === page.route && candidate.componentId === page.componentId) === index)
    .sort((a, b) => a.route.localeCompare(b.route) || a.file.localeCompare(b.file));
  const pages: ReactMapPage[] = pageEntries.map((page) => {
    const reachable = new Set<string>();
    const visit = (id: string) => {
      if (reachable.has(id)) return;
      reachable.add(id);
      for (const child of componentsById.get(id)?.children ?? []) visit(child);
    };
    visit(page.componentId);
    const components = [...reachable]
      .map((id) => componentsById.get(id))
      .filter((component): component is ComponentNode => Boolean(component))
      .map(({ name, file, line }) => ({ name, file, line }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.file.localeCompare(b.file));
    const rootComponent = componentsById.get(page.componentId)!;
    const wrappers = page.wrapperIds
      .map((id) => componentsById.get(id))
      .filter((component): component is ComponentNode => Boolean(component))
      .map(({ name, file, line }) => ({ name, file, line }));
    return {
      route: page.route,
      file: page.file,
      route_line: page.routeLine,
      component: rootComponent.name,
      entry_component: { name: rootComponent.name, file: rootComponent.file, line: rootComponent.line },
      components,
      wrappers,
    };
  });

  const pageMembership = new Map<string, Set<string>>();
  for (const page of pages) {
    for (const component of [...page.components, ...page.wrappers]) {
      const id = `${path.resolve(root, component.file)}#${component.name}`;
      const membership = pageMembership.get(id) ?? new Set<string>();
      membership.add(page.route);
      pageMembership.set(id, membership);
    }
  }
  const shared_components = [...pageMembership.entries()]
    .filter(([, memberships]) => memberships.size > 1)
    .map(([id, memberships]) => {
      const component = componentsById.get(id)!;
      return {
        name: component.name,
        file: component.file,
        line: component.line,
        page_count: memberships.size,
        pages: [...memberships].sort(),
      };
    })
    .sort((a, b) => b.page_count - a.page_count || a.name.localeCompare(b.name) || a.file.localeCompare(b.file));
  const component_edges: ReactMapComponentEdge[] = componentNodes
    .flatMap((parent) => [...parent.children]
      .map((childId) => componentsById.get(childId))
      .filter((child): child is ComponentNode => Boolean(child))
      .map((child) => ({
        parent: { name: parent.name, file: parent.file, line: parent.line },
        child: { name: child.name, file: child.file, line: child.line },
      })))
    .sort((a, b) =>
      `${a.parent.file}#${a.parent.name}`.localeCompare(`${b.parent.file}#${b.parent.name}`) ||
      `${a.child.file}#${a.child.name}`.localeCompare(`${b.child.file}#${b.child.name}`),
    );
  const component_details: ReactMapComponentDetail[] = componentNodes
    .map((component) => {
      const detail = createJSXTree(component, componentsByDeclaration);
      const used_by = componentNodes
      .filter((parent) => parent.children.has(component.id))
      .map(({ name, file, line }) => ({ name, file, line }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.file.localeCompare(b.file));
      return {
      name: component.name,
      file: component.file,
      line: component.line,
      routes: [...(pageMembership.get(component.id) ?? [])].sort(),
      used_by,
      search_terms: componentSearchTerms(component),
      jsx_tree: detail.tree,
      selectors: detail.selectors,
      tree_truncated: detail.truncated,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.file.localeCompare(b.file));

  const notes = roots.length === 0
    ? ["No page roots detected. tsjig recognizes Next.js app/pages file routes, React Router <Route> entries, and *Page/*Screen component names."]
    : [
        "File-based routes are inferred only when the workspace declares Next.js; other routers use explicit JSX <Route> entries.",
        "Static analysis only: dynamically selected components and runtime-generated routes may not appear.",
      ];
  notes.push("JSX outlines are static approximations of conditional and repeated branches; outlines are capped at 240 elements per component.");

  return {
    workspace_dir: root,
    indexed_files: files.length,
    indexed_components: componentNodes.length,
    pages,
    shared_components,
    component_edges,
    component_details,
    notes,
  };
}

function searchTokens(value: string): string[] {
  return value
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((token) => token.length >= 2);
}

const uiSearchSynonyms: Record<string, string[]> = {
  hamburguesa: ["hamburger", "hamburguer"],
  hamburger: ["hamburguesa", "hamburguer"],
  hamburguer: ["hamburguesa", "hamburger"],
  navegacion: ["navigation", "nav"],
  navigation: ["navegacion", "nav"],
  menu: ["menubar"],
  menubar: ["menu"],
};

function findInsertionPoint(detail: ReactMapComponentDetail): ReactUIInsertionPoint | undefined {
  const root = detail.jsx_tree.find((node) => node.children.length > 0);
  const firstChild = root?.children[0];
  if (!root || !firstChild) return undefined;
  return {
    file: detail.file,
    line: firstChild.line,
    column: firstChild.column,
    container: root.name,
    container_opening: { line: root.line, column: root.column },
    container_closing: root.closing_line && root.closing_column
      ? { line: root.closing_line, column: root.closing_column }
      : null,
    insert_before: firstChild.name,
    insert_before_location: { line: firstChild.line, column: firstChild.column },
  };
}

function searchReactUIFromReport(report: ReactMapReport, query: string, limit = 5): ReactUISearchResult {
  const queryTerms = [...new Set(searchTokens(query))];
  if (queryTerms.length === 0) {
    return {
      query,
      matches: [],
      indexed_components: report.component_details.length,
      summary: "No searchable terms in the query.",
      analysis: "Analysis: add a UI label, component name, selector, or route term to identify a structural starting point.",
    };
  }

  const detailsByKey = new Map(
    report.component_details.map((detail) => [`${detail.file}#${detail.name}`, detail]),
  );
  const childrenByParent = new Map<string, ReactMapComponent[]>();
  for (const edge of report.component_edges) {
    const key = `${edge.parent.file}#${edge.parent.name}`;
    const children = childrenByParent.get(key) ?? [];
    children.push(edge.child);
    childrenByParent.set(key, children);
  }

  const matches = report.component_details.flatMap((detail): ReactUISearchMatch[] => {
    const nameText = `${detail.name} ${detail.file}`;
    const hintText = detail.search_terms.join(" ");
    const selectorText = detail.selectors.map((selector) => `${selector.attribute} ${selector.value}`).join(" ");
    const jsxText = detail.jsx_tree
      .flatMap((node) => {
        const values: string[] = [];
        const visit = (item: ReactMapJSXNode) => {
          values.push(item.name, ...Object.entries(item.attributes).flat());
          item.children.forEach(visit);
        };
        visit(node);
        return values;
      })
      .join(" ");
    const routeText = detail.routes.join(" ");
    const fields = [
      { name: "component", text: nameText, weight: 2 },
      { name: "UI text/comments", text: hintText, weight: 3 },
      { name: "selectors/JSX", text: `${selectorText} ${jsxText}`, weight: 1.5 },
      { name: "routes", text: routeText, weight: 0.5 },
    ];
    const tokenizedFields = fields.map((field) => ({
      ...field,
      tokens: new Set(searchTokens(field.text)),
    }));
    const matched_terms: string[] = [];
    const matched_fields = new Set<string>();
    let score = 0;
    for (const term of queryTerms) {
      const variants = [term, ...(uiSearchSynonyms[term] ?? [])];
      const hits = tokenizedFields.filter((field) => variants.some((variant) => field.tokens.has(variant)));
      if (hits.length === 0) continue;
      matched_terms.push(term);
      for (const hit of hits) {
        score += hit.weight * (hit.tokens.has(term) ? 1 : 0.8);
        matched_fields.add(hit.name);
      }
    }
    if (matched_terms.length === 0) return [];

    const normalizedQuery = query.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase().trim();
    const normalizedHints = hintText.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
    if (normalizedQuery.length > 0 && normalizedHints.includes(normalizedQuery)) score += 2;
    score *= matched_terms.length / queryTerms.length;

    const key = `${detail.file}#${detail.name}`;
    const parents = detail.used_by.map((component) => ({ relation: "used_by" as const, component }));
    const children = (childrenByParent.get(key) ?? []).map((component) => ({ relation: "contains" as const, component }));
    const neighbors = [...parents, ...children]
      .map(({ relation, component }) => ({
        relation,
        component,
        routes: detailsByKey.get(`${component.file}#${component.name}`)?.routes ?? [],
      }))
      .sort((a, b) => a.component.name.localeCompare(b.component.name) || a.component.file.localeCompare(b.component.file));

    return [{
      component: { name: detail.name, file: detail.file, line: detail.line },
      score: Number(score.toFixed(3)),
      matched_terms,
      matched_fields: [...matched_fields],
      routes: detail.routes,
      neighbors,
    }];
  });
  matches.sort((a, b) => b.score - a.score || a.component.name.localeCompare(b.component.name));
  const top = matches.slice(0, Math.max(1, limit));
  const best = top[0];
  const formatComponents = (components: ReactMapComponent[]) => {
    const shown = components.slice(0, 3).map((component) =>
      `${component.name} (${component.file}:${component.line})`,
    );
    return shown.length === 0
      ? "none indexed"
      : `${shown.join(", ")}${components.length > shown.length ? `, +${components.length - shown.length} more` : ""}`;
  };
  const formatRoutes = (routes: string[]) => {
    const shown = routes.slice(0, 3);
    return shown.length === 0
      ? "none indexed"
      : `${shown.join(", ")}${routes.length > shown.length ? `, +${routes.length - shown.length} more` : ""}`;
  };
  const analysis = best
    ? [
        `Analysis: start at ${best.component.name} (${best.component.file}:${best.component.line})`,
        `routes: ${formatRoutes(best.routes)}`,
        `parents: ${formatComponents(best.neighbors.filter((neighbor) => neighbor.relation === "used_by").map((neighbor) => neighbor.component))}`,
        `children: ${formatComponents(best.neighbors.filter((neighbor) => neighbor.relation === "contains").map((neighbor) => neighbor.component))}`,
      ].join("; ") + "."
    : `Analysis: no component matched "${query}"; try a visible label, component name, selector, or route.`;
  return {
    query,
    matches: top,
    indexed_components: report.component_details.length,
    summary: top.length > 0
      ? `Found ${top.length} relevant UI component(s) across ${report.component_details.length} indexed React component(s); each result includes direct parent/child components for follow-up.`
      : `No UI components matched "${query}" across ${report.component_details.length} indexed React component(s).`,
    analysis,
  };
}

export function searchReactUI(workspaceDir: string, query: string, limit = 5): ReactUISearchResult {
  return searchReactUIFromReport(analyzeReactMap(workspaceDir), query, limit);
}

function insertionContext(workspaceDir: string, point: ReactUIInsertionPoint): string[] {
  const filePath = path.join(workspaceDir, point.file);
  const lines = fs.readFileSync(filePath, "utf-8").split(/\r?\n/);
  const start = Math.max(1, point.line - 2);
  const end = Math.min(lines.length, point.line + 2);
  const lineNumbers = new Set<number>();
  for (let lineNumber = start; lineNumber <= end; lineNumber++) lineNumbers.add(lineNumber);
  lineNumbers.add(point.container_opening.line);
  if (point.container_closing) lineNumbers.add(point.container_closing.line);
  return [...lineNumbers].sort((a, b) => a - b).map((lineNumber) => {
    let text = lines[lineNumber - 1] ?? "";
    if (lineNumber === point.line) {
      const column = Math.max(0, Math.min(text.length, point.column - 1));
      const left = text.slice(0, column);
      const right = text.slice(column);
      text = `${left}[INSERT HERE]${right}`;
      if (text.length > 240) {
        const markerIndex = left.length;
        const cropStart = Math.max(0, markerIndex - 100);
        const cropEnd = Math.min(text.length, markerIndex + 120);
        text = `${cropStart > 0 ? "..." : ""}${text.slice(cropStart, cropEnd)}${cropEnd < text.length ? "..." : ""}`;
      }
    } else if (text.length > 240) {
      text = `${text.slice(0, 237)}...`;
    }
    const markers = [
      lineNumber === point.line ? "INSERT" : "",
      lineNumber === point.container_opening.line ? "CONTAINER OPENS" : "",
      lineNumber === point.container_closing?.line ? "CONTAINER CLOSES" : "",
    ].filter(Boolean);
    return `${lineNumber}${markers.length ? ` [${markers.join("; ")}]` : ""}: ${text}`;
  });
}

function assessTargetSize(detail: ReactMapComponentDetail, source: string): ReactTargetSizeAssessment {
  const countNodes = (nodes: ReactMapJSXNode[]): number =>
    nodes.reduce((count, node) => count + 1 + countNodes(node.children), 0);
  const file_lines = source.split(/\r?\n/).length;
  const file_chars = source.length;
  const jsx_elements_seen = countNodes(detail.jsx_tree);
  const jsx_tree_truncated = detail.tree_truncated;
  const reasons: string[] = [];
  if (file_lines >= 500) reasons.push(`target file has ${file_lines} lines`);
  if (file_chars >= 24_000) reasons.push(`target file has ${file_chars} characters`);
  if (jsx_elements_seen >= 160) reasons.push(`component has at least ${jsx_elements_seen} indexed JSX nodes`);
  if (jsx_tree_truncated) reasons.push("component JSX outline exceeds the current indexing limit");
  return {
    file_lines,
    file_chars,
    jsx_elements_seen,
    jsx_tree_truncated,
    is_large: reasons.length > 0,
    reasons,
  };
}

function diagnosticContext(
  workspaceDir: string,
  file: string,
  diagnostics: Array<{ line: number; column: number }>,
): string[] {
  const lines = fs.readFileSync(path.join(workspaceDir, file), "utf-8").split(/\r?\n/);
  const lineNumbers = new Set<number>();
  for (const diagnostic of diagnostics) {
    for (let lineNumber = Math.max(1, diagnostic.line - 2); lineNumber <= Math.min(lines.length, diagnostic.line + 2); lineNumber++) {
      lineNumbers.add(lineNumber);
    }
  }
  return [...lineNumbers].sort((a, b) => a - b).map((lineNumber) => {
    const text = lines[lineNumber - 1] ?? "";
    const diagnostic = diagnostics.find((item) => item.line === lineNumber);
    const marker = diagnostic ? ` [SYNTAX ERROR at column ${diagnostic.column}]` : "";
    return `${lineNumber}${marker}: ${text.length > 240 ? `${text.slice(0, 237)}...` : text}`;
  });
}

export function planReactUIInsertion(
  workspaceDir: string,
  targetComponent: string,
  query: string,
  limit = 5,
  precomputedReport?: ReactMapReport,
): ReactUIInsertionPlan {
  const report = precomputedReport ?? analyzeReactMap(workspaceDir);
  const targetText = targetComponent.trim().replace(/\\/g, "/").toLowerCase();
  const exact = report.component_details.find((detail) =>
    detail.name.toLowerCase() === targetText || detail.file.toLowerCase() === targetText,
  );
  const candidates = exact
    ? []
    : report.component_details
      .filter((detail) =>
        detail.name.toLowerCase().includes(targetText) || detail.file.toLowerCase().includes(targetText),
      )
      .slice(0, 5)
      .map(({ name, file, line }) => ({ name, file, line }));
  const relatedMatches = searchReactUIFromReport(report, query, limit).matches;
  if (!exact) {
    return {
      query,
      target_component: targetComponent,
      status: "target_not_found",
      target: null,
      target_size: null,
      target_candidates: candidates,
      related_matches: relatedMatches,
      insertion_point: null,
      context: [],
      diagnostics: [],
      summary: candidates.length > 0
        ? `Target component "${targetComponent}" was not found exactly; review target_candidates and retry with a component name or file path.`
        : `Target component "${targetComponent}" was not found in the React map.`,
    };
  }

  const target = { name: exact.name, file: exact.file, line: exact.line };
  const targetPath = path.join(report.workspace_dir, exact.file);
  const targetSource = fs.readFileSync(targetPath, "utf-8");
  const targetSize = assessTargetSize(exact, targetSource);
  const syntaxFile = ts.createSourceFile(targetPath, targetSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const diagnostics = (ts.transpileModule(targetSource, {
    fileName: targetPath,
    compilerOptions: {
      jsx: ts.JsxEmit.Preserve,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
    reportDiagnostics: true,
  }).diagnostics ?? [])
    .filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error)
    .map((diagnostic) => {
      const location = diagnostic.start === undefined
        ? { line: 1, character: 0 }
        : syntaxFile.getLineAndCharacterOfPosition(diagnostic.start);
      return {
        code: diagnostic.code,
        message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
        line: location.line + 1,
        column: location.character + 1,
      };
    });
  if (diagnostics.length > 0) {
    return {
      query,
      target_component: targetComponent,
      status: "invalid_target_jsx",
      target,
      target_size: targetSize,
      target_candidates: [],
      related_matches: relatedMatches,
      insertion_point: null,
      context: diagnosticContext(report.workspace_dir, exact.file, diagnostics),
      diagnostics,
      summary: `Cannot propose an insertion point for ${exact.name}: its source has ${diagnostics.length} TypeScript/JSX syntax error(s). The context includes the reported lines; fix these first to avoid worsening unbalanced JSX.`,
    };
  }

function buildRecommendedImports(
  targetFile: string,
  targetSource: string,
  matches: ReactUISearchMatch[],
): NonNullable<ReactUIInsertionPlan["recommended_imports"]> {
  const fromDir = path.posix.dirname(targetFile.replace(/\\/g, "/"));
  const seen = new Set<string>();
  const out: NonNullable<ReactUIInsertionPlan["recommended_imports"]> = [];
  for (const m of matches) {
    const compFile = m.component.file.replace(/\\/g, "/");
    if (compFile === targetFile.replace(/\\/g, "/")) continue;
    if (seen.has(m.component.name)) continue;
    seen.add(m.component.name);
    let rel = path.posix.relative(fromDir, compFile).replace(/\.(tsx?|jsx?)$/, "");
    if (!rel.startsWith(".")) rel = `./${rel}`;
    const alreadyImported = new RegExp(`\\bimport\\b[^;]*\\b${m.component.name}\\b`).test(targetSource);
    out.push({
      component: m.component.name,
      from: rel,
      statement: `import { ${m.component.name} } from "${rel}";`,
      already_imported: alreadyImported,
    });
  }
  return out;
}

  const insertionPoint = findInsertionPoint(exact);
  if (!insertionPoint) {
    return {
      query,
      target_component: targetComponent,
      status: "no_anchor",
      target,
      target_size: targetSize,
      target_candidates: [],
      related_matches: relatedMatches,
      insertion_point: null,
      context: [],
      diagnostics: [],
      summary: `Found ${exact.name} at ${exact.file}:${exact.line}, but no root container with a direct JSX child was detected as an insertion anchor.`,
    };
  }

  const recommendedImports = buildRecommendedImports(exact.file, targetSource, relatedMatches);
  const missingImports = recommendedImports.filter((imp) => !imp.already_imported);
  const importHint = missingImports.length > 0
    ? ` Remember to add missing import(s) if used: ${missingImports.map((i) => i.statement).join(" ")}`
    : "";

  return {
    query,
    target_component: targetComponent,
    status: "ready",
    target,
    target_size: targetSize,
    target_candidates: [],
    related_matches: relatedMatches,
    insertion_point: insertionPoint,
    recommended_imports: recommendedImports,
    context: insertionContext(report.workspace_dir, insertionPoint),
    diagnostics: [],
    summary: `For ${exact.name} (${exact.file}:${exact.line}), insert before <${insertionPoint.insert_before}> inside <${insertionPoint.container}> at ${insertionPoint.file}:${insertionPoint.line}:${insertionPoint.column}. The existing subtree and its matching closing tag at ${insertionPoint.container_closing?.line ?? "unknown"} must be preserved; this is a read-only insertion plan.${importHint}`,
  };
}

export interface ReactUIInsertionApplyResult extends Omit<ReactUIInsertionPlan, "status"> {
  status: ReactUIInsertionPlan["status"] | "invalid_edited_jsx" | "large_target_requires_confirmation";
  applied: boolean;
  edited_file: string | null;
  post_diagnostics: ReactUIInsertionPlan["diagnostics"];
}

export function applyReactUIInsertion(
  workspaceDir: string,
  targetComponent: string,
  query: string,
  snippet: string,
  limit = 5,
  confirmLargeTarget = false,
): ReactUIInsertionApplyResult {
  const plan = planReactUIInsertion(workspaceDir, targetComponent, query, limit);
  if (plan.status !== "ready" || !plan.insertion_point) {
    return {
      ...plan,
      applied: false,
      edited_file: null,
      post_diagnostics: [],
    };
  }
  if (plan.target_size?.is_large && !confirmLargeTarget) {
    return {
      ...plan,
      status: "large_target_requires_confirmation",
      applied: false,
      edited_file: null,
      post_diagnostics: [],
    };
  }

  const point = plan.insertion_point;
  const targetPath = path.join(path.resolve(workspaceDir), point.file);
  const original = fs.readFileSync(targetPath, "utf-8");
  const lines = original.split(/\r?\n/);
  const targetIdx = point.line - 1;
  if (targetIdx < 0 || targetIdx >= lines.length) {
    return {
      ...plan,
      applied: false,
      edited_file: null,
      post_diagnostics: [],
      summary: `Insertion line ${point.line} is out of bounds for ${point.file}.`,
    };
  }

  const targetLine = lines[targetIdx] ?? "";
  const colIdx = Math.max(0, Math.min(targetLine.length, point.column - 1));
  const indentMatch = targetLine.match(/^(\s*)/);
  const indent = indentMatch ? indentMatch[1] : "";
  const before = targetLine.slice(0, colIdx);
  const after = targetLine.slice(colIdx);

  const insertedLineCount = before.trim() === "" ? snippet.split(/\r?\n/).length : 1;
  if (before.trim() === "") {
    const snippetLines = snippet.split(/\r?\n/).map((l) => (l.trim() ? `${indent}${l}` : l));
    lines.splice(targetIdx, 1, ...snippetLines, `${indent}${after}`);
  } else {
    lines[targetIdx] = `${before}${snippet}${after}`;
  }

  const edited = lines.join("\n");
  const syntaxFile = ts.createSourceFile(targetPath, edited, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const postDiagnostics = (ts.transpileModule(edited, {
    fileName: targetPath,
    compilerOptions: {
      jsx: ts.JsxEmit.Preserve,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
    reportDiagnostics: true,
  }).diagnostics ?? [])
    .filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error)
    .map((diagnostic) => {
      const location = diagnostic.start === undefined
        ? { line: 1, character: 0 }
        : syntaxFile.getLineAndCharacterOfPosition(diagnostic.start);
      return {
        code: diagnostic.code,
        message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
        line: location.line + 1,
        column: location.character + 1,
      };
    });

  if (postDiagnostics.length > 0) {
    return {
      ...plan,
      status: "invalid_edited_jsx",
      applied: false,
      edited_file: null,
      post_diagnostics: postDiagnostics,
      summary: `Refused to write ${point.file}: inserting the snippet produced ${postDiagnostics.length} TypeScript/JSX syntax error(s).`,
    };
  }

  fs.writeFileSync(targetPath, edited, "utf-8");
  const ctxStart = Math.max(0, targetIdx - 2);
  const ctxEnd = Math.min(lines.length - 1, targetIdx + insertedLineCount + 1);
  const postContext: string[] = [];
  for (let i = ctxStart; i <= ctxEnd; i++) {
    const isInserted = i >= targetIdx && i < targetIdx + insertedLineCount;
    postContext.push(`${i + 1}${isInserted ? " [INSERTED]" : ""}: ${lines[i] ?? ""}`);
  }

  return {
    ...plan,
    applied: true,
    edited_file: point.file,
    context: postContext,
    post_diagnostics: [],
    summary: `Inserted snippet into ${point.file} at ${point.line}:${point.column} (before <${point.insert_before}> inside <${point.container}>) and verified 0 TSX syntax errors.`,
  };
}

export function renderReactMapMarkdown(report: ReactMapReport): string {
  const lines = [
    "# React UI Map",
    "",
    `- Files indexed: ${report.indexed_files}`,
    `- Components indexed: ${report.indexed_components}`,
    `- Pages detected: ${report.pages.length}`,
    "",
    "## Pages",
    "",
  ];
  if (report.pages.length === 0) lines.push("_No page roots detected._", "");
  for (const page of report.pages) {
    lines.push(`### \`${page.route}\` — \`${page.component}\``, "", `Source: \`${page.file}\``, "");
    if (page.wrappers.length > 0) {
      lines.push(`Wrapped by: ${page.wrappers.map((component) => `\`${component.name}\` (${component.file}:${component.line})`).join(", ")}`, "");
    }
    for (const component of page.components) {
      lines.push(`- \`${component.name}\` — \`${component.file}:${component.line}\``);
    }
    lines.push("");
  }
  lines.push("## Shared components", "");
  if (report.shared_components.length === 0) lines.push("_No components are shared across multiple detected pages._", "");
  for (const component of report.shared_components) {
    lines.push(
      `- \`${component.name}\` — \`${component.file}:${component.line}\` (used by ${component.page_count}: ${component.pages.map((page) => `\`${page}\``).join(", ")})`,
    );
  }
  lines.push("", "## Component lookup", "");
  for (const component of report.component_details) {
    const selectors = component.selectors
      .map((selector) => `\`${selector.attribute}=${JSON.stringify(selector.value)}\``)
      .join(", ");
    const routes = component.routes.length > 0 ? component.routes.map((route) => `\`${route}\``).join(", ") : "_unmapped_";
    const searchTerms = component.search_terms.length > 0
      ? component.search_terms.map((term) => `\`${term}\``).join(", ")
      : "_none_";
    const usedBy = component.used_by.length > 0
      ? component.used_by.map((parent) => `\`${parent.name}\``).join(", ")
      : "_none_";
    lines.push(
      `- \`${component.name}\` — \`${component.file}:${component.line}\`; routes: ${routes}; used by: ${usedBy}; search terms: ${searchTerms}; selectors: ${selectors || "_none_"}`,
    );
  }
  if (report.notes.length > 0) {
    lines.push("", "## Notes", "", ...report.notes.map((note) => `- ${note}`));
  }
  return lines.join("\n");
}

export function writeReactMap(workspaceDir: string, outputPath: string): string {
  const report = analyzeReactMap(workspaceDir);
  const outPath = path.resolve(workspaceDir, outputPath);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, renderReactMapMarkdown(report) + "\n", "utf-8");
  return outPath;
}
