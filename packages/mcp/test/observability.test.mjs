/**
 * Observability wiring of the MCP server.
 *
 * In-process tests over the real `createMcpServer`/`runMcpServer`: every
 * request is a root `mcp.request` span, a tool call adds an `mcp.tool` child,
 * metrics and catalog events match docs/public/OBSERVABILITY.md, concurrent
 * requests are siblings instead of a fake stack, and shutdown emits exactly
 * one event. Telemetry is injected, so nothing here depends on the network.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { createMemorySink, createObservability } from "@nuxt-skills/core";
import { createMcpServer, runMcpServer } from "../dist/index.js";

function createRecorder() {
  let tick = Date.parse("2026-12-18T12:00:00.000Z");
  let id = 0;
  const sink = createMemorySink();
  const observability = createObservability({
    sinks: [sink],
    env: {},
    level: "debug",
    now: () => {
      const value = tick;
      tick += 1;
      return value;
    },
    randomHex: (bytes) => {
      id += 1;
      return id.toString(16).padStart(bytes * 2, "0").slice(-bytes * 2);
    },
  });
  return { sink, observability };
}

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "observability-test", version: "0.0.0" },
  },
};

test("requests are root spans and tool calls add a child span with metrics", async () => {
  const { sink, observability } = createRecorder();
  const server = createMcpServer({ observability });

  const initialized = await server.handleValue(INITIALIZE);
  assert.equal(initialized.error, undefined);
  const initializeSpan = sink.spans()[0];
  assert.equal(initializeSpan.name, "mcp.request");
  assert.equal(initializeSpan.parentSpanId, null);
  assert.equal(initializeSpan.attributes.method, "initialize");
  assert.equal(initializeSpan.attributes.tool, null);
  const initializeLog = sink.logs().find((record) => record.event === "mcp.request.completed");
  assert.equal(initializeLog.spanId, initializeSpan.spanId);

  await server.handleValue({ jsonrpc: "2.0", id: 2, method: "ping", params: {} });

  const failed = await server.handleValue({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "not_a_tool", arguments: {} },
  });
  assert.notEqual(failed.error, undefined);

  const requestSpans = sink.spans().filter((span) => span.name === "mcp.request");
  assert.equal(requestSpans.length, 3);
  for (const span of requestSpans) assert.equal(span.parentSpanId, null, "every request is a root");
  const toolRequest = requestSpans.find((span) => span.attributes.method === "tools/call");
  assert.equal(toolRequest.attributes.tool, "unknown");

  const toolSpans = sink.spans().filter((span) => span.name === "mcp.tool");
  assert.equal(toolSpans.length, 1);
  assert.equal(toolSpans[0].parentSpanId, toolRequest.spanId);
  assert.equal(toolSpans[0].attributes.tool, "unknown");
  assert.equal(toolSpans[0].attributes.status, "error");

  const toolFailed = sink.logs().find((record) => record.event === "mcp.tool.failed");
  assert.equal(toolFailed.attributes.errorCode, "TOOL_NOT_FOUND");
  assert.equal(toolFailed.spanId, toolSpans[0].spanId);

  const requestMetrics = sink.metrics().filter((metric) => metric.name === "nss_mcp_request_total");
  assert.deepEqual(requestMetrics.map((metric) => metric.labels), [
    { tool: "unknown", status: "error" },
  ]);
  const durationMetrics = sink
    .metrics()
    .filter((metric) => metric.name === "nss_mcp_request_duration_ms");
  assert.equal(durationMetrics.length, 1);
  assert.equal(durationMetrics[0].value, toolRequest.durationMs);
  const errorMetrics = sink.metrics().filter((metric) => metric.name === "nss_error_total");
  assert.ok(errorMetrics.length >= 1);
  assert.ok(errorMetrics.every((metric) => /^[A-Z][A-Z0-9_]{0,63}$/.test(metric.labels.code)));
});

test("concurrent requests are separate roots, not a fake stack", async () => {
  const { sink, observability } = createRecorder();
  let release = () => {};
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const server = createMcpServer({
    observability,
    handlers: { "custom/slow": () => gate.then(() => ({ ok: true })) },
  });

  const slow = server.handleValue({ jsonrpc: "2.0", id: 1, method: "custom/slow", params: {} });
  await Promise.resolve();
  const ping = server.handleValue({ jsonrpc: "2.0", id: 2, method: "ping", params: {} });
  release();
  await Promise.all([slow, ping]);

  const spans = sink.spans().filter((span) => span.name === "mcp.request");
  assert.equal(spans.length, 2);
  for (const span of spans) assert.equal(span.parentSpanId, null);
  const slowSpan = spans.find((span) => span.attributes.method === "unknown");
  assert.ok(slowSpan, "an unknown method is bounded to the unknown label");
  assert.ok(spans.find((span) => span.attributes.method === "ping"));
});

test("shutdown emits exactly one catalog event and flushes the sinks", async () => {
  const { sink, observability } = createRecorder();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const output = [];
  stdout.on("data", (chunk) => output.push(chunk.toString()));
  stderr.on("data", () => {});

  const running = runMcpServer({ stdin, stdout, stderr }, { observability });
  stdin.end('{"jsonrpc":"2.0","id":1,"method":"ping","params":{}}\n');
  const exitCode = await running;
  assert.equal(exitCode, 0);
  assert.ok(output.join("").includes('"result"'));

  const shutdowns = sink.logs().filter((record) => record.event === "mcp.server.shutdown");
  assert.equal(shutdowns.length, 1);
  assert.deepEqual(shutdowns[0].attributes, { exitCode: 0, reason: "eof" });
  assert.equal(sink.spans().filter((span) => span.name === "mcp.request").length, 1);
});

test("without a recorder the server records nothing", async () => {
  const server = createMcpServer();
  const response = await server.handleValue({ jsonrpc: "2.0", id: 1, method: "ping", params: {} });
  assert.deepEqual(response.result, {});
});