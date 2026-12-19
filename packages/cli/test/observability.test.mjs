/**
 * Observability wiring of the CLI entry point.
 *
 * The recorder is injected, so these tests exercise the real `runCli` dispatch
 * without spawning a process: one `cli.command` span per dispatched command,
 * catalog events and metrics, no telemetry for help/version, and the
 * environment opt-in that builds the recorder (including a file artifact).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemorySink, createObservability } from "@nuxt-skills/core";
import { createTelemetryFromEnvironment, runCli } from "../dist/index.js";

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

function capture() {
  const stdout = [];
  const stderr = [];
  return {
    io: { stdout: (text) => stdout.push(text), stderr: (text) => stderr.push(text) },
    stdout,
    stderr,
  };
}

test("a dispatched command emits one cli.command span, metrics and catalog events", async () => {
  const home = mkdtempSync(join(tmpdir(), "nuxt-skills-cli-obs-"));
  try {
    const { sink, observability } = createRecorder();
    const { io } = capture();
    const exitCode = await runCli(["list", "--home", home], io, observability);
    assert.equal(exitCode, 5);

    const spans = sink.spans();
    assert.equal(spans.length, 1);
    assert.equal(spans[0].name, "cli.command");
    assert.equal(spans[0].parentSpanId, null);
    assert.equal(spans[0].attributes.command, "list");
    assert.equal(spans[0].attributes.exitCode, 5);

    const metrics = sink.metrics();
    const queryTotal = metrics.filter((metric) => metric.name === "nss_query_total");
    assert.equal(queryTotal.length, 1);
    assert.deepEqual(queryTotal[0].labels, { command: "list", status: "error" });
    const duration = metrics.filter((metric) => metric.name === "nss_query_duration_ms");
    assert.equal(duration.length, 1);
    assert.deepEqual(duration[0].labels, { command: "list" });
    assert.equal(duration[0].value, spans[0].durationMs);
    const errors = metrics.filter((metric) => metric.name === "nss_error_total");
    assert.equal(errors.length, 1);
    assert.match(errors[0].labels.code, /^[A-Z][A-Z0-9_]{0,63}$/);

    const logs = sink.logs();
    assert.deepEqual(logs.map((record) => record.event), [
      "cli.command.started",
      "cli.command.failed",
    ]);
    assert.equal(logs[0].spanId, spans[0].spanId);
    assert.equal(logs[1].attributes.exitCode, 5);
    assert.equal(logs[1].attributes.errorCode, errors[0].labels.code);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("an unknown command records a bounded error span and no query success", async () => {
  const { sink, observability } = createRecorder();
  const { io } = capture();
  const exitCode = await runCli(["frobnicate"], io, observability);
  assert.equal(exitCode, 2);
  const spans = sink.spans();
  assert.equal(spans.length, 1);
  assert.equal(spans[0].attributes.command, "unknown");
  assert.equal(spans[0].attributes.exitCode, 2);
  const logs = sink.logs();
  assert.deepEqual(logs.map((record) => record.event), [
    "cli.command.started",
    "cli.command.failed",
  ]);
  assert.equal(logs[1].attributes.command, "unknown");
  assert.equal(logs[1].attributes.exitCode, 2);
  assert.equal(logs[1].spanId, spans[0].spanId);
  const metrics = sink.metrics();
  const errorMetric = metrics.find((metric) => metric.name === "nss_error_total");
  assert.equal(errorMetric.labels.code, "USAGE_UNKNOWN_COMMAND");
  const queryTotal = metrics.find((metric) => metric.name === "nss_query_total");
  assert.deepEqual(queryTotal.labels, { command: "unknown", status: "error" });
});

test("help and version produce no telemetry", async () => {
  const { sink, observability } = createRecorder();
  const { io } = capture();
  assert.equal(await runCli(["--help"], io, observability), 0);
  assert.equal(await runCli(["--version"], io, observability), 0);
  assert.equal(sink.logs().length, 0);
  assert.equal(sink.metrics().length, 0);
  assert.equal(sink.spans().length, 0);
});

test("the environment opt-in builds the recorder only when requested", async () => {
  assert.equal(createTelemetryFromEnvironment({}), null);
  assert.equal(createTelemetryFromEnvironment({ NUXT_SKILLS_LOG_FORMAT: "text" }), null);

  const stderr = [];
  const logTelemetry = createTelemetryFromEnvironment(
    { NUXT_SKILLS_LOG_FORMAT: "json" },
    (text) => stderr.push(text),
  );
  assert.notEqual(logTelemetry, null);
  const { io } = capture();
  await runCli(["frobnicate"], io, logTelemetry);
  const lines = stderr
    .join("")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].event, "cli.command.failed");

  const directory = mkdtempSync(join(tmpdir(), "nuxt-skills-cli-obs-dir-"));
  try {
    const fileTelemetry = createTelemetryFromEnvironment({
      NUXT_SKILLS_OBSERVABILITY_DIR: directory,
    });
    assert.notEqual(fileTelemetry, null);
    await runCli(["frobnicate"], io, fileTelemetry);
    const subdirectories = readdirSync(directory).sort();
    assert.deepEqual(subdirectories, ["logs", "metrics", "traces"]);
    const logFile = join(directory, "logs", readdirSync(join(directory, "logs"))[0]);
    assert.match(readFileSync(logFile, "utf8"), /"event":"cli\.command\.failed"/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }

  assert.equal(
    createTelemetryFromEnvironment({ NUXT_SKILLS_OBSERVABILITY_DIR: "bad\u0000path" }),
    null,
  );
});