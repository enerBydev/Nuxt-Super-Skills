/**
 * Observability tests: schema validation of the three signals, catalog
 * conformance, span hierarchy, redaction (including nested attributes and
 * labels), no-network default, bounded sizes, file-sink artifacts,
 * deterministic ordering and rejection of invalid input.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Socket } from "node:net";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  LOG_EVENT_CATALOG,
  LOG_LEVELS,
  METRIC_CATALOG,
  OBSERVABILITY_ERROR_CODES,
  OBSERVABILITY_LIMITS,
  OBSERVABILITY_SCHEMA_VERSION,
  OBSERVABILITY_SIGNALS,
  REDACTION_MARKER,
  SECRET_KEY_PATTERN,
  SPAN_CATALOG,
  ObservabilityError,
  collectSecretEnvValues,
  createFileSink,
  createLogLineSink,
  createMemorySink,
  createObservability,
  isObservabilityError,
  redactAttributes,
  redactText,
  serializeLogRecord,
  validateLogRecord,
  validateMetricRecord,
  validateSpanRecord,
} from "../dist/index.js";

const DIST_OBSERVABILITY = fileURLToPath(new URL("../dist/observability.js", import.meta.url));
const FIXED_NOW = Date.parse("2026-12-18T12:00:00.000Z");

/** Fake secrets are assembled at runtime so no scanner sees a literal one. */
const FAKE_GITHUB_TOKEN = ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2"].join("_");
const FAKE_AWS_KEY = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
const FAKE_BEARER = ["Bearer", "s3cr3tT0kenValue123"].join(" ");
const FAKE_PASSWORD = ["correct", "horse", "battery", "staple"].join("-");
const FAKE_ENV_SECRET = ["env", "secret", "value", "0123456789"].join("-");
const FAKE_PRIVATE_KEY = [
  ["-----BEGIN", "PRIVATE KEY-----"].join(" "),
  "MIIBVwIBADAN",
  ["-----END", "PRIVATE KEY-----"].join(" "),
].join("\n");
const FAKE_JWT = [
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
  "eyJzdWIiOiIxMjM0NTY3ODkwIn0",
  "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
].join(".");

function fixedClock(start = FIXED_NOW, step = 1) {
  let current = start;
  return () => {
    const value = current;
    current += step;
    return value;
  };
}

function counterHex() {
  let counter = 0;
  return (byteLength) => {
    counter += 1;
    return counter.toString(16).padStart(byteLength * 2, "0").slice(-byteLength * 2);
  };
}

function createRecorder(overrides = {}) {
  const sink = createMemorySink();
  const observability = createObservability({
    sinks: [sink],
    env: {},
    now: fixedClock(),
    randomHex: counterHex(),
    ...overrides,
  });
  return { observability, sink };
}

function codeOf(fn) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof ObservabilityError, `expected ObservabilityError, got ${error}`);
    assert.ok(isObservabilityError(error));
    return error.code;
  }
  assert.fail("expected the call to throw");
}

function jsonLines(text) {
  return text
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
}

/* ------------------------------------------------------------------ */
/* Catalog conformance                                                 */
/* ------------------------------------------------------------------ */

test("the metric catalog matches docs/public/OBSERVABILITY.md exactly", () => {
  const expected = {
    nss_query_total: { type: "counter", unit: "requests", labels: ["command", "status"] },
    nss_query_duration_ms: { type: "histogram", unit: "ms", labels: ["command"] },
    nss_index_build_duration_ms: { type: "histogram", unit: "ms", labels: ["snapshot"] },
    nss_snapshot_count: { type: "gauge", unit: "snapshots", labels: ["state"] },
    nss_snapshot_bytes: { type: "gauge", unit: "bytes", labels: [] },
    nss_mcp_request_total: { type: "counter", unit: "requests", labels: ["tool", "status"] },
    nss_mcp_request_duration_ms: { type: "histogram", unit: "ms", labels: ["tool"] },
    nss_error_total: { type: "counter", unit: "errors", labels: ["code"] },
    nss_pack_truncated_total: { type: "counter", unit: "results", labels: [] },
  };
  assert.deepEqual(Object.keys(METRIC_CATALOG).sort(), Object.keys(expected).sort());
  for (const [name, definition] of Object.entries(expected)) {
    assert.deepEqual(METRIC_CATALOG[name], definition, name);
    assert.ok(Object.isFrozen(METRIC_CATALOG[name]));
    assert.ok(Object.isFrozen(METRIC_CATALOG[name].labels));
  }
  assert.ok(Object.isFrozen(METRIC_CATALOG));
});

test("the span catalog matches docs/public/OBSERVABILITY.md exactly", () => {
  const expected = {
    "cli.command": { parent: null, attributes: ["command", "exitCode"] },
    "core.session.load": { parent: "cli.command", attributes: ["snapshotId"] },
    "core.index.load": { parent: "core.session.load", attributes: ["terms", "postings"] },
    "core.query": { parent: "cli.command", attributes: ["queryLength", "hitCount"] },
    "core.rank": { parent: "core.query", attributes: ["candidateCount", "rankingVersion"] },
    "core.pack": { parent: "core.query", attributes: ["budget", "selected"] },
    "mcp.request": { parent: null, attributes: ["method", "tool"] },
    "mcp.tool": { parent: "mcp.request", attributes: ["tool", "status"] },
    "snapshot.verify": { parent: "cli.command", attributes: ["units", "result"] },
  };
  assert.deepEqual(Object.keys(SPAN_CATALOG).sort(), Object.keys(expected).sort());
  for (const [name, definition] of Object.entries(expected)) {
    assert.deepEqual(SPAN_CATALOG[name], definition, name);
    assert.ok(Object.isFrozen(SPAN_CATALOG[name]));
  }
  assert.ok(Object.isFrozen(SPAN_CATALOG));
  for (const [name, definition] of Object.entries(SPAN_CATALOG)) {
    if (definition.parent !== null) assert.ok(SPAN_CATALOG[definition.parent], `${name} parent exists`);
  }
});

test("the event catalog is frozen and every event is a dotted identifier", () => {
  assert.ok(Object.isFrozen(LOG_EVENT_CATALOG));
  const events = Object.keys(LOG_EVENT_CATALOG);
  assert.ok(events.length > 0);
  for (const event of events) {
    assert.match(event, /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*)+$/, event);
    const definition = LOG_EVENT_CATALOG[event];
    assert.ok(LOG_LEVELS.includes(definition.level), event);
    assert.equal(typeof definition.component, "string");
    assert.ok(Object.isFrozen(definition.attributes));
    for (const attribute of definition.attributes) assert.match(attribute, /^[A-Za-z][A-Za-z0-9]*$/);
  }
});

test("the signal, level and error-code catalogs are frozen", () => {
  assert.deepEqual([...OBSERVABILITY_SIGNALS], ["log", "metric", "span"]);
  assert.deepEqual([...LOG_LEVELS], ["debug", "info", "warn", "error"]);
  assert.ok(Object.isFrozen(OBSERVABILITY_ERROR_CODES));
  assert.equal(new Set(OBSERVABILITY_ERROR_CODES).size, OBSERVABILITY_ERROR_CODES.length);
  assert.equal(OBSERVABILITY_SCHEMA_VERSION, 1);
  assert.ok(Object.isFrozen(OBSERVABILITY_LIMITS));
});

/* ------------------------------------------------------------------ */
/* Signal schemas                                                      */
/* ------------------------------------------------------------------ */

test("log records validate against their schema and keep the fixed field order", () => {
  const { observability, sink } = createRecorder({ level: "debug" });
  const span = observability.startSpan("cli.command", { command: "search" });
  const record = observability.log("cli.command.started", { command: "search" });
  assert.notEqual(record, null);
  assert.deepEqual(validateLogRecord(record), record);
  assert.equal(record.traceId, span.traceId);
  assert.equal(record.spanId, span.spanId);
  assert.equal(record.parentSpanId, null);
  assert.equal(record.level, "debug");
  assert.equal(record.component, "cli.main");
  assert.equal(sink.logs().length, 1);

  const line = serializeLogRecord(record);
  assert.ok(!line.includes("\n"));
  assert.deepEqual(Object.keys(JSON.parse(line)), [
    "ts",
    "level",
    "event",
    "component",
    "traceId",
    "spanId",
    "parentSpanId",
    "attributes",
  ]);
  span.finish({ exitCode: 0 });

  assert.equal(
    codeOf(() => validateLogRecord({ ...record, extra: true })),
    "OBSERVABILITY_RECORD_INVALID",
    "an extra field is rejected even when every required field is valid",
  );
  assert.equal(
    codeOf(() => validateLogRecord({ ...record, level: "verbose" })),
    "OBSERVABILITY_RECORD_INVALID",
  );
  assert.equal(
    codeOf(() => validateLogRecord({ ...record, ts: "2026-12-18 12:00:00" })),
    "OBSERVABILITY_RECORD_INVALID",
  );
  assert.equal(
    codeOf(() => validateLogRecord({ ...record, event: "cli.command.unknown" })),
    "OBSERVABILITY_EVENT_UNKNOWN",
  );
  assert.equal(
    codeOf(() => validateLogRecord({ ...record, spanId: "xyz" })),
    "OBSERVABILITY_RECORD_INVALID",
  );
  assert.equal(
    codeOf(() => validateLogRecord({ ...record, attributes: { command: FAKE_GITHUB_TOKEN } })),
    "OBSERVABILITY_RECORD_INVALID",
    "a record that still contains a secret is invalid",
  );
});

test("metric records match the catalog type, unit and exact labels", () => {
  const { observability, sink } = createRecorder();
  const counter = observability.count("nss_query_total", { command: "search", status: "ok" });
  assert.deepEqual(validateMetricRecord(counter), counter);
  assert.equal(counter.type, "counter");
  assert.equal(counter.unit, "requests");
  assert.equal(counter.value, 1);

  const histogram = observability.observe("nss_query_duration_ms", 12.5, { command: "search" });
  assert.deepEqual(validateMetricRecord(histogram), histogram);
  assert.equal(histogram.value, 12.5);

  const gauge = observability.gauge("nss_snapshot_bytes", 1024);
  assert.deepEqual(validateMetricRecord(gauge), gauge);
  assert.equal(gauge.value, 1024);

  assert.equal(sink.metrics().length, 3);

  assert.equal(
    codeOf(() => observability.count("nss_unknown_total")),
    "OBSERVABILITY_METRIC_UNKNOWN",
  );
  assert.equal(
    codeOf(() => observability.count("nss_query_total", { command: "search" })),
    "OBSERVABILITY_METRIC_LABELS_INVALID",
  );
  assert.equal(
    codeOf(() => observability.count("nss_query_total", { command: "search", status: "ok", extra: "x" })),
    "OBSERVABILITY_METRIC_LABELS_INVALID",
  );
  assert.equal(
    codeOf(() => observability.count("nss_query_total", { command: "search", status: "maybe" })),
    "OBSERVABILITY_METRIC_LABELS_INVALID",
  );
  assert.equal(
    codeOf(() => observability.count("nss_query_total", { command: "Search!", status: "ok" })),
    "OBSERVABILITY_METRIC_LABELS_INVALID",
  );
  assert.equal(
    codeOf(() => observability.observe("nss_query_duration_ms", -1, { command: "search" })),
    "OBSERVABILITY_METRIC_VALUE_INVALID",
  );
  assert.equal(
    codeOf(() => observability.observe("nss_query_duration_ms", Number.NaN, { command: "search" })),
    "OBSERVABILITY_METRIC_VALUE_INVALID",
  );
  assert.equal(
    codeOf(() => observability.gauge("nss_snapshot_bytes", 1, { state: "verified" })),
    "OBSERVABILITY_METRIC_LABELS_INVALID",
  );
  assert.equal(
    codeOf(() => observability.count("nss_snapshot_bytes")),
    "OBSERVABILITY_METRIC_VALUE_INVALID",
    "count is only valid for counters",
  );
});

test("span records validate against their schema", () => {
  const { observability, sink } = createRecorder();
  const parent = observability.startSpan("cli.command", { command: "search" });
  const child = observability.startSpan("core.query", { queryLength: 12 });
  child.setAttributes({ hitCount: 3 });
  const childRecord = child.finish();
  assert.deepEqual(validateSpanRecord(childRecord), childRecord);
  assert.equal(childRecord.parentSpanId, parent.spanId);
  assert.equal(childRecord.durationMs, 1);
  assert.equal(childRecord.attributes.hitCount, 3);
  const parentRecord = parent.finish({ exitCode: 0 });
  assert.deepEqual(validateSpanRecord(parentRecord), parentRecord);
  assert.equal(sink.spans().length, 2);
  assert.equal(sink.spans()[0].name, "core.query");

  assert.equal(
    codeOf(() => validateSpanRecord({ ...childRecord, name: "unknown.span" })),
    "OBSERVABILITY_SPAN_UNKNOWN",
  );
  assert.equal(
    codeOf(() => validateSpanRecord({ ...childRecord, durationMs: -1 })),
    "OBSERVABILITY_RECORD_INVALID",
  );
  assert.equal(
    codeOf(() => validateSpanRecord({ ...childRecord, traceId: null })),
    "OBSERVABILITY_RECORD_INVALID",
  );
  assert.equal(
    codeOf(() => validateSpanRecord({ ...childRecord, extra: 1 })),
    "OBSERVABILITY_RECORD_INVALID",
  );
});

/* ------------------------------------------------------------------ */
/* Span hierarchy                                                      */
/* ------------------------------------------------------------------ */

test("spans follow the documented hierarchy and parent/child rules", () => {
  const { observability } = createRecorder();

  assert.equal(codeOf(() => observability.startSpan("core.query", { queryLength: 1 })), "OBSERVABILITY_SPAN_PARENT_INVALID");
  assert.equal(codeOf(() => observability.startSpan("unknown.span")), "OBSERVABILITY_SPAN_UNKNOWN");

  const command = observability.startSpan("cli.command", { command: "search" });
  assert.equal(
    codeOf(() => observability.startSpan("core.rank", { candidateCount: 1 })),
    "OBSERVABILITY_SPAN_PARENT_INVALID",
    "core.rank must be a child of core.query",
  );
  assert.equal(
    codeOf(() => observability.startSpan("mcp.request", { method: "ping", tool: null })),
    "OBSERVABILITY_SPAN_PARENT_INVALID",
    "a root span cannot start inside another span",
  );

  const query = observability.startSpan("core.query", { queryLength: 4 });
  const rank = observability.startSpan("core.rank", { candidateCount: 2 });
  assert.equal(rank.parentSpanId, query.spanId);
  assert.equal(
    codeOf(() => query.finish()),
    "OBSERVABILITY_SPAN_CHILDREN_OPEN",
    "a parent cannot finish with an open child",
  );
  rank.finish({ rankingVersion: "bm25-v1" });
  assert.equal(codeOf(() => rank.finish()), "OBSERVABILITY_SPAN_ALREADY_FINISHED");
  assert.equal(
    codeOf(() => rank.setAttributes({ rankingVersion: "bm25-v1" })),
    "OBSERVABILITY_SPAN_ALREADY_FINISHED",
  );
  assert.equal(
    codeOf(() => observability.startSpan("mcp.tool", { tool: "search_docs" }, { parent: rank })),
    "OBSERVABILITY_SPAN_PARENT_INVALID",
    "a finished span is not an open parent",
  );
  query.finish({ hitCount: 2 });
  command.finish({ exitCode: 0 });

  // Concurrent roots and explicit parents: every MCP request is a root.
  const requestA = observability.startSpan("mcp.request", { method: "tools/call", tool: "search_docs" }, { parent: null });
  const requestB = observability.startSpan("mcp.request", { method: "ping", tool: null }, { parent: null });
  const toolA = observability.startSpan("mcp.tool", { tool: "search_docs" }, { parent: requestA });
  assert.equal(toolA.parentSpanId, requestA.spanId);
  toolA.finish({ status: "ok" });
  requestA.finish();
  requestB.finish();
  assert.equal(observability.activeSpan(), null);
});

test("span attributes are checked against the catalog", () => {
  const { observability } = createRecorder();
  const command = observability.startSpan("cli.command", { command: "search" });
  assert.equal(
    codeOf(() => observability.startSpan("core.query", { queryLength: 1, bogus: 1 })),
    "OBSERVABILITY_ATTRIBUTE_INVALID",
    "an attribute outside the span catalog is rejected",
  );
  assert.equal(
    codeOf(() => command.finish()),
    "OBSERVABILITY_ATTRIBUTE_INVALID",
    "exitCode is required at finish",
  );
  command.finish({ exitCode: 0 });
});

/* ------------------------------------------------------------------ */
/* Redaction                                                           */
/* ------------------------------------------------------------------ */

test("a fake secret is redacted in logs, metrics and traces", () => {
  const { observability, sink } = createRecorder();
  const token = FAKE_GITHUB_TOKEN;

  const command = observability.startSpan("cli.command", {
    command: `run with ${token}`,
  });
  observability.log("cli.command.failed", { command: `token is ${token}`, exitCode: 1, errorCode: "TEST" });
  observability.count("nss_error_total", { code: token });
  command.finish({ exitCode: 0 });

  const everything = [
    ...sink.logs().map((record) => serializeLogRecord(record)),
    ...sink.metrics().map((record) => JSON.stringify(record)),
    ...sink.spans().map((record) => JSON.stringify(record)),
  ].join("\n");
  assert.ok(!everything.includes(token), "the fake secret must not survive in any signal");
  assert.ok(everything.includes(REDACTION_MARKER));
  assert.equal(sink.metrics()[0].labels.code, REDACTION_MARKER);
  assert.ok(!JSON.stringify(sink.spans()[0].attributes).includes(token));
  assert.ok(!JSON.stringify(sink.logs()[0].attributes).includes(token));
});

test("redaction covers nested attributes, labels and secret-shaped keys", () => {
  const env = {
    GITHUB_TOKEN: FAKE_ENV_SECRET,
    UNRELATED_VARIABLE: "not-a-secret",
  };
  const envValues = collectSecretEnvValues(env);
  assert.deepEqual([...envValues], [FAKE_ENV_SECRET]);

  const nested = redactAttributes(
    {
      context: {
        headers: { authorization: FAKE_BEARER, cookie: "session=abc" },
        note: `leaked ${FAKE_ENV_SECRET}`,
        list: [`password=${FAKE_PASSWORD}`, { apiKey: FAKE_AWS_KEY }],
      },
      accessToken: FAKE_GITHUB_TOKEN,
      password: FAKE_PASSWORD,
      safe: "nuxt routing",
    },
    { env },
  );
  const serialized = JSON.stringify(nested);
  for (const secret of [FAKE_BEARER, FAKE_ENV_SECRET, FAKE_PASSWORD, FAKE_AWS_KEY, FAKE_GITHUB_TOKEN, "session=abc"]) {
    assert.ok(!serialized.includes(secret), `nested secret leaked: ${secret}`);
  }
  assert.equal(nested.accessToken, REDACTION_MARKER);
  assert.equal(nested.password, REDACTION_MARKER);
  assert.equal(nested.context.headers.authorization, REDACTION_MARKER);
  assert.equal(nested.safe, "nuxt routing");

  const { observability, sink } = createRecorder({ env });
  const span = observability.startSpan("cli.command", {
    command: { nested: { bearer: FAKE_BEARER }, list: [FAKE_ENV_SECRET] },
  });
  observability.log("cli.command.failed", { command: `value ${FAKE_JWT}`, exitCode: 1, errorCode: "TEST" });
  observability.count("nss_error_total", { code: FAKE_ENV_SECRET });
  observability.observe("nss_query_duration_ms", 5, { command: FAKE_BEARER });
  span.finish({ exitCode: 0 });
  for (const secret of [FAKE_BEARER, FAKE_ENV_SECRET, FAKE_JWT]) {
    const all = JSON.stringify([sink.logs(), sink.metrics(), sink.spans()]);
    assert.ok(!all.includes(secret), `secret leaked through the recorder: ${secret}`);
  }
  assert.equal(sink.metrics()[0].labels.code, REDACTION_MARKER);
  assert.equal(sink.metrics()[1].labels.command, REDACTION_MARKER);

  assert.ok(SECRET_KEY_PATTERN.test("accessToken"));
  assert.ok(SECRET_KEY_PATTERN.test("X-Api-Key"));
  assert.ok(SECRET_KEY_PATTERN.test("client_secret"));
  assert.ok(!SECRET_KEY_PATTERN.test("snapshotId"));
  assert.ok(!SECRET_KEY_PATTERN.test("rankingVersion"));

  const once = redactText(`a ${FAKE_BEARER} b ${FAKE_PRIVATE_KEY}`);
  assert.equal(redactText(once), once, "redaction is idempotent");
  assert.ok(!once.includes("s3cr3tT0kenValue123"));
});

test("URL credentials and private keys are redacted", () => {
  const url = `https://user:${FAKE_PASSWORD}@example.com/docs`;
  const redactedUrl = redactText(url);
  assert.ok(!redactedUrl.includes(FAKE_PASSWORD));
  assert.match(redactedUrl, /^https:\/\/\[REDACTED\]@example\.com\/docs$/);

  const redactedKey = redactText(`before ${FAKE_PRIVATE_KEY} after`);
  assert.equal(redactedKey, `before ${REDACTION_MARKER} after`);
});

/* ------------------------------------------------------------------ */
/* No network                                                          */
/* ------------------------------------------------------------------ */

test("no network is used by default", () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  const originalConnect = Socket.prototype.connect;
  globalThis.fetch = (...args) => {
    calls.push(["fetch", args]);
    throw new Error("network canary");
  };
  Socket.prototype.connect = function connect(...args) {
    calls.push(["connect", args]);
    throw new Error("network canary");
  };
  try {
    const { observability, sink } = createRecorder();
    const span = observability.startSpan("cli.command", { command: "search" });
    observability.log("cli.command.failed", { command: "search", exitCode: 1, errorCode: "TEST" });
    observability.count("nss_query_total", { command: "search", status: "ok" });
    span.finish({ exitCode: 0 });
    observability.flush();
    assert.equal(sink.logs().length, 1);
    assert.equal(sink.metrics().length, 1);
    assert.equal(sink.spans().length, 1);

    const dir = mkdtempSync(join(tmpdir(), "nuxt-skills-obs-net-"));
    try {
      const fileSink = createFileSink({ directory: dir, runId: "run-net", now: fixedClock() });
      const fileRecorder = createObservability({ sinks: [fileSink], env: {}, now: fixedClock(), randomHex: counterHex() });
      fileRecorder.log("cli.command.failed", { command: "none", exitCode: 2, errorCode: "USAGE_COMMAND_REQUIRED" });
      fileRecorder.flush();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    globalThis.fetch = originalFetch;
    Socket.prototype.connect = originalConnect;
  }
  assert.deepEqual(calls, [], "no fetch or TCP connection may be attempted");
});

test("the built module imports no network facility", () => {
  const source = readFileSync(DIST_OBSERVABILITY, "utf8");
  const imports = [...source.matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1]);
  for (const specifier of imports) {
    assert.ok(
      !/^(?:node:)?(?:http|https|net|tls|dns|dgram|undici|axios)/.test(specifier),
      `unexpected network import ${specifier}`,
    );
  }
  assert.ok(!/\bfetch\s*\(/.test(source));
});

/* ------------------------------------------------------------------ */
/* Bounded sizes                                                       */
/* ------------------------------------------------------------------ */

test("attribute and label sizes are bounded", () => {
  const { observability } = createRecorder();
  const span = observability.startSpan("cli.command", { command: "search" });
  assert.equal(
    codeOf(() => span.setAttributes({ exitCode: "x".repeat(OBSERVABILITY_LIMITS.maxAttributeStringLength + 1) })),
    "OBSERVABILITY_ATTRIBUTE_INVALID",
  );
  span.finish({ exitCode: 0 });
  assert.equal(
    codeOf(() =>
      observability.startSpan("cli.command", {
        command: "search",
        ...Object.fromEntries(
          Array.from({ length: OBSERVABILITY_LIMITS.maxAttributes }, (_, index) => [`extra${index}`, 1]),
        ),
      }),
    ),
    "OBSERVABILITY_ATTRIBUTE_INVALID",
  );
  assert.equal(
    codeOf(() => observability.startSpan("cli.command", { command: { a: { b: { c: { d: { e: 1 } } } } } })),
    "OBSERVABILITY_ATTRIBUTE_INVALID",
    "nesting beyond the depth limit is rejected",
  );
  assert.equal(
    codeOf(() => observability.startSpan("cli.command", { command: Array.from({ length: 33 }, () => 1) })),
    "OBSERVABILITY_ATTRIBUTE_INVALID",
  );
  assert.equal(
    codeOf(() =>
      observability.startSpan("cli.command", {
        command: Object.fromEntries(Array.from({ length: 33 }, (_, index) => [`k${index}`, 1])),
      }),
    ),
    "OBSERVABILITY_ATTRIBUTE_INVALID",
  );
  assert.equal(
    codeOf(() => observability.startSpan("cli.command", { ["k".repeat(65)]: 1 })),
    "OBSERVABILITY_ATTRIBUTE_INVALID",
  );
  assert.equal(
    codeOf(() => observability.count("nss_query_total", { command: "a".repeat(65), status: "ok" })),
    "OBSERVABILITY_METRIC_LABELS_INVALID",
  );
});

/* ------------------------------------------------------------------ */
/* Sinks and artifacts                                                 */
/* ------------------------------------------------------------------ */

test("the file sink writes the documented local artifacts", () => {
  const root = mkdtempSync(join(tmpdir(), "nuxt-skills-obs-"));
  try {
    const sink = createFileSink({ directory: root, runId: "run-0001", now: fixedClock() });
    assert.equal(sink.runId, "run-0001");
    assert.equal(sink.paths.logs, join(sink.directory, "logs", "run-0001.jsonl"));
    assert.deepEqual(readdirSync(root), [], "nothing is created before the first record");
    const { observability } = createRecorder({ sinks: [sink], level: "debug" });
    const span = observability.startSpan("cli.command", { command: "search" });
    observability.log("cli.command.started", { command: "search" });
    observability.count("nss_query_total", { command: "search", status: "ok" });
    observability.observe("nss_query_duration_ms", 3.5, { command: "search" });
    span.finish({ exitCode: 0 });
    observability.log("cli.command.completed", { command: "search", exitCode: 0 });
    assert.deepEqual(readdirSync(root).sort(), ["logs"], "logs stream before any flush");
    observability.flush();

    assert.deepEqual(readdirSync(root).sort(), ["logs", "metrics", "traces"]);
    const logLines = jsonLines(readFileSync(sink.paths.logs, "utf8"));
    assert.equal(logLines.length, 2);
    for (const line of logLines) assert.deepEqual(validateLogRecord(line), line);

    const metrics = JSON.parse(readFileSync(sink.paths.metrics, "utf8"));
    assert.equal(metrics.schemaVersion, OBSERVABILITY_SCHEMA_VERSION);
    assert.equal(metrics.records.length, 2);
    for (const record of metrics.records) assert.deepEqual(validateMetricRecord(record), record);

    const traces = JSON.parse(readFileSync(sink.paths.traces, "utf8"));
    assert.equal(traces.schemaVersion, OBSERVABILITY_SCHEMA_VERSION);
    assert.equal(traces.records.length, 1);
    for (const record of traces.records) assert.deepEqual(validateSpanRecord(record), record);

    const all = readFileSync(sink.paths.logs, "utf8") + readFileSync(sink.paths.metrics, "utf8") + readFileSync(sink.paths.traces, "utf8");
    assert.ok(!all.includes("run-0001"), "artifact content excludes the run identifier");
    assert.ok(!all.includes(String(process.pid)), "artifact content excludes the process identifier");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("file artifacts are byte-identical across runs with different run ids", () => {
  const build = (runId) => {
    const root = mkdtempSync(join(tmpdir(), `nuxt-skills-obs-${runId}-`));
    try {
      const sink = createFileSink({ directory: root, runId, now: fixedClock() });
      const { observability } = createRecorder({ sinks: [sink], level: "debug" });
      const span = observability.startSpan("cli.command", { command: "search" });
      observability.log("cli.command.started", { command: "search" });
      observability.count("nss_query_total", { command: "search", status: "ok" });
      span.finish({ exitCode: 0 });
      observability.flush();
      return {
        logs: readFileSync(sink.paths.logs, "utf8"),
        metrics: readFileSync(sink.paths.metrics, "utf8"),
        traces: readFileSync(sink.paths.traces, "utf8"),
      };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  assert.deepEqual(build("run-a"), build("run-b"));
});

test("the log line sink writes JSON Lines and ignores metrics and spans", () => {
  const lines = [];
  const sink = createLogLineSink((line) => lines.push(line));
  const { observability } = createRecorder({ sinks: [sink] });
  observability.count("nss_query_total", { command: "search", status: "ok" });
  observability.log("cli.command.failed", { command: "search", exitCode: 1, errorCode: "TEST" });
  assert.equal(lines.length, 1);
  assert.deepEqual(validateLogRecord(JSON.parse(lines[0])), JSON.parse(lines[0]));
});

test("a throwing sink never fails the observed operation", () => {
  const failing = {
    writeLog() {
      throw new Error("sink down");
    },
    writeMetric() {
      throw new Error("sink down");
    },
    writeSpan() {
      throw new Error("sink down");
    },
    flush() {
      throw new Error("sink down");
    },
  };
  const { observability } = createRecorder({ sinks: [failing] });
  const span = observability.startSpan("cli.command", { command: "search" });
  assert.notEqual(
    observability.log("cli.command.failed", { command: "search", exitCode: 1, errorCode: "TEST" }),
    null,
  );
  observability.count("nss_query_total", { command: "search", status: "ok" });
  span.finish({ exitCode: 0 });
  observability.flush();
});

test("nothing is written without a sink", () => {
  const observability = createObservability({ env: {}, now: fixedClock(), randomHex: counterHex() });
  const span = observability.startSpan("cli.command", { command: "search" });
  observability.log("cli.command.started", { command: "search" });
  observability.count("nss_query_total", { command: "search", status: "ok" });
  span.finish({ exitCode: 0 });
  observability.flush();
  assert.equal(observability.activeSpan(), null);
});

/* ------------------------------------------------------------------ */
/* Determinism                                                         */
/* ------------------------------------------------------------------ */

test("equal input produces equal bytes regardless of insertion order", () => {
  const first = createRecorder();
  const second = createRecorder();
  const one = first.observability.startSpan("cli.command", { command: "search" });
  const two = second.observability.startSpan("cli.command", { command: "search" });
  first.observability.log("cli.command.started", { command: "search" });
  second.observability.log("cli.command.started", { command: "search" });
  one.finish({ exitCode: 0 });
  two.finish({ exitCode: 0 });

  assert.equal(first.observability.traceId, second.observability.traceId);
  assert.deepEqual(first.sink.logs(), second.sink.logs());
  assert.deepEqual(first.sink.spans(), second.sink.spans());
  assert.equal(
    first.sink.logs().map((record) => serializeLogRecord(record)).join("\n"),
    second.sink.logs().map((record) => serializeLogRecord(record)).join("\n"),
  );

  // Attribute insertion order does not change the serialized record.
  const ordered = redactAttributes({ alpha: 1, beta: 2 });
  const shuffled = redactAttributes({ beta: 2, alpha: 1 });
  assert.equal(JSON.stringify(ordered), JSON.stringify(shuffled));

  // The recorder itself normalizes keys, so records built from the same
  // attributes in a different order are identical, not merely equivalent.
  const firstRun = createRecorder();
  const secondRun = createRecorder();
  firstRun.observability.log("mcp.server.shutdown", { exitCode: 0, reason: "eof" });
  secondRun.observability.log("mcp.server.shutdown", { reason: "eof", exitCode: 0 });
  assert.equal(
    JSON.stringify(firstRun.sink.logs()[0].attributes),
    JSON.stringify(secondRun.sink.logs()[0].attributes),
  );
  const firstRunSpan = firstRun.observability.startSpan("mcp.request", { method: "ping", tool: null });
  const secondRunSpan = secondRun.observability.startSpan("mcp.request", { tool: null, method: "ping" });
  assert.equal(
    JSON.stringify(firstRunSpan.finish()),
    JSON.stringify(secondRunSpan.finish()),
  );
});

/* ------------------------------------------------------------------ */
/* Invalid input                                                       */
/* ------------------------------------------------------------------ */

test("invalid inputs are rejected with stable codes", () => {
  const { observability } = createRecorder();
  assert.equal(codeOf(() => observability.log("unknown.event")), "OBSERVABILITY_EVENT_UNKNOWN");
  assert.equal(
    codeOf(() => observability.log("cli.command.started", { command: "x", extra: 1 })),
    "OBSERVABILITY_ATTRIBUTE_INVALID",
  );
  assert.equal(
    codeOf(() => observability.log("cli.command.started", { command: "x" }, { span: "nope" })),
    "OBSERVABILITY_INPUT_INVALID",
  );
  assert.equal(
    codeOf(() => observability.startSpan("cli.command", { command: Number.POSITIVE_INFINITY })),
    "OBSERVABILITY_ATTRIBUTE_INVALID",
  );
  assert.equal(
    codeOf(() => observability.startSpan("cli.command", { command: "search" }, null)),
    "OBSERVABILITY_INPUT_INVALID",
  );
  assert.equal(
    codeOf(() => createObservability({ level: "verbose", env: {} })),
    "OBSERVABILITY_INPUT_INVALID",
  );
  const badClock = createObservability({ now: () => Number.NaN, env: {}, randomHex: counterHex() });
  assert.equal(
    codeOf(() => badClock.log("cli.command.failed", { command: "search", exitCode: 1, errorCode: "TEST" })),
    "OBSERVABILITY_CLOCK_INVALID",
  );
  assert.equal(
    codeOf(() => createObservability({ randomHex: () => "NOT-HEX", env: {} })),
    "OBSERVABILITY_ID_INVALID",
  );
  assert.equal(
    codeOf(() => createObservability({ sinks: [null], env: {} })),
    "OBSERVABILITY_SINK_INVALID",
  );
  assert.equal(
    codeOf(() => createFileSink({ directory: "/tmp/x", runId: "../escape" })),
    "OBSERVABILITY_SINK_INVALID",
  );
  assert.equal(codeOf(() => createFileSink({ directory: "" })), "OBSERVABILITY_SINK_INVALID");

  // Hostile keys are rejected and never pollute prototypes.
  const hostile = JSON.parse('{"__proto__": {"polluted": true}}');
  assert.equal(
    codeOf(() => redactAttributes(hostile)),
    "OBSERVABILITY_ATTRIBUTE_INVALID",
  );
  assert.equal({}.polluted, undefined);

  // A label value outside the documented shape is refused, so cardinality
  // stays bounded (the CLI and MCP map unknown names to a closed value).
  assert.equal(
    codeOf(() => observability.count("nss_query_total", { command: "Frobnicate!", status: "ok" })),
    "OBSERVABILITY_METRIC_LABELS_INVALID",
  );
});

test("the level filter drops lower levels but still validates them", () => {
  const { observability, sink } = createRecorder();
  assert.equal(observability.log("cli.command.started", { command: "search" }), null);
  assert.equal(sink.logs().length, 0);
  assert.equal(
    codeOf(() => observability.log("cli.command.started", { command: "x", extra: 1 })),
    "OBSERVABILITY_ATTRIBUTE_INVALID",
    "a dropped event is still validated",
  );

  const debugRecorder = createRecorder({ level: "debug" });
  assert.notEqual(debugRecorder.observability.log("cli.command.started", { command: "search" }), null);
});

test("the default identifier source produces the documented widths", () => {
  const { observability } = createRecorder({ randomHex: undefined });
  assert.match(observability.traceId, /^[0-9a-f]{32}$/);
  const span = observability.startSpan("mcp.request", { method: "ping", tool: null });
  assert.match(span.spanId, /^[0-9a-f]{16}$/);
  span.finish();
});

test("records are immutable snapshots", () => {
  const { observability, sink } = createRecorder();
  const record = observability.count("nss_query_total", { command: "search", status: "ok" });
  assert.ok(Object.isFrozen(record));
  assert.ok(Object.isFrozen(record.labels));
  assert.ok(Object.isFrozen(sink.metrics()[0]));
  assert.equal(record.value, 1);
});