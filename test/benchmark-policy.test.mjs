import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BASELINE_SCHEMA,
  DEFAULT_GATE_RATIO,
  DEFAULT_NOISE_CEILING,
  SCHEMA_VERSION,
  evaluateGate,
  quantile,
  summarizeSamples,
  validateBaseline,
} from "../scripts/benchmark.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(path.join(repoRoot, "scripts", "benchmark.mjs"), "utf8");
const baseline = JSON.parse(readFileSync(path.join(repoRoot, "benchmark", "baseline.json"), "utf8"));

function runBenchmark(args) {
  return spawnSync(process.execPath, ["scripts/benchmark.mjs", ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 120_000,
  });
}

/* ------------------------------------------------------------------ */
/* Methodology                                                        */
/* ------------------------------------------------------------------ */

test("the benchmark never imports the network", () => {
  for (const forbidden of [
    "node:http",
    "node:https",
    "node:net",
    "node:dns",
    "node:tls",
    "node:http2",
    "node:dgram",
    "undici",
    "node-fetch",
  ]) {
    assert.ok(!source.includes(forbidden), "network module referenced: " + forbidden);
  }
  assert.doesNotMatch(source, /\bfetch\s*\(/, "fetch() must not be called");
});

test("the benchmark uses deterministic fixture inputs", () => {
  assert.match(source, /packages", "core", "test", "fixtures", "corpus"/);
  assert.doesNotMatch(source, /Math\.random/, "no random inputs");
  assert.doesNotMatch(source, /randomUUID/, "no random IDs");
  assert.doesNotMatch(source, /https?:\/\//, "no remote input");
});

test("quantiles use the documented R-7 interpolation", () => {
  assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5);
  assert.ok(Math.abs(quantile([1, 2, 3, 4], 0.95) - 3.85) < 1e-12);
  assert.equal(quantile([10], 0.99), 10);
  assert.throws(() => quantile([], 0.5), /non-empty/);
  assert.throws(() => quantile([1], 2), /0\.\.1/);
});

test("a summary reports p50, p95, p99, min, max and mean", () => {
  const summary = summarizeSamples([4, 1, 3, 2, 5]);
  assert.equal(summary.count, 5);
  assert.equal(summary.p50Ms, 3);
  assert.equal(summary.p95Ms, 4.8);
  assert.equal(summary.p99Ms, 4.96);
  assert.equal(summary.minMs, 1);
  assert.equal(summary.maxMs, 5);
  assert.equal(summary.meanMs, 3);
});

/* ------------------------------------------------------------------ */
/* Baseline and gate                                                  */
/* ------------------------------------------------------------------ */

test("the registered baseline follows the baseline schema", () => {
  assert.deepEqual(validateBaseline(baseline), []);
  assert.equal(baseline.schema, BASELINE_SCHEMA);
  assert.equal(baseline.schemaVersion, SCHEMA_VERSION);
  assert.equal(baseline.provisional, false, "the baseline needs at least three valid runs");
  assert.ok(baseline.validRuns >= 3);
  assert.ok(baseline.runsUsed >= 3);
  assert.match(baseline.environment.fingerprint, /^sha256:[0-9a-f]{64}$/);
  assert.ok(Object.keys(baseline.benchmarks).length >= 6);
  for (const [id, entry] of Object.entries(baseline.benchmarks)) {
    assert.ok(entry.p50Ms > 0, id);
    assert.ok(entry.p95Ms >= entry.p50Ms, id);
  }
});

test("a malformed baseline is rejected with the offending field", () => {
  const broken = JSON.parse(JSON.stringify(baseline));
  broken.schemaVersion = 99;
  broken.environment.fingerprint = "not-a-fingerprint";
  broken.benchmarks["index-build"].p50Ms = -1;
  const errors = validateBaseline(broken);
  assert.ok(errors.some((error) => error.includes("schemaVersion")));
  assert.ok(errors.some((error) => error.includes("fingerprint")));
  assert.ok(errors.some((error) => error.includes("index-build.p50Ms")));
  assert.deepEqual(validateBaseline(null), ["baseline must be a JSON object"]);
});

test("a threshold cannot exist without a baseline", () => {
  assert.throws(
    () => evaluateGate(null, { benchmarks: {} }),
    (error) => error instanceof Error && error.code === "BASELINE_REQUIRED",
  );
  const result = runBenchmark(["--fail-on-regression", "--iterations", "3", "--no-mcp"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /baseline/);
});

const syntheticBaseline = {
  schema: BASELINE_SCHEMA,
  schemaVersion: SCHEMA_VERSION,
  provisional: true,
  environment: { fingerprint: "sha256:" + "a".repeat(64) },
  benchmarks: {
    "index-build": { p50Ms: 10, p95Ms: 20 },
    "query-rank": { p50Ms: 1, p95Ms: 2 },
  },
};

function syntheticReport(p50Ms, options = {}) {
  return {
    environment: { fingerprint: options.fingerprint ?? syntheticBaseline.environment.fingerprint },
    validity: { valid: options.valid ?? true, noiseFloor: 0.04, noiseCeiling: DEFAULT_NOISE_CEILING },
    benchmarks: {
      "index-build": { p50Ms },
      "query-rank": { p50Ms: 1 },
    },
  };
}

test("normal noise passes and a 20%+ regression fails", () => {
  assert.equal(evaluateGate(syntheticBaseline, syntheticReport(10.5)).status, "pass");
  assert.equal(evaluateGate(syntheticBaseline, syntheticReport(12.0001)).status, "fail");
  // Exactly 1.20 is the documented boundary: the gate fails only above it.
  assert.equal(evaluateGate(syntheticBaseline, syntheticReport(12)).status, "pass");
  const gate = evaluateGate(syntheticBaseline, syntheticReport(12.0001));
  assert.deepEqual(gate.regressions, ["index-build"]);
  assert.equal(gate.threshold, DEFAULT_GATE_RATIO);
});

test("a simulated 20% regression is applied before the comparison", () => {
  const simulated = evaluateGate(syntheticBaseline, syntheticReport(10), { simulateRegression: 1.2 });
  assert.equal(simulated.rows.find((row) => row.id === "index-build").ratio, 1.2);
  assert.equal(simulated.status, "pass", "the exact boundary passes by the strict rule");
  const over = evaluateGate(syntheticBaseline, syntheticReport(10.01), { simulateRegression: 1.2 });
  assert.equal(over.status, "fail");
  assert.equal(over.simulatedRegression, 1.2);
});

test("an invalid run or a foreign environment is inconclusive, never a false pass", () => {
  const noisy = evaluateGate(syntheticBaseline, syntheticReport(30, { valid: false }));
  assert.equal(noisy.status, "inconclusive");
  assert.match(noisy.reasons.join(" "), /not valid/);
  const foreign = evaluateGate(
    syntheticBaseline,
    syntheticReport(30, { fingerprint: "sha256:" + "b".repeat(64) }),
  );
  assert.equal(foreign.status, "inconclusive");
  assert.match(foreign.reasons.join(" "), /fingerprint/);
  // The simulation is deterministic and bypasses the noise guard on purpose.
  const simulated = evaluateGate(syntheticBaseline, syntheticReport(30, { valid: false }), { simulateRegression: 1.2 });
  assert.equal(simulated.status, "fail");
});

test("an unreliable baseline row is reported but never gated", () => {
  const unstable = {
    ...syntheticBaseline,
    benchmarks: {
      ...syntheticBaseline.benchmarks,
      "index-build": { ...syntheticBaseline.benchmarks["index-build"], betweenRunSpread: 0.5 },
    },
  };
  const ok = evaluateGate(unstable, syntheticReport(10.1));
  assert.equal(ok.status, "pass");
  assert.equal(ok.rows.find((row) => row.id === "index-build").reliable, false);
  assert.deepEqual(ok.unreliable, ["index-build"]);
  assert.match(ok.reasons.join(" "), /reported but not gated/);
  const regressed = evaluateGate(unstable, syntheticReport(20));
  assert.equal(regressed.status, "inconclusive");
  assert.deepEqual(regressed.regressions, []);
  assert.deepEqual(regressed.unreliableRegressions, ["index-build"]);
});

/* ------------------------------------------------------------------ */
/* CI wiring                                                          */
/* ------------------------------------------------------------------ */

test("ci.yml runs the benchmark against the baseline and uploads the artifact", () => {
  const ci = readFileSync(path.join(repoRoot, ".github", "workflows", "ci.yml"), "utf8");
  assert.match(ci, /^ {2}benchmark:$/m);
  assert.match(
    ci,
    /node scripts\/benchmark\.mjs --baseline benchmark\/baseline\.json --fail-on-regression --json-out/,
  );
  assert.match(ci, /actions\/upload-artifact@[0-9a-f]{40} # v\d+\.\d+\.\d+/);
  assert.match(ci, /name: benchmark-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}/);
});

/* ------------------------------------------------------------------ */
/* CLI end-to-end wiring                                              */
/* ------------------------------------------------------------------ */

test("the CLI gate fails above the baseline and passes below it", () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "nuxt-skills-benchmark-policy-"));
  try {
    const runFile = path.join(scratch, "run.json");
    const baselineFile = path.join(scratch, "baseline.json");
    const first = runBenchmark([
      "--only", "corpus-load", "--iterations", "5", "--warmup", "1", "--no-mcp",
      "--noise-ceiling", "0.99", "--json-out", runFile,
    ]);
    assert.equal(first.status, 0, first.stderr);
    const report = JSON.parse(readFileSync(runFile, "utf8"));
    const measured = report.benchmarks["corpus-load"];
    const baselineOf = (factor) => ({
      schema: BASELINE_SCHEMA,
      schemaVersion: SCHEMA_VERSION,
      provisional: true,
      environment: report.environment,
      benchmarks: {
        "corpus-load": { p50Ms: measured.p50Ms * factor, p95Ms: measured.p95Ms * factor },
      },
    });
    const run = () => runBenchmark([
      "--only", "corpus-load", "--iterations", "5", "--warmup", "1", "--no-mcp",
      "--noise-ceiling", "0.99", "--baseline", baselineFile, "--fail-on-regression",
    ]);

    // A baseline 100x faster than the measured code: any real run regresses.
    writeFileSync(baselineFile, JSON.stringify(baselineOf(0.01)) + "\n", "utf8");
    const failing = run();
    assert.equal(failing.status, 1, failing.stdout + failing.stderr);

    // A baseline 100x slower: the same code passes.
    writeFileSync(baselineFile, JSON.stringify(baselineOf(100)) + "\n", "utf8");
    const passing = run();
    assert.equal(passing.status, 0, passing.stdout + passing.stderr);
    assert.match(passing.stdout, /baseline: PASS/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
