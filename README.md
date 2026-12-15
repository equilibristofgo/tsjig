# `tsjig` — Deterministic Agent Harness & MCP Server for TypeScript / React / Vite

Sibling project of [`gojig`](../gojig), bringing the exact same **neuro-symbolic, zero-token-until-violated** engineering harness to **TypeScript, React 19, Vite, OpenAPI/Zod, AsyncAPI/MQTT, Vitest, and Playwright**.

## Core Capabilities (0 LLM Tokens)

- **TypeScript Compiler API AST Inspector & Module DAG**: parses `.ts`/`.tsx` modules without fragile regexes, classifies React components, custom `use*` hooks, Zod schemas, interfaces/types, routes, direct `fetch()` calls, MQTT channels, `any` escape hatches, XSS sinks, JSDoc coverage, and test gaps in topological leaf→root order.
- **React UI Map & Search (`--react-map` / `ts_react_map`, `--react-search` / `ts_search_react_ui`)**: maps detected Next.js file-based pages and React Router `<Route>` entries to their rendered component trees, then highlights components reused across pages. Search a UI concept in natural language to rank components by visible JSX text, source comments, selectors, component names, and routes; each match includes its routes and direct parent/child components. Search stays read-only discovery; use `ts_plan_react_ui_insertion` when you want a target-specific insertion plan. The map/index also records IDs, `data-testid` values, and accessible labels. It supports Next.js `app/` and `pages/` conventions plus `*Page`/`*Screen` fallbacks; dynamic runtime composition is reported as a static-analysis limitation.
- **React UI Insertion Planner (`ts_plan_react_ui_insertion`)**: combines a UI-pattern search with an exact target-component lookup and returns a JSX-AST insertion point (file, line, column), the enclosing container's opening and matching closing tag locations, and source context marked `[INSERT HERE]`. It refuses to suggest an insertion point if the target has TypeScript/JSX syntax errors and never edits files. Insertions should preserve the existing JSX subtree and its paired closing tags.
- **Antora React Map (`--react-map-antora` / `ts_react_map_antora`)**: adds a Mermaid overview, collapsible per-route component boxes, and a searchable component index with JSX/HTML outlines, selectors, direct usages, and search terms. Search the index for a UI label, icon component, or source comment to find the component and the routes where it appears, without regenerating the rest of an existing Antora component's documentation. Both Antora generators preserve an existing `antora.yml` (including curated `nav:` or `nav-reference` groupings), create it only when absent, and continue updating the module's own `nav.adoc`. `--doc-render` also includes both React pages automatically.
- **Architectural Rules + *Shrinking Baseline* + Convention Mining**:
  - `.tsjig/rules.json` prescriptive walls (`noDirectFetchOutsideApi`, `noAnyType`, `noDangerouslySetInnerHTML`, `noConsoleLogInProd`) with `Canonical example:` pointers.
  - `.tsjig/baseline.json` line-shift-resilient freezing of legacy debt that shrinks automatically as files are cleaned (`--baseline-snapshot`).
  - `--mine-conventions` (*"Git proposes, the human decides"*).
- **Contract-First OpenAPI + AsyncAPI/MQTT + Security Audit (`--audit`, `--generate-contracts`)**:
  - Detects `openapi.yaml` (including `../docs/openapi.yaml`), `asyncapi.yaml` (MQTT topics), hardcoded secrets, React XSS sinks (`dangerouslySetInnerHTML`), and JS bundle regressions.
  - Triggers `npm run generate-api` (OpenAPI + Zod) and installs `noDirectFetchOutsideApi` walls.
- **Reverse-MCP Living Antora Docs + `[glossary]` + Unified Search**:
  - `ts_doc_next_slice` / `ts_doc_commit_slice` with dead-symbol check, non-destructive `--doc-module=tech` (preserves existing `docs/antora.yml` and `modules/ROOT/`), `[glossary]` domain dictionary, Executable ADRs (`rules.adoc`), `.tsjig/repo-map.md`, and pure-TS BM25+trigram search (`ts_search_relative_code`) across both code and living docs.
- **Human Workbench Mode (`--human`) & Verified PR Gate (`--prepare-pr`)**:
  - `.tsjig_human_prompt.md` with clickable `file://` links to symbols, callers, rules, glossary, and test commands.
  - `ts_prepare_pr` enforces `tsc --noEmit`, ESLint, rules+baseline, unit tests, secret scan, and living-docs freshness (`stale_slices === 0`) with mandatory human sign-off.
- **Self-Introspection & Double Lock (`--explain`, `harness.html`)**:
  - **15 MCP tools**, **14 guardrails**, **6 playbooks**, locked by 1-to-1 contract tests (`npm test`).

## Quickstart on Any TypeScript / React Repo

```bash
npm install && npm test
node dist/src/cli/main.js --init --workspace /path/to/frontend
node dist/src/cli/main.js --explain --explain-format=html --explain-out=harness.html --workspace /path/to/frontend
node dist/src/cli/main.js --audit --workspace /path/to/frontend
node dist/src/cli/main.js --react-map --workspace /path/to/frontend
node dist/src/cli/main.js --react-search "menú hamburguesa" --workspace /path/to/frontend
node dist/src/cli/main.js --react-map-antora --workspace /path/to/frontend --doc-out ../docs --doc-module tech-frontend
node dist/src/cli/main.js --doc-render --doc-module=tech --workspace /path/to/frontend
```
