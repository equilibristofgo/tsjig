import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { applyReactUIInsertion } from "../src/agent/react_map.js";
import { planReactUIInsertionWithPreflight, suggestReactSimplifications } from "../src/agent/react_simplify.js";
import { TsjigMCPServer } from "../src/mcp/server.js";

function withWorkspace(source: string, callback: (dir: string, filePath: string) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsjig-react-simplify-"));
  const filePath = path.join(dir, "src", "components", "RepeatedPanel.tsx");
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, source, "utf-8");
  return callback(dir, filePath).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

const repeatedJSX = `export function RepeatedPanel() {
  return (
    <main>
      <article className="summary">
        <h2>Overview</h2>
        <p>Current status</p>
        <button type="button">Open details</button>
      </article>
      <article className="summary">
        <h2>Overview</h2>
        <p>Current status</p>
        <button type="button">Open details</button>
      </article>
    </main>
  );
}
`;

test("suggestReactSimplifications finds repeated JSX and returns local SLM suggestions without editing", async () => {
  await withWorkspace(repeatedJSX, async (dir, filePath) => {
    let requestBody: Record<string, unknown> | undefined;
    const fetcher: typeof fetch = async (_input, init) => {
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      assert.equal(init?.redirect, "error");
      return new Response(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              suggestions: [{
                candidate_id: "candidate-1",
                component_name: "SummaryCard",
                rationale: "The same structured summary appears twice.",
                props_to_parameterize: ["title", "status"],
                confidence: "high",
              }],
            }),
          },
        }],
      }), { status: 200 });
    };

    const before = fs.readFileSync(filePath, "utf-8");
    const report = await suggestReactSimplifications(dir, "RepeatedPanel", { fetcher });

    assert.equal(report.target.name, "RepeatedPanel");
    assert.equal(report.candidate_count, 1);
    assert.equal(report.candidates[0]?.occurrence_count, 2);
    assert.equal(report.candidates[0]?.occurrences.length, 2);
    for (const occurrence of report.candidates[0]?.occurrences ?? []) {
      assert.equal(
        before.slice(occurrence.start_offset, occurrence.end_offset),
        occurrence.snippet,
      );
      assert.equal(occurrence.snippet_truncated, false);
      assert.ok(occurrence.end_line >= occurrence.line);
    }
    assert.equal(report.model_called, true);
    assert.equal(report.suggestions[0]?.component_name, "SummaryCard");
    assert.equal((requestBody?.model), "qwen3.5:9b");
    assert.equal(fs.readFileSync(filePath, "utf-8"), before);
  });
});

test("suggestReactSimplifications matches JSX shapes with varying values and component tags", async () => {
  const source = `export function TabBar() {
  return (
    <nav>
      <button className="active-red" onClick={() => setActiveTab("incident")}>
        <AlertTriangle className="text-red" /> Incidents
      </button>
      <button className="active-blue" onClick={() => setActiveTab("documents")}>
        <FileText className="text-blue" /> Documents
      </button>
    </nav>
  );
}
`;
  await withWorkspace(source, async (dir) => {
    const report = await suggestReactSimplifications(dir, "TabBar", {
      fetcher: async () => new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ suggestions: [] }) } }],
      }), { status: 200 }),
    });

    const buttonCandidate = report.candidates.find((candidate) =>
      candidate.varying_components.some((part) => part.includes("AlertTriangle/FileText")),
    );
    assert.ok(buttonCandidate);
    assert.equal(buttonCandidate.occurrence_count, 2);
    assert.equal(buttonCandidate.jsx_elements, 2);
    assert.ok(buttonCandidate.varying_attributes.some((attribute) => attribute.endsWith(".className")));
    assert.ok(buttonCandidate.varying_attributes.some((attribute) => attribute.endsWith(".onClick")));
    assert.equal(buttonCandidate.content_varies, true);
  });
});

test("suggestReactSimplifications prefers an outer repeated subtree over its nested duplicates", async () => {
  const source = `export function RepeatedPanel() {
  return (
    <main>
      <article className="one"><div><h2>First</h2><p>First body</p></div></article>
      <article className="two"><div><h2>Second</h2><p>Second body</p></div></article>
    </main>
  );
}
`;
  await withWorkspace(source, async (dir) => {
    const report = await suggestReactSimplifications(dir, "RepeatedPanel", {
      fetcher: async () => new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ suggestions: [] }) } }],
      }), { status: 200 }),
    });

    assert.equal(report.candidate_count, 1);
    assert.equal(report.candidates[0]?.jsx_elements, 4);
    assert.equal(report.candidates[0]?.occurrence_count, 2);
  });
});

test("suggestReactSimplifications does not match wrappers whose map-rendered JSX shapes differ", async () => {
  const source = `export function DistinctLists({ items, alerts }: { items: any[]; alerts: any[] }) {
  return (
    <main>
      <div>{items.map((item) => <article><h2>{item.title}</h2><p>{item.summary}</p></article>)}</div>
      <div>{alerts.map((alert) => <section><strong>{alert.title}</strong><button>Open</button></section>)}</div>
    </main>
  );
}
`;
  await withWorkspace(source, async (dir) => {
    let called = false;
    const report = await suggestReactSimplifications(dir, "DistinctLists", {
      fetcher: async () => {
        called = true;
        return new Response("unexpected", { status: 500 });
      },
    });

    assert.equal(report.candidate_count, 0);
    assert.equal(report.model_called, false);
    assert.equal(called, false);
  });
});

test("suggestReactSimplifications skips the SLM when no repeated JSX is found", async () => {
  const source = `export function SimplePanel() {
  return <main><h1>One panel</h1></main>;
}
`;
  await withWorkspace(source, async (dir) => {
    let called = false;
    const report = await suggestReactSimplifications(dir, "SimplePanel", {
      fetcher: async () => {
        called = true;
        return new Response("unexpected", { status: 500 });
      },
    });

    assert.equal(report.candidate_count, 0);
    assert.equal(report.model_called, false);
    assert.deepEqual(report.suggestions, []);
    assert.equal(called, false);
  });
});

test("suggestReactSimplifications rejects non-loopback SLM endpoints before sending source", async () => {
  await withWorkspace(repeatedJSX, async (dir) => {
    let called = false;
    await assert.rejects(
      suggestReactSimplifications(dir, "RepeatedPanel", {
        endpoint: "https://example.com/v1/chat/completions",
        fetcher: async () => {
          called = true;
          return new Response("", { status: 200 });
        },
      }),
      /local SLM endpoint/,
    );
    assert.equal(called, false);
  });
});

test("ts_suggest_react_simplifications is callable in design phase and returns read-only analysis", async () => {
  const source = `export function SimplePanel() {
  return <main><h1>One panel</h1></main>;
}
`;
  await withWorkspace(source, async (dir) => {
    const server = new TsjigMCPServer(dir, undefined, "design");
    const tool = server.getActiveTools().find((entry) => entry.name === "ts_suggest_react_simplifications");
    assert.ok(tool);

    const response = server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "ts_suggest_react_simplifications",
        arguments: { target_component: "SimplePanel" },
      },
    });
    const result = response?.result as { content: Array<{ text: string }>; isError?: boolean };
    assert.equal(result.isError, false, result.content[0]?.text);
    const report = JSON.parse(result.content[0]!.text) as { model_called: boolean; candidate_count: number };
    assert.equal(report.model_called, false);
    assert.equal(report.candidate_count, 0);
    assert.equal(fs.readFileSync(path.join(dir, "src", "components", "RepeatedPanel.tsx"), "utf-8"), source);
  });
});

test("insertion preflight returns AST refactor candidates without calling an SLM or editing", async () => {
  const filler = Array.from({ length: 510 }, (_, index) => `// existing helper ${index}`).join("\n");
  await withWorkspace(`${filler}\n${repeatedJSX}`, async (dir, filePath) => {
    let modelCalled = false;
    const fetcher: typeof fetch = async () => {
      modelCalled = true;
      throw new Error("Preflight should not call an SLM");
    };
    const before = fs.readFileSync(filePath, "utf-8");
    const plan = await planReactUIInsertionWithPreflight(dir, "RepeatedPanel", "summary", 5, { fetcher });

    assert.equal(plan.status, "ready");
    assert.equal(plan.preflight.status, "large_with_options");
    assert.equal(plan.preflight.requires_user_decision, true);
    assert.ok(plan.preflight.size?.file_lines && plan.preflight.size.file_lines >= 500);
    assert.ok(plan.preflight.simplification?.candidate_count);
    assert.equal(plan.preflight.simplification?.model_called, false);
    assert.equal(plan.preflight.simplification?.suggestions.length, 0);
    assert.equal(modelCalled, false);
    assert.equal(fs.readFileSync(filePath, "utf-8"), before);
  });
});

test("large target insertion requires explicit confirmation and leaves source unchanged otherwise", async () => {
  const filler = Array.from({ length: 510 }, (_, index) => `// existing helper ${index}`).join("\n");
  const source = `${filler}
export function SimplePanel() {
  return <main><h1>One panel</h1></main>;
}
`;
  await withWorkspace(source, async (dir, filePath) => {
    const blocked = applyReactUIInsertion(dir, "SimplePanel", "panel", `<button>New item</button>`);
    assert.equal(blocked.applied, false);
    assert.equal(blocked.status, "large_target_requires_confirmation");
    assert.equal(fs.readFileSync(filePath, "utf-8"), source);

    const confirmed = applyReactUIInsertion(
      dir,
      "SimplePanel",
      "panel",
      `<button>New item</button>`,
      5,
      true,
    );
    assert.equal(confirmed.applied, true);
    assert.ok(fs.readFileSync(filePath, "utf-8").includes("<button>New item</button>"));
  });
});
