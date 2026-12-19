import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { applyReactUIInsertion, planReactUIInsertion, type ReactUIInsertionPoint } from "../src/agent/react_map.js";
import { findCrossPageJSXDuplicates } from "../src/agent/react_simplify.js";
import { TsjigMCPServer } from "../src/mcp/server.js";

function withTempWorkspace(files: Record<string, string>, fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsjig-insert-edit-"));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = path.join(dir, relPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, content, "utf-8");
    }
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Deterministic edit helper: inserts `snippet` at the exact 1-based (line, column)
 * returned by `planReactUIInsertion`, preserving the line's indentation.
 */
function applyInsertionAtPoint(source: string, point: ReactUIInsertionPoint, snippet: string): string {
  const lines = source.split(/\r?\n/);
  const targetIdx = point.line - 1;
  assert.ok(targetIdx >= 0 && targetIdx < lines.length, `Line ${point.line} out of bounds`);

  const targetLine = lines[targetIdx] ?? "";
  const colIdx = Math.max(0, Math.min(targetLine.length, point.column - 1));
  const indentMatch = targetLine.match(/^(\s*)/);
  const indent = indentMatch ? indentMatch[1] : "";

  const before = targetLine.slice(0, colIdx);
  const after = targetLine.slice(colIdx);

  // If the insertion column is right at the start of the JSX element (after indentation),
  // insert the snippet on its own line(s) with the same indentation.
  if (before.trim() === "") {
    const snippetLines = snippet.split(/\r?\n/).map((l) => (l.trim() ? `${indent}${l}` : l));
    lines.splice(targetIdx, 1, ...snippetLines, `${indent}${after}`);
  } else {
    lines[targetIdx] = `${before}${snippet}${after}`;
  }

  return lines.join("\n");
}

function assertValidTsx(fileName: string, source: string): void {
  const res = ts.transpileModule(source, {
    fileName,
    compilerOptions: {
      jsx: ts.JsxEmit.Preserve,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
    reportDiagnostics: true,
  });
  const errors = (res.diagnostics ?? []).filter((d) => d.category === ts.DiagnosticCategory.Error);
  assert.equal(
    errors.length,
    0,
    `Expected valid TSX in ${fileName}, got: ${errors.map((e) => ts.flattenDiagnosticMessageText(e.messageText, "\n")).join("; ")}`,
  );
}

test("Complex generic React component: plan insertion, apply deterministic edit, and re-validate", () => {
  const dashboardSource = `import React, { useCallback, useMemo, useState } from "react";
import { HamburgerMenu } from "../components/HamburgerMenu";

export interface TelemetryRow<T extends Record<string, unknown>> {
  id: string;
  label: string;
  payload: T;
}

export interface FleetShadowDashboardProps<T extends Record<string, unknown>> {
  title: string;
  rows: TelemetryRow<T>[];
  loading?: boolean;
  onSelect?: (row: TelemetryRow<T>) => void;
}

export function FleetShadowDashboard<T extends Record<string, unknown>>({
  title,
  rows,
  loading = false,
  onSelect,
}: FleetShadowDashboardProps<T>) {
  const [filter, setFilter] = useState<string>("");

  const visibleRows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q ? rows.filter((r) => r.label.toLowerCase().includes(q)) : rows;
  }, [rows, filter]);

  const handleClear = useCallback(() => setFilter(""), []);

  if (loading) {
    return (
      <div className="fleet-loading" data-testid="loading-state">
        <span>Loading telemetry...</span>
      </div>
    );
  }

  return (
    <section className="fleet-dashboard" aria-label={title}>
      <header className="fleet-header">
        <h1>{title}</h1>
        <input
          type="search"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter..."
        />
        <button type="button" onClick={handleClear}>Clear</button>
      </header>
      <ul className="fleet-list">
        {visibleRows.map((row) => (
          <li key={row.id}>
            <button type="button" onClick={() => onSelect?.(row)}>
              {row.label}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
`;

  const menuSource = `import React from "react";

export function HamburgerMenu({ onToggle }: { onToggle?: () => void }) {
  return (
    <button type="button" aria-label="Menú hamburguesa" onClick={onToggle}>
      ☰
    </button>
  );
}
`;

  withTempWorkspace(
    {
      "src/pages/FleetShadowDashboard.tsx": dashboardSource,
      "src/components/HamburgerMenu.tsx": menuSource,
    },
    (dir) => {
      // 1. Plan insertion
      const plan = planReactUIInsertion(dir, "FleetShadowDashboard", "menú hamburguesa", 5);
      assert.equal(plan.status, "ready");
      assert.ok(plan.insertion_point, "Expected an insertion_point");
      assert.ok(plan.related_matches.some((m) => m.component.name === "HamburgerMenu"));

      // 2. Apply deterministic edit at the planned (line, column)
      const targetPath = path.join(dir, plan.insertion_point.file);
      const original = fs.readFileSync(targetPath, "utf-8");
      const edited = applyInsertionAtPoint(
        original,
        plan.insertion_point,
        `<HamburgerMenu onToggle={() => console.log("toggle")} />`,
      );
      fs.writeFileSync(targetPath, edited, "utf-8");

      // 3. Validate syntax with TypeScript & re-run planReactUIInsertion
      assertValidTsx(targetPath, edited);

      const postPlan = planReactUIInsertion(dir, "FleetShadowDashboard", "menú hamburguesa", 5);
      assert.equal(postPlan.status, "ready");
      assert.equal(postPlan.diagnostics.length, 0);
      assert.equal(postPlan.insertion_point?.insert_before, "HamburgerMenu");
    },
  );
});

test("Refuses insertion when target JSX has syntax errors", () => {
  const brokenSource = `import React from "react";

export function BrokenPanel() {
  return (
    <div className="broken">
      <span>Unclosed span
    </div>
  );
}
`;

  withTempWorkspace({ "src/components/BrokenPanel.tsx": brokenSource }, (dir) => {
    const plan = planReactUIInsertion(dir, "BrokenPanel", "panel", 5);
    assert.equal(plan.status, "invalid_target_jsx");
    assert.equal(plan.insertion_point, null);
    assert.ok(plan.diagnostics.length > 0);
  });
});

test("applyReactUIInsertion writes valid edits and refuses broken snippets", () => {
  const validSource = `import React from "react";

export function SampleCard() {
  return (
    <div className="card">
      <h2>Title</h2>
    </div>
  );
}
`;

  withTempWorkspace({ "src/components/SampleCard.tsx": validSource }, (dir) => {
    const bad = applyReactUIInsertion(dir, "SampleCard", "card", `<span Unclosed`);
    assert.equal(bad.applied, false);
    assert.equal(bad.status, "invalid_edited_jsx");
    assert.ok(bad.post_diagnostics.length > 0);

    const good = applyReactUIInsertion(dir, "SampleCard", "card", `<button type="button">Menu</button>`);
    assert.equal(good.applied, true);
    assert.equal(good.status, "ready");
    assert.equal(good.edited_file, "src/components/SampleCard.tsx");
    assert.equal(good.post_diagnostics.length, 0);

    const updated = fs.readFileSync(path.join(dir, "src/components/SampleCard.tsx"), "utf-8");
    assert.ok(updated.includes(`<button type="button">Menu</button>`));
    assertValidTsx("SampleCard.tsx", updated);
  });
});

test("TsjigMCPServer phase routing filters tools/list and emits notifications/tools/list_changed", () => {
  const notifications: Array<{ jsonrpc: "2.0"; method: string }> = [];
  const srv = new TsjigMCPServer(process.cwd(), (n) => notifications.push(n), "design");

  const designList = srv.handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }) as {
    result: { tools: Array<{ name: string }> };
  };
  const designNames = designList.result.tools.map((t) => t.name);
  assert.ok(designNames.includes("ts_plan_react_ui_insertion"));
  assert.ok(!designNames.includes("ts_apply_react_ui_insertion"));

  const switchRes = srv.handleRequest({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "ts_set_phase", arguments: { phase: "build" } },
  }) as { result: { isError: boolean; content: Array<{ text: string }> } };
  assert.equal(switchRes.result.isError, false);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].method, "notifications/tools/list_changed");

  const buildList = srv.handleRequest({ jsonrpc: "2.0", id: 3, method: "tools/list" }) as {
    result: { tools: Array<{ name: string }> };
  };
  const buildNames = buildList.result.tools.map((t) => t.name);
  assert.ok(buildNames.includes("ts_apply_react_ui_insertion"));
  assert.ok(!buildNames.includes("ts_prepare_pr"));
});

test("findCrossPageJSXDuplicates detects shared JSX across pages and filters nested/opaque noise", () => {
  const pageA = `import React from "react";
export function PageA() {
  return (
    <section className="wrap">
      <div className="card">
        <h3>Title A</h3>
        <p>Desc A</p>
      </div>
    </section>
  );
}
`;
  const pageB = `import React from "react";
export function PageB() {
  return (
    <main className="wrap">
      <div className="card">
        <h3>Title B</h3>
        <p>Desc B</p>
      </div>
    </main>
  );
}
`;

  withTempWorkspace({ "src/pages/PageA.tsx": pageA, "src/pages/PageB.tsx": pageB }, (dir) => {
    const res = findCrossPageJSXDuplicates(dir, { minElements: 3 });
    assert.equal(res.total_files_scanned, 2);
    assert.equal(res.candidate_count, 1);
    assert.equal(res.candidates[0]?.page_count, 2);
    assert.equal(res.candidates[0]?.jsx_elements, 3);
  });
});
