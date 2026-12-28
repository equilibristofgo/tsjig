import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { autoDocumentWorkspace } from "../src/agent/doc_auto.js";
import { TsjigMCPServer } from "../src/mcp/server.js";

test("MCP diagnostics record tool timing without recording call arguments", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsjig-diagnostics-"));
  const logPath = path.join(dir, "events.jsonl");
  const previousLogPath = process.env.TSJIG_DIAGNOSTIC_LOG;
  process.env.TSJIG_DIAGNOSTIC_LOG = logPath;

  try {
    const server = new TsjigMCPServer(dir, undefined, "design");
    const response = server.handleRequest({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "ts_set_phase",
        arguments: { phase: "delivery", private_prompt: "do-not-log-this" },
      },
    });
    const failedResponse = server.handleRequest({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: {
        name: "ts_unknown_tool",
        arguments: { private_prompt: "also-do-not-log-this" },
      },
    });

    assert.equal((response?.result as { isError?: boolean } | undefined)?.isError, false);
    assert.equal((failedResponse?.result as { isError?: boolean } | undefined)?.isError, true);
    const events = fs.readFileSync(logPath, "utf-8").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(events.map((event) => event.event), [
      "mcp_tool_started",
      "mcp_tool_finished",
      "mcp_tool_started",
      "mcp_tool_finished",
    ]);
    assert.equal(events[0].tool, "ts_set_phase");
    assert.equal(events[1].status, "success");
    assert.equal(typeof events[1].duration_ms, "number");
    assert.equal(events[1].phase, "delivery");
    assert.equal(events[3].status, "error");
    const log = fs.readFileSync(logPath, "utf-8");
    assert.ok(!log.includes("do-not-log-this"));
    assert.ok(!log.includes("also-do-not-log-this"));
  } finally {
    if (previousLogPath === undefined) delete process.env.TSJIG_DIAGNOSTIC_LOG;
    else process.env.TSJIG_DIAGNOSTIC_LOG = previousLogPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ts_doc_auto diagnostics identify each started and completed module without source content", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsjig-doc-diagnostics-"));
  const logPath = path.join(dir, "events.jsonl");
  const sourceMarker = "SOURCE_MUST_NOT_APPEAR_IN_DIAGNOSTICS";
  const previousLogPath = process.env.TSJIG_DIAGNOSTIC_LOG;
  const previousFetch = globalThis.fetch;
  process.env.TSJIG_DIAGNOSTIC_LOG = logPath;
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "src", "example.ts"),
    `export function example(): string { return "${sourceMarker}"; }\n`,
  );
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: "Example module", answers: {} }) } }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    );

  try {
    const summary = await autoDocumentWorkspace(dir, {
      endpoint: "http://127.0.0.1/mock",
      outDir: "docs",
      moduleName: "ROOT",
    });
    const log = fs.readFileSync(logPath, "utf-8");
    const events = log.trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(summary.documentedCount, 1);
    assert.ok(events.some((event) => event.event === "doc_slice_started"));
    assert.ok(events.some((event) => event.event === "doc_slice_completed"));
    assert.ok(events.some((event) => event.event === "doc_auto_completed"));
    assert.ok(!log.includes(sourceMarker));
  } finally {
    globalThis.fetch = previousFetch;
    if (previousLogPath === undefined) delete process.env.TSJIG_DIAGNOSTIC_LOG;
    else process.env.TSJIG_DIAGNOSTIC_LOG = previousLogPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ts_doc_auto can process one slice per call and renders Antora only after the final slice", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsjig-doc-batches-"));
  const previousFetch = globalThis.fetch;
  for (const module of ["alpha", "beta"]) {
    const moduleDir = path.join(dir, "src", module);
    fs.mkdirSync(moduleDir, { recursive: true });
    fs.writeFileSync(
      path.join(moduleDir, `${module}.ts`),
      `export function ${module}(): string { return "${module}"; }\n`,
    );
  }
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: "Module", answers: {} }) } }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    );

  try {
    const first = await autoDocumentWorkspace(dir, {
      endpoint: "http://127.0.0.1/mock",
      outDir: "docs",
      moduleName: "ROOT",
      maxSlices: 1,
    });
    assert.equal(first.documentedCount, 1);
    assert.equal(first.pendingSlices, 1);
    assert.deepEqual(first.renderedFiles, []);
    assert.equal(fs.existsSync(path.join(dir, "docs")), false);

    const second = await autoDocumentWorkspace(dir, {
      endpoint: "http://127.0.0.1/mock",
      outDir: "docs",
      moduleName: "ROOT",
      maxSlices: 1,
    });
    assert.equal(second.documentedCount, 1);
    assert.equal(second.pendingSlices, 0);
    assert.ok(second.renderedFiles.length > 0);
    assert.equal(fs.existsSync(path.join(dir, "docs", "modules", "ROOT", "pages", "index.adoc")), true);
  } finally {
    globalThis.fetch = previousFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ts_doc_auto aborts and records an SLM request that exceeds its configured timeout", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsjig-doc-timeout-"));
  const logPath = path.join(dir, "events.jsonl");
  const previousLogPath = process.env.TSJIG_DIAGNOSTIC_LOG;
  const previousFetch = globalThis.fetch;
  process.env.TSJIG_DIAGNOSTIC_LOG = logPath;
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "example.ts"), "export const example = true;\n");
  globalThis.fetch = async (_input, init) =>
    new Promise((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) {
        reject(new Error("Expected request timeout signal"));
        return;
      }
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      // Keep the event loop alive because AbortSignal.timeout() uses an unref'd timer in Node 22.
      const keepAlive = setTimeout(() => {}, 5000);
      signal.addEventListener("abort", () => {
        clearTimeout(keepAlive);
        reject(signal.reason);
      }, { once: true });
    });

  try {
    await assert.rejects(
      autoDocumentWorkspace(dir, {
        endpoint: "http://127.0.0.1/mock",
        requestTimeoutMs: 20,
      }),
      { name: "TimeoutError" },
    );
    const events = fs.readFileSync(logPath, "utf-8").trim().split("\n").map((line) => JSON.parse(line));
    const failure = events.find((event) => event.event === "doc_slice_failed");
    assert.equal(failure.error_name, "TimeoutError");
    assert.equal(failure.slice_id, "mod:src");
  } finally {
    globalThis.fetch = previousFetch;
    if (previousLogPath === undefined) delete process.env.TSJIG_DIAGNOSTIC_LOG;
    else process.env.TSJIG_DIAGNOSTIC_LOG = previousLogPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
