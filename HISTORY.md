# History of `tsjig`

## Phase 1 — Faithful TypeScript / React / Vite Sibling of `gojig`
Born directly from `gojig` to prove that the neuro-symbolic deterministic harness pattern transfers cleanly outside Go:
- Built in strict TypeScript using the official `typescript` Compiler API (zero heavy runtime dependencies).
- Replicated the full 4-phase harness: AST Impact Plan & Kahn DAG, Contract-First OpenAPI/Zod + AsyncAPI/MQTT auditing, `.tsjig/rules.json` + Shrinking Baseline + Convention Mining, Reverse-MCP Living Antora Docs (with `[glossary]`, `rules.adoc`, `.tsjig/repo-map.md`, and non-destructive `--doc-module`), Unified Code+Docs BM25 Search, Human Workbench Brief, Verified PR Gate, and Double-Lock contract tests.
- Validated across 3 React/TS sandboxes (`01_task_ui`, `02_openapi_zod_client`, `03_mqtt_saga_dashboard`) and smoke-tested read-only against a real 218-file production React 19 + Vite + OpenAPI + Zod + MQTT frontend (`vericool/frontend`).
