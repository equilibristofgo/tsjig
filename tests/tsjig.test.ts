import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { auditContracts, generateContracts } from "../src/agent/contracts_audit.js";
import { renderAntoraDocs, writeReactMapAntoraDocs } from "../src/agent/doc_antora.js";
import { commitDocSlice, nextDocSlice, scanWorkspaceDocSlices } from "../src/agent/doc_interview.js";
import { defaultGuardrailRegistry, defaultToolCatalog, defaultWorkflowPlaybooks } from "../src/agent/explain.js";
import { generateHumanBrief } from "../src/agent/human.js";
import { analyzeHTMLTagMap, renderHTMLTagMapMarkdown, searchHTMLUI } from "../src/agent/html_tag_map.js";
import { initWorkspace, resolveWorkspacePath } from "../src/agent/init_workspace.js";
import { prepareVerifiedPR } from "../src/agent/pr_prep.js";
import { analyzeReactMap, planReactUIInsertion, renderReactMapMarkdown, searchReactUI } from "../src/agent/react_map.js";
import { searchRelativeCode } from "../src/agent/relative_search.js";
import { applyShrinkingBaseline, evaluateWorkspaceRules, mineConventions, snapshotBaseline } from "../src/agent/rules_engine.js";
import { walkWorkspaceTSFiles } from "../src/agent/ast_inspector.js";
import { CLI_FLAG_GROUPS, formatCLIUsage } from "../src/cli/main.js";
import { getMCPToolDefinitions, TsjigMCPServer } from "../src/mcp/server.js";

// ==================== DOUBLE LOCK TESTS ====================

test("Double Lock: MCP tools/list matches DefaultToolCatalog 1-to-1", () => {
  const mcpNames = getMCPToolDefinitions().map((t) => t.name).sort();
  const catalogNames = defaultToolCatalog().map((t) => t.name).sort();
  assert.deepEqual(mcpNames, catalogNames, "MCP tools/list and defaultToolCatalog() must stay in strict 1-to-1 parity");

  const srv = new TsjigMCPServer(process.cwd(), undefined, "all");
  const resp = srv.handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const tools = (resp?.result as { tools: Array<{ name: string }> }).tools;
  assert.equal(tools.length, catalogNames.length);
});

test("Double Lock: Guardrail registry and workflow playbooks are self-consistent", () => {
  for (const g of defaultGuardrailRegistry()) {
    assert.ok(g.category.trim().length > 0, `guardrail ${g.id} missing category`);
    assert.ok(g.flow_label.trim().length > 0, `guardrail ${g.id} missing flow_label`);
    assert.ok(g.explanation.trim().length > 10, `guardrail ${g.id} missing explanation`);
  }
  for (const w of defaultWorkflowPlaybooks()) {
    assert.ok(w.cli_example.trim().length > 0, `playbook ${w.id} missing cli_example`);
    assert.ok(w.mcp_example.trim().length > 0, `playbook ${w.id} missing mcp_example`);
  }
});

test("Init expands a tilde workspace path instead of creating it under a literal ~ directory", () => {
  assert.equal(
    resolveWorkspacePath("~/workspace/example"),
    path.join(os.homedir(), "workspace", "example"),
  );
  assert.equal(resolveWorkspacePath("~"), os.homedir());
});

test("Double Lock: CLI help documents all flag groups", () => {
  const help = formatCLIUsage();
  for (const grp of CLI_FLAG_GROUPS) {
    assert.ok(help.includes(grp.title), `missing group ${grp.title}`);
    for (const f of grp.flags) {
      assert.ok(help.includes(f.name), `missing flag ${f.name} in --help`);
    }
  }
});

// ==================== CORE ENGINE TESTS ====================

test("AST Interview, Dead-Symbol Check, Glossary, Non-Destructive Antora & Unified Search", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsjig-test-"));
  fs.mkdirSync(path.join(dir, "src", "api"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src", "hooks"), { recursive: true });

  fs.writeFileSync(
    path.join(dir, "src", "api", "orders.ts"),
    `import { z } from "zod";
/** OrderSchema validates order payloads at runtime. */
export const OrderSchema = z.object({ id: z.string(), status: z.string() });
export interface Order { id: string; status: string; }
export async function fetchOrder(id: string): Promise<Order> {
  const res = await fetch(\`/orders/\${id}\`);
  return OrderSchema.parse(await res.json());
}
`,
  );

  fs.writeFileSync(
    path.join(dir, "src", "hooks", "useOrder.ts"),
    `import { fetchOrder, Order } from "../api/orders";
/** useOrder loads an order by id. */
export function useOrder(id: string): Promise<Order> {
  return fetchOrder(id);
}
`,
  );

  // 1. Topological leaf-to-root order: src/api comes before src/hooks!
  const first = nextDocSlice(dir);
  assert.equal(first.status, "interview_ready");
  assert.equal(first.slice?.slice_id, "mod:src/api");
  assert.equal(first.slice?.remaining, 1);

  // 2. Dead-symbol check rejects hallucinated symbol
  assert.throws(
    () =>
      commitDocSlice(dir, {
        slice_id: "mod:src/api",
        ast_hash: first.slice!.ast_hash,
        summary: "Calls `GhostFunction()` to cancel orders.",
      }),
    /GhostFunction/,
  );

  // 3. Valid commit with glossary term succeeds
  commitDocSlice(dir, {
    slice_id: "mod:src/api",
    ast_hash: first.slice!.ast_hash,
    summary: "Typed API client (`fetchOrder`) validating `Order` payloads via `OrderSchema`.",
    glossary: { "Order Payload": "Runtime-validated Order object parsed through Zod." },
  });

  // 4. Next slice is src/hooks and inherits Order / fetchOrder symbols from src/api
  const second = nextDocSlice(dir);
  assert.equal(second.slice?.slice_id, "mod:src/hooks");
  commitDocSlice(dir, {
    slice_id: "mod:src/hooks",
    ast_hash: second.slice!.ast_hash,
    summary: "Custom hook `useOrder` delegating to `fetchOrder` for `Order` retrieval.",
  });
  assert.equal(nextDocSlice(dir).status, "up_to_date");

  // 5. Unified search finds both code symbols and living-doc/glossary entries
  const search = searchRelativeCode(dir, "Order Payload runtime validated", "", 5);
  assert.ok(search.indexed_doc_chunks >= 3);
  assert.ok(search.matches.some((m) => m.chunk.type === "glossary" || m.chunk.type === "living_doc"));

  // 6. Non-destructive Antora module (--doc-module=tech) preserves ROOT/pages/index.adoc
  const rootIdx = path.join(dir, "docs", "modules", "ROOT", "pages", "index.adoc");
  fs.writeFileSync(rootIdx, "= Handcrafted Product Docs\n\nKeep me intact!\n");
  const antoraYml = path.join(dir, "docs", "antora.yml");
  const existingAntora = fs.readFileSync(antoraYml, "utf-8");
  assert.ok(existingAntora.includes("modules/ROOT/nav.adoc"));
  fs.mkdirSync(path.join(dir, "docs", "tutorials"), { recursive: true });
  fs.writeFileSync(path.join(dir, "docs", "tutorials", "guide.md"), "# Existing Tutorial\n");
  fs.writeFileSync(path.join(dir, "docs", "tutorials", "lesson.mp4"), "video placeholder");
  renderAntoraDocs(dir, { outDir: "docs", moduleName: "tech" });
  assert.equal(fs.readFileSync(rootIdx, "utf-8"), "= Handcrafted Product Docs\n\nKeep me intact!\n");
  assert.equal(fs.readFileSync(antoraYml, "utf-8"), existingAntora);
  assert.ok(fs.existsSync(path.join(dir, "docs", "modules", "tech", "pages", "glossary.adoc")));
  const nav = fs.readFileSync(path.join(dir, "docs", "modules", "tech", "nav.adoc"), "utf-8");
  assert.ok(nav.includes("existing-documentation.adoc"));
  const references = fs.readFileSync(path.join(dir, "docs", "modules", "tech", "pages", "existing-documentation.adoc"), "utf-8");
  assert.ok(references.includes("docs/tutorials/guide.md"));
  assert.ok(references.includes("docs/tutorials/lesson.mp4"));
});

test("Living docs inspect JavaScript, HTML, and CSS modules and their local dependencies", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsjig-web-docs-"));
  fs.mkdirSync(path.join(dir, "src", "pages"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src", "scripts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src", "styles"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src", "styles", "tokens"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "src", "pages", "home.html"),
    `<!doctype html><html><head><title>Home</title><link rel="stylesheet" href="../styles/site.css"><style>.inline { color: blue; }</style></head><body><main id="app" class="page shell"><h1>Welcome</h1><script src="../scripts/home.js"></script><script>window.ready = true;</script></main></body></html>`,
  );
  fs.writeFileSync(
    path.join(dir, "src", "scripts", "home.js"),
    `function initializeHome() { return fetch("/api/items"); }\ninitializeHome();\n`,
  );
  fs.writeFileSync(
    path.join(dir, "src", "styles", "site.css"),
    `@import "./tokens/tokens.css";\nbody, .page { color: red; }\n@media (max-width: 600px) { .shell { display: block; } }\n`,
  );
  fs.writeFileSync(path.join(dir, "src", "styles", "tokens", "tokens.css"), `:root { --brand-color: red; }\n`);

  const slices = scanWorkspaceDocSlices(dir);
  const page = slices.find((slice) => slice.rel_dir === "src/pages");
  const script = slices.find((slice) => slice.rel_dir === "src/scripts");
  const styles = slices.find((slice) => slice.rel_dir === "src/styles");
  assert.ok(page);
  assert.ok(script);
  assert.ok(styles);
  assert.ok(page.files.includes("home.html"));
  assert.ok(page.traits?.some((trait) => trait.category === "markup" && trait.evidence?.includes("app")));
  assert.ok(page.traits?.some((trait) => trait.category === "vanilla_js" && trait.summary.includes("inline scripts")));
  assert.ok(page.traits?.some((trait) => trait.category === "styles" && trait.evidence?.includes(".inline")));
  assert.ok(page.questions.some((question) => question.id === "html_pages"));
  assert.deepEqual(page.internal_deps, ["src/scripts", "src/styles"]);
  assert.ok(script.exported_symbols.some((symbol) => symbol.name === "initializeHome"));
  assert.ok(script.traits?.some((trait) => trait.category === "vanilla_js"));
  assert.ok(styles.traits?.some((trait) => trait.category === "styles" && trait.evidence?.includes("max-width")));
  assert.ok(styles.internal_deps?.includes("src/styles/tokens"));
  const tokens = slices.find((slice) => slice.rel_dir === "src/styles/tokens");
  assert.ok(tokens);
  assert.ok(slices.indexOf(tokens) < slices.indexOf(styles));
  assert.ok(slices.indexOf(script) < slices.indexOf(page));
  assert.ok(slices.indexOf(styles) < slices.indexOf(page));

  renderAntoraDocs(dir);
  const mapPage = fs.readFileSync(path.join(dir, "docs", "modules", "ROOT", "pages", "html-tag-map.adoc"), "utf-8");
  const nav = fs.readFileSync(path.join(dir, "docs", "modules", "ROOT", "nav.adoc"), "utf-8");
  assert.ok(mapPage.includes("Vanilla HTML Tag & Template Map"));
  assert.ok(mapPage.includes("<main>"));
  assert.ok(mapPage.includes(".inline"));
  assert.ok(mapPage.includes("[source,mermaid]"));
  assert.ok(mapPage.includes("flowchart TD"));
  assert.match(mapPage, /n\d+ --> n\d+/);
  assert.ok(nav.includes("html-tag-map.adoc"));
});

test("Vanilla HTML map indexes page and template tag trees and searches reusable examples", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsjig-html-tag-map-"));
  fs.mkdirSync(path.join(dir, "src", "styles"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src", "public", "css"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src", "components"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "src", "index.html"),
    `<!doctype html>
<html>
  <head>
    <title>Recipe browser</title>
    <link rel="stylesheet" href="styles/site.css">
    <link rel="stylesheet" href="/src/styles/site.css">
    <link rel="stylesheet" href="/css/public.css">
  </head>
  <body>
    <main id="app" class="page shell">
      <app-menu data-mode="compact" current-page="home"></app-menu>
      <button class="action primary" aria-label="Save changes">Save</button>
      <template id="recipe-card">
        <article class="card">
          <h2>Recipe</h2>
          <button class="recipe-button">Add recipe</button>
        </article>
      </template>
    </main>
    <script src="scripts/home.js"></script>
  </body>
</html>`,
  );
  fs.writeFileSync(path.join(dir, "src", "styles", "site.css"), ".card { display: block; }\n.recipe-button:hover { color: red; }\n");
  fs.writeFileSync(path.join(dir, "src", "public", "css", "public.css"), ".public-css { color: blue; }\n");
  fs.writeFileSync(path.join(dir, "src", "components", "app-menu.js"), "class AppMenu extends HTMLElement {}\ncustomElements.define('app-menu', AppMenu);\n");

  const report = analyzeHTMLTagMap(dir);
  const markdownMap = renderHTMLTagMapMarkdown(report);
  assert.equal(report.indexed_pages, 1);
  assert.equal(report.indexed_templates, 1);
  const page = report.surfaces.find((surface) => surface.kind === "page");
  const template = report.surfaces.find((surface) => surface.kind === "template");
  assert.ok(page);
  assert.ok(template);
  assert.ok(markdownMap.includes("```mermaid\nflowchart TD"));
  assert.match(markdownMap, /n\d+ --> n\d+/);
  assert.equal(page.title, "Recipe browser");
  assert.ok(page.tags.includes("app-menu"));
  assert.ok(page.scripts.includes("scripts/home.js"));
  assert.ok(page.stylesheets.includes("/src/styles/site.css"));
  assert.ok(page.css_selectors.includes(".recipe-button:hover"));
  assert.ok(page.css_selectors.includes(".public-css"));
  assert.equal(page.custom_elements[0]?.file, "src/components/app-menu.js");
  assert.equal(page.custom_elements[0]?.line, 2);
  assert.ok(page.outline.some((node) => (
    node.tag === "main" &&
    node.children.some((child) => child.tag === "app-menu" && child.attributes.includes('current-page="home"'))
  )));
  assert.ok(page.outline.some((node) => (
    node.tag === "main" &&
    node.children.some((child) => child.tag === "template" && child.attributes.includes('id="recipe-card"'))
  )));
  assert.ok(!page.outline.some((node) => node.tag === "article"));
  assert.equal(template.name, "template#recipe-card");
  assert.ok(template.outline.some((node) => node.tag === "article"));

  const results = searchHTMLUI(dir, "recipe-button");
  assert.equal(results.matches[0]?.kind, "template");
  assert.equal(results.matches[0]?.name, "template#recipe-card");
  assert.ok(results.matches[0]?.matched_fields.includes("classes"));
  assert.ok(searchHTMLUI(dir, "app-menu").matches.some((match) => match.file === "src/index.html"));
  assert.equal(searchHTMLUI(dir, "app-menu").matches[0]?.custom_elements[0]?.class_name, "AppMenu");
  assert.throws(() => searchHTMLUI(dir, "   "), /at least one searchable word/);
  const mcpResponse = new TsjigMCPServer(dir).handleRequest({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "ts_search_html_ui", arguments: { query: "recipe-button" } },
  });
  const mcpResult = mcpResponse?.result as { content: Array<{ text: string }>; isError: boolean };
  assert.equal(mcpResult.isError, false);
  assert.equal(JSON.parse(mcpResult.content[0].text).matches[0].kind, "template");
});

test("TypeScript walker excludes HTML and CSS from TS-only analyzers", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsjig-ts-walker-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const app = true;\n");
  fs.writeFileSync(path.join(dir, "src", "page.html"), "<main></main>\n");
  fs.writeFileSync(path.join(dir, "src", "site.css"), "main { display: block; }\n");
  const files = [...walkWorkspaceTSFiles(dir).values()].flat().map((file) => path.basename(file));
  assert.deepEqual(files, ["app.ts"]);
});

test("React UI Map resolves file routes, React Router entries, barrels, and shared components", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsjig-react-map-"));
  fs.mkdirSync(path.join(dir, "src", "app", "one"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src", "app", "two"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src", "components"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src", "views"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ dependencies: { next: "15.0.0" } }));
  fs.writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({ files: [], references: [{ path: "./tsconfig.app.json" }] }));
  fs.writeFileSync(
    path.join(dir, "tsconfig.app.json"),
    JSON.stringify({
      compilerOptions: { jsx: "preserve", moduleResolution: "bundler", paths: { "@/*": ["src/*"] } },
      include: ["src"],
    }),
  );
  fs.writeFileSync(
    path.join(dir, "src", "components", "SharedNav.tsx"),
    `import MenuControl from "@/components/MenuControl";
export const SharedNav = ({ active }: { active: string }) => (
  <nav id="primary-nav" data-testid="shared-nav" aria-label="Primary navigation">
    {/* Botón menú hamburguesa flotante */}
    <Menu className="menu-icon" />
    <button id={\`menu-\${active}\`} title="Open menu" />
    <MenuControl />
  </nav>
);
`,
  );
  fs.writeFileSync(path.join(dir, "src", "components", "MenuControl.tsx"), 'export default function MenuControl() { return <button id="shared-menu" />; }\n');
  fs.writeFileSync(path.join(dir, "src", "components", "AppShell.tsx"), 'import { SharedNav } from "./SharedNav"; export const AppShell = () => <header><SharedNav /></header>;\n');
  fs.writeFileSync(path.join(dir, "src", "components", "index.ts"), 'export { SharedNav } from "./SharedNav"; export { AppShell } from "./AppShell";\n');
  const repeatedElements = Array.from({ length: 125 }, (_, index) => `<span data-testid="item-${index}" />`).join("");
  fs.writeFileSync(
    path.join(dir, "src", "app", "one", "page.tsx"),
    `import { AppShell } from "@/components"; export default function OnePage() { return <main id="route-main"><AppShell />${repeatedElements}</main>; }\n`,
  );
  fs.writeFileSync(
    path.join(dir, "src", "app", "two", "page.tsx"),
    'import { AppShell } from "@/components"; export default function TwoPage() { return <AppShell />; }\n',
  );
  fs.writeFileSync(
    path.join(dir, "src", "views", "Settings.tsx"),
    'import { AppShell } from "../components"; export function SettingsPage() { return <AppShell />; }\n',
  );
  fs.writeFileSync(
    path.join(dir, "src", "router.tsx"),
    'import { Route } from "react-router"; import { SettingsPage } from "./views/Settings"; import { AuthProvider } from "./views/AuthProvider"; export const Routes = () => <AuthProvider><Route path="/settings" element={<SettingsPage />} /></AuthProvider>;\n',
  );
  fs.writeFileSync(
    path.join(dir, "src", "views", "AuthProvider.tsx"),
    "export function AuthProvider({ children }: { children: unknown }) { return <>{children}</>; }\n",
  );

  const report = analyzeReactMap(dir);
  assert.deepEqual(report.pages.map((page) => page.route), ["/one", "/settings", "/two"]);
  assert.deepEqual(report.pages.find((page) => page.route === "/settings")?.wrappers.map((wrapper) => wrapper.name), ["AuthProvider"]);
  const sharedNav = report.shared_components.find((component) => component.name === "SharedNav");
  assert.ok(sharedNav);
  assert.equal(sharedNav.page_count, 3);
  assert.equal(report.shared_components.find((component) => component.name === "AppShell")?.page_count, 3);
  assert.ok(report.component_edges.some((edge) => edge.parent.name === "AppShell" && edge.child.name === "SharedNav"));
  assert.ok(report.component_edges.some((edge) => edge.parent.name === "SharedNav" && edge.child.name === "MenuControl"));
  assert.equal(report.component_details.find((component) => component.name === "MenuControl")?.routes.length, 3);
  assert.match(renderReactMapMarkdown(report), /SharedNav.*used by: `AppShell`/);
  assert.match(renderReactMapMarkdown(report), /Botón menú hamburguesa flotante/);
  const sharedNavDetail = report.component_details.find((component) => component.name === "SharedNav");
  assert.ok(sharedNavDetail);
  assert.deepEqual(sharedNavDetail.routes, ["/one", "/settings", "/two"]);
  assert.ok(sharedNavDetail.selectors.some((selector) => selector.attribute === "id" && selector.value === "primary-nav"));
  assert.ok(sharedNavDetail.selectors.some((selector) => selector.attribute === "data-testid" && selector.value === "shared-nav"));
  assert.ok(sharedNavDetail.selectors.some((selector) => selector.attribute === "id" && selector.value.includes("active")));
  assert.equal(sharedNavDetail.jsx_tree[0]?.name, "nav");
  assert.equal(sharedNavDetail.jsx_tree[0]?.children[0]?.name, "Menu");
  assert.equal(sharedNavDetail.jsx_tree[0]?.children[1]?.name, "button");
  assert.ok(sharedNavDetail.search_terms.includes("Botón menú hamburguesa flotante"));
  assert.ok(sharedNavDetail.search_terms.includes("Menu"));
  assert.deepEqual(sharedNavDetail.used_by.map((parent) => parent.name), ["AppShell"]);
  const uiSearch = searchReactUI(dir, "menú hamburguesa", 5);
  const uiMatch = uiSearch.matches.find((match) => match.component.name === "SharedNav");
  assert.ok(uiMatch);
  assert.deepEqual(uiMatch.routes, ["/one", "/settings", "/two"]);
  assert.ok(uiMatch.matched_terms.includes("menu"));
  assert.ok(uiMatch.matched_terms.includes("hamburguesa"));
  assert.ok(uiMatch.neighbors.some((neighbor) => neighbor.relation === "used_by" && neighbor.component.name === "AppShell"));
  assert.ok(uiMatch.neighbors.some((neighbor) => neighbor.relation === "contains" && neighbor.component.name === "MenuControl"));
  assert.match(uiSearch.summary, /direct parent\/child components/);
  assert.match(uiSearch.analysis, /^Analysis: start at /);
  assert.match(uiSearch.analysis, /Analysis: start at SharedNav \(src\/components\/SharedNav\.tsx:\d+\)/);
  assert.match(uiSearch.analysis, /routes: \/one, \/settings, \/two/);
  assert.match(uiSearch.analysis, /parents: AppShell \(src\/components\/AppShell\.tsx:\d+\)/);
  assert.match(uiSearch.analysis, /children: MenuControl \(src\/components\/MenuControl\.tsx:\d+\)/);
  assert.equal("insertion_point" in uiMatch, false, "ordinary UI search should not imply an insertion intent");
  assert.doesNotMatch(uiSearch.analysis, /candidate insertion/);
  const insertionPlan = planReactUIInsertion(dir, "SharedNav", "menú hamburguesa", 5);
  assert.equal(insertionPlan.status, "ready");
  assert.equal(insertionPlan.target?.name, "SharedNav");
  assert.equal(insertionPlan.insertion_point?.container, "nav");
  assert.equal(insertionPlan.insertion_point?.insert_before, "Menu");
  assert.equal(insertionPlan.insertion_point?.file, "src/components/SharedNav.tsx");
  assert.ok((insertionPlan.insertion_point?.line ?? 0) > 0);
  assert.ok((insertionPlan.insertion_point?.column ?? 0) > 0);
  assert.ok(insertionPlan.insertion_point?.container_opening.line);
  assert.ok(insertionPlan.insertion_point?.container_closing?.line);
  assert.ok(insertionPlan.insertion_point!.container_opening.line <= insertionPlan.insertion_point!.line);
  assert.ok(insertionPlan.insertion_point!.container_closing!.line > insertionPlan.insertion_point!.line);
  assert.ok(insertionPlan.context.some((line) => line.includes("[INSERT HERE]")));
  assert.ok(insertionPlan.context.some((line) => line.includes("CONTAINER OPENS")));
  assert.ok(insertionPlan.context.some((line) => line.includes("CONTAINER CLOSES")));
  assert.ok(insertionPlan.related_matches.some((match) => match.component.name === "SharedNav"));

  const insertionResponse = new TsjigMCPServer(dir).handleRequest({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "ts_plan_react_ui_insertion",
      arguments: { target_component: "SharedNav", query: "menú hamburguesa" },
    },
  });
  const insertionCallResult = insertionResponse?.result as { content: Array<{ text: string }>; isError: boolean };
  assert.equal(insertionCallResult.isError, false);
  assert.equal(JSON.parse(insertionCallResult.content[0].text).status, "ready");

  const unknownTarget = planReactUIInsertion(dir, "Shared", "menú hamburguesa");
  assert.equal(unknownTarget.status, "target_not_found");
  assert.ok(unknownTarget.target_candidates.some((candidate) => candidate.name === "SharedNav"));
  const crossLanguageSearch = searchReactUI(dir, "hamburger menu", 5);
  assert.ok(crossLanguageSearch.matches.some((match) => match.component.name === "SharedNav"));

  const curatedAntora = [
    "name: example-docs",
    "title: Example docs",
    "version: '1.0'",
    "start_page: ROOT:index.adoc",
    "nav:",
    "  - modules/ROOT/nav.adoc",
    "  - modules/tech-frontend/nav-reference.adoc",
    "",
  ].join("\n");
  fs.mkdirSync(path.join(dir, "docs"), { recursive: true });
  fs.writeFileSync(path.join(dir, "docs", "antora.yml"), curatedAntora);
  renderAntoraDocs(dir, { outDir: "docs", moduleName: "tech-frontend" });
  assert.equal(fs.readFileSync(path.join(dir, "docs", "antora.yml"), "utf-8"), curatedAntora);
  const mapPage = fs.readFileSync(path.join(dir, "docs", "modules", "tech-frontend", "pages", "react-ui-map.adoc"), "utf-8");
  assert.match(mapPage, /\[mermaid, opts=inline\]/);
  assert.match(mapPage, /src\/components\/SharedNav\.tsx/);
  assert.match(mapPage, /AuthProvider/);
  assert.match(mapPage, /classDef shared/);
  assert.match(mapPage, /c\d+ --> c\d+/);
  assert.equal([...mapPage.matchAll(/\[%collapsible\]/g)].length, report.pages.length * 2);
  assert.match(mapPage, /subgraph box\d+\["AppShell.*<br\/>src\/components\/AppShell\.tsx:/);
  assert.match(mapPage, /SharedNav<br\/>src\/components\/SharedNav\.tsx:/);
  assert.match(mapPage, /\.Entry component JSX\/HTML detail/);
  assert.match(mapPage, /&lt;main&gt; id=&quot;route-main&quot;/);
  assert.match(mapPage, /&lt;AppShell&gt; \[React component\]/);
  assert.match(mapPage, /html126\["&lt;span&gt; data-testid=&quot;item-124&quot;/);
  assert.match(mapPage, /xref:component-index\.adoc#component-sharednav-src-components-sharednav-tsx/);
  const componentIndex = fs.readFileSync(path.join(dir, "docs", "modules", "tech-frontend", "pages", "component-index.adoc"), "utf-8");
  assert.match(componentIndex, /primary-nav/);
  assert.match(componentIndex, /source comments/);
  assert.match(componentIndex, /data-testid="shared-nav"/);
  assert.match(componentIndex, /Primary navigation/);
  assert.match(componentIndex, /menu-\$\{active\}/);
  assert.match(componentIndex, /&lt;nav&gt;/);
  assert.match(componentIndex, /&lt;button&gt;/);
  assert.match(componentIndex, /Child components: .*component-menucontrol-src-components-menucontrol-tsx/);
  assert.match(componentIndex, /Search terms: .*Botón menú hamburguesa flotante.*Menu/);
  assert.match(componentIndex, /Used by: .*component-appshell-src-components-appshell-tsx/);
  assert.equal([...componentIndex.matchAll(/\[%collapsible\]/g)].length, report.component_details.length);
  assert.equal([...componentIndex.matchAll(/\[mermaid, opts=inline\]/g)].length, report.component_details.length);
  const nav = fs.readFileSync(path.join(dir, "docs", "modules", "tech-frontend", "nav.adoc"), "utf-8");
  assert.match(nav, /xref:react-ui-map\.adoc\[React UI Map\]/);
  assert.match(nav, /xref:component-index\.adoc\[React Component Index\]/);

  const targeted = writeReactMapAntoraDocs(dir, { outDir: "docs", moduleName: "tech-frontend" });
  assert.equal(fs.readFileSync(path.join(dir, "docs", "antora.yml"), "utf-8"), curatedAntora);
  assert.deepEqual(targeted, [
    "docs/modules/tech-frontend/pages/react-ui-map.adoc",
    "docs/modules/tech-frontend/pages/component-index.adoc",
  ]);
  fs.writeFileSync(
    path.join(dir, "src", "components", "BrokenNav.tsx"),
    "export function BrokenNav() { return <nav><div></nav>; }\n",
  );
  const brokenTarget = planReactUIInsertion(dir, "BrokenNav", "navigation");
  assert.equal(brokenTarget.status, "invalid_target_jsx");
  assert.equal(brokenTarget.insertion_point, null);
  assert.ok(brokenTarget.diagnostics.length > 0);
  assert.ok(brokenTarget.context.some((line) => line.includes("[SYNTAX ERROR at column")));
});

test("React UI Map does not mistake Vite src/pages modules for file-based routes", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsjig-vite-map-"));
  fs.mkdirSync(path.join(dir, "src", "pages"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ dependencies: { react: "19.0.0" } }));
  fs.writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { jsx: "preserve", moduleResolution: "bundler" } }));
  fs.writeFileSync(path.join(dir, "src", "pages", "Settings.tsx"), "export function SettingsPage() { return <main />; }\n");
  fs.writeFileSync(
    path.join(dir, "src", "router.tsx"),
    'import { Route } from "react-router-dom"; import { SettingsPage } from "./pages/Settings"; export const Routes = () => <Route path="/settings" element={<SettingsPage />} />;\n',
  );

  const report = analyzeReactMap(dir);
  assert.deepEqual(report.pages.map((page) => page.route), ["/settings"]);
});

test("Contracts Audit (OpenAPI + AsyncAPI MQTT + Secrets + XSS), Shrinking Baseline, Init & PR Gate", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsjig-audit-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "openapi.yaml"), "openapi: 3.1.0\npaths:\n  /health:\n    get: {}\n");
  fs.writeFileSync(path.join(dir, "asyncapi.yaml"), "asyncapi: 3.0.0\nchannels:\n  orders/created: {}\n");
  fs.writeFileSync(
    path.join(dir, "src", "bad.tsx"),
    `const api_key = "super_secret_frontend_token_123456";
export function Bad(x: any) {
  fetch("/undocumented");
  mqtt.publish("unknown/topic", "{}");
  console.log(api_key);
  return <div dangerouslySetInnerHTML={{ __html: String(x) }} />;
}
`,
  );

  // Audit catches route drift, topic drift, secret, XSS
  const audit = auditContracts(dir);
  assert.equal(audit.passed, false);
  const rules = new Set(audit.findings.map((f) => f.rule));
  assert.ok(rules.has("openapi_route_drift"));
  assert.ok(rules.has("asyncapi_topic_drift"));
  assert.ok(rules.has("hardcoded_hardcoded_secret_literal"));
  assert.ok(rules.has("react_xss_sink"));

  // Contract-first rulegen + convention mining + Shrinking Baseline
  const gen = generateContracts(dir, true);
  assert.equal(gen.rule_file, ".tsjig/rules.json");
  const mined = mineConventions(dir);
  assert.ok(mined.proposals.length >= 1);

  const snap = snapshotBaseline(dir);
  assert.ok(snap.count >= 2);
  const afterSnap = applyShrinkingBaseline(dir, evaluateWorkspaceRules(dir, true));
  assert.equal(afterSnap.newViolations.length, 0);
  assert.equal(afterSnap.suppressed, snap.count);

  // Init + Human Workbench Brief + PR Gate blocking on secret
  const pkgVersion = (JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf-8")) as { version: string }).version;
  const initRep = initWorkspace(dir);
  assert.ok(initRep.created_files.includes(".continue/mcpServers/tsjig.yaml"));
  assert.ok(!initRep.created_files.includes(".roo/mcp.json"));
  const continueConfig = fs.readFileSync(path.join(dir, ".continue", "mcpServers", "tsjig.yaml"), "utf-8");
  assert.ok(continueConfig.includes(`- ${JSON.stringify(path.resolve(dir))}`));
  assert.ok(continueConfig.includes("--serve-mcp"));
  assert.ok(continueConfig.includes('command: npx'));
  assert.ok(continueConfig.includes(`"tsjig@${pkgVersion}"`));
  const rooRep = initWorkspace(dir, { includeRoo: true });
  assert.ok(rooRep.created_files.includes(".roo/mcp.json"));
  assert.ok(rooRep.preserved_files.includes(".continue/mcpServers/tsjig.yaml"));
  const rooConfigPath = path.join(dir, ".roo", "mcp.json");
  const rooConfig = JSON.parse(fs.readFileSync(rooConfigPath, "utf-8")) as {
    mcpServers: { tsjig: { command: string; args: string[] } };
  };
  assert.equal(rooConfig.mcpServers.tsjig.command, "npx");
  assert.ok(rooConfig.mcpServers.tsjig.args.includes(`tsjig@${pkgVersion}`));
  const rooConfigBefore = fs.readFileSync(rooConfigPath, "utf-8");
  const repeatedInit = initWorkspace(dir, { includeRoo: true });
  assert.ok(repeatedInit.preserved_files.includes(".roo/mcp.json"));
  assert.equal(fs.readFileSync(rooConfigPath, "utf-8"), rooConfigBefore);
  const localDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsjig-local-init-"));
  initWorkspace(localDir, { cliScriptPath: "/checkout/tsjig/dist/src/cli/main.js", includeRoo: true });
  const localContinue = fs.readFileSync(path.join(localDir, ".continue", "mcpServers", "tsjig.yaml"), "utf-8");
  assert.ok(localContinue.includes("command: node"));
  assert.ok(localContinue.includes('"/checkout/tsjig/dist/src/cli/main.js"'));
  assert.ok(!localContinue.includes("npx"));
  const localRoo = JSON.parse(fs.readFileSync(path.join(localDir, ".roo", "mcp.json"), "utf-8")) as {
    mcpServers: { tsjig: { command: string; args: string[] } };
  };
  assert.equal(localRoo.mcpServers.tsjig.command, "node");
  assert.ok(localRoo.mcpServers.tsjig.args.includes("/checkout/tsjig/dist/src/cli/main.js"));
  const mcpLocalDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsjig-mcp-local-init-"));
  const mcpInit = new TsjigMCPServer(mcpLocalDir).handleRequest({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "ts_init_workspace", arguments: { use_local_cli: true } },
  });
  const mcpInitText = (mcpInit?.result as { content: Array<{ text: string }> }).content[0].text;
  assert.ok(mcpInitText.includes("created_files"));
  const mcpContinue = fs.readFileSync(path.join(mcpLocalDir, ".continue", "mcpServers", "tsjig.yaml"), "utf-8");
  assert.ok(mcpContinue.includes("command: node"));
  assert.ok(mcpContinue.includes("dist/src/cli/main.js"));
  fs.rmSync(localDir, { recursive: true, force: true });
  fs.rmSync(mcpLocalDir, { recursive: true, force: true });
  const brief = generateHumanBrief(dir, "Remove XSS in Bad");
  assert.ok(brief.markdown.includes("Human Workbench Context"));

  const pr = prepareVerifiedPR(dir, "fix: clean Bad");
  assert.equal(pr.ready_for_sign_off, false);
  assert.equal(pr.secrets_clean, false);
});
