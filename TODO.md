# TODO — tsjig Roadmap

fix release
https://github.com/equilibristofgo/tsjig/actions/runs/51090166754/job/157757791109


## Global Improvements
- [ ] **Auto-imports in `ts_apply_react_ui_insertion`**: detect components used in `snippet` that appear in `recommended_imports` and automatically insert missing `import` statements at the top of the target file before TSX validation.
- [ ] **Incremental `analyzeReactMap` cache in `TsjigMCPServer`**: keep `ReactMapReport` in memory across MCP calls and invalidate only files whose `mtime` changed, making `ts_search_react_ui`, `ts_plan_react_ui_insertion`, and `ts_find_cross_page_jsx` near-instant on large repos.
- [ ] **`gojig` ↔ `tsjig` contract bridge**: cross-repo check comparing OpenAPI endpoints and AsyncAPI MQTT topics exported by `gojig` against calls/subscriptions detected by `tsjig` before `ts_prepare_pr`.
