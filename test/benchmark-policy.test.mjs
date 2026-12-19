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
  composeBaseline,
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
  assert.ok(baseline.validRuns >= 3);
  assert.ok(baseline.runsUsed >= 3);
  assert.match(baseline.environment.fingerprint, /^sha256:[0-9a-f]{64}$/);
  assert.ok(Object.keys(baseline.benchmarks).length >= 6);
  const ceiling = baseline.settings.noiseCeiling;
  const unreliable = Object.entries(baseline.benchmarks)
    .filter(([, entry]) => typeof entry.betweenRunSpread !== "number" || entry.betweenRunSpread > ceiling)
    .map(([id]) => id);
  // Policy invariant: a baseline with noisy rows can only be provisional.
  assert.equal(
    baseline.provisional,
    unreliable.length > 0 || baseline.validRuns < 3,
    "noisy rows must make the baseline provisional",
  );
  if (baseline.provisional) {
    assert.ok(Array.isArray(baseline.provisionalReasons) && baseline.provisionalReasons.length > 0);
    assert.deepEqual(baseline.stability.unreliableBenchmarks, unreliable);
  }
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

const SYNTHETIC_WORKLOAD = { units: 12, chunks: 45, indexTerms: 360 };

const syntheticBaseline = {
  schema: BASELINE_SCHEMA,
  schemaVersion: SCHEMA_VERSION,
  provisional: false,
  environment: { fingerprint: "sha256:" + "a".repeat(64) },
  workload: SYNTHETIC_WORKLOAD,
  benchmarks: {
    "index-build": { p50Ms: 10, p95Ms: 20, betweenRunSpread: 0.02, betweenRunSpreadP95: 0.02, runP50Ms: [10, 10, 10] },
    "query-rank": { p50Ms: 1, p95Ms: 2, betweenRunSpread: 0.02, betweenRunSpreadP95: 0.02, runP50Ms: [1, 1, 1] },
  },
};

function syntheticReport(p50Ms, options = {}) {
  return {
    environment: { fingerprint: options.fingerprint ?? syntheticBaseline.environment.fingerprint },
    workload: options.workload ?? SYNTHETIC_WORKLOAD,
    validity: { valid: options.valid ?? true, noiseFloor: 0.04, noiseCeiling: DEFAULT_NOISE_CEILING },
    benchmarks: {
      "index-build": { p50Ms, p95Ms: p50Ms * 2 },
      "query-rank": { p50Ms: p50Ms / 10, p95Ms: p50Ms / 5 },
    },
  };
}

test("normal noise passes and the 20% budget fails", () => {
  assert.equal(evaluateGate(syntheticBaseline, syntheticReport(10.5)).status, "pass");
  assert.equal(evaluateGate(syntheticBaseline, syntheticReport(11.9)).status, "pass");
  // The budget is consumed at 20%: 1.20 fails, 1.19 passes.
  assert.equal(evaluateGate(syntheticBaseline, syntheticReport(12)).status, "fail");
  assert.equal(evaluateGate(syntheticBaseline, syntheticReport(12.0001)).status, "fail");
  const gate = evaluateGate(syntheticBaseline, syntheticReport(12));
  assert.deepEqual(gate.regressions, ["index-build", "query-rank"]);
  assert.equal(gate.threshold, DEFAULT_GATE_RATIO);
});

test("a simulated 20% regression fails the gate", () => {
  const simulated = evaluateGate(syntheticBaseline, syntheticReport(10), { simulateRegression: 1.2 });
  assert.equal(simulated.rows.find((row) => row.id === "index-build").ratio, 1.2);
  assert.equal(simulated.status, "fail", "exactly 20% consumes the budget");
  const below = evaluateGate(syntheticBaseline, syntheticReport(9.9), { simulateRegression: 1.2 });
  assert.ok(below.rows.find((row) => row.id === "index-build").ratio < 1.2);
  assert.equal(below.status, "pass");
  assert.equal(simulated.simulatedRegression, 1.2);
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

test("an unreliable baseline row makes the gate inconclusive", () => {
  const unstable = {
    ...syntheticBaseline,
    benchmarks: {
      ...syntheticBaseline.benchmarks,
      "index-build": {
        ...syntheticBaseline.benchmarks["index-build"],
        betweenRunSpread: 0.5,
        betweenRunSpreadP95: 0.5,
      },
    },
  };
  const ok = evaluateGate(unstable, syntheticReport(10.1));
  assert.equal(ok.status, "inconclusive");
  assert.equal(ok.rows.find((row) => row.id === "index-build").reliable, false);
  assert.deepEqual(ok.unreliable, ["index-build"]);
  assert.match(ok.reasons.join(" "), /not gated/);
  // Only the unreliable row regresses: never a PASS, never a claimed failure.
  const onlyUnreliable = syntheticReport(20);
  onlyUnreliable.benchmarks["query-rank"] = { p50Ms: 1 };
  const regressed = evaluateGate(unstable, onlyUnreliable);
  assert.equal(regressed.status, "inconclusive");
  assert.deepEqual(regressed.regressions, []);
  assert.deepEqual(regressed.unreliableRegressions, ["index-build"]);
  // A reliable row above budget still fails the gate.
  assert.equal(evaluateGate(unstable, syntheticReport(20)).status, "fail");
});

test("an empty baseline is rejected and can never pass", () => {
  const empty = { ...syntheticBaseline, benchmarks: {} };
  const errors = validateBaseline(empty);
  assert.ok(errors.some((error) => error.includes("must not be empty")));
  assert.throws(
    () => evaluateGate(empty, syntheticReport(10)),
    (error) => error instanceof Error && error.code === "BASELINE_INVALID",
  );
});

test("a baseline with no row measured in this run is inconclusive", () => {
  const other = { ...syntheticBaseline, benchmarks: { "mcp-roundtrip": { p50Ms: 5, p95Ms: 6, betweenRunSpread: 0.02, runP50Ms: [5, 5, 5] } } };
  const gate = evaluateGate(other, syntheticReport(10));
  assert.equal(gate.status, "inconclusive");
  assert.deepEqual(gate.missing, ["mcp-roundtrip"]);
  assert.match(gate.reasons.join(" "), /not measured/);
});

test("a provisional baseline is always inconclusive", () => {
  const provisional = { ...syntheticBaseline, provisional: true };
  const gate = evaluateGate(provisional, syntheticReport(100));
  assert.equal(gate.status, "inconclusive");
  assert.match(gate.reasons.join(" "), /provisional/);
  // Even the simulation cannot turn a provisional baseline into a failure.
  const simulated = evaluateGate(provisional, syntheticReport(100), { simulateRegression: 1.2 });
  assert.equal(simulated.status, "inconclusive");
});

test("a provisional baseline reports its recorded reasons, not a generic run count", () => {
  const provisional = {
    ...syntheticBaseline,
    provisional: true,
    provisionalReasons: ["rows above the noise ceiling: index-build"],
  };
  const gate = evaluateGate(provisional, syntheticReport(10));
  assert.equal(gate.status, "inconclusive");
  assert.match(gate.reasons.join(" "), /rows above the noise ceiling: index-build/);
  assert.doesNotMatch(gate.reasons.join(" "), /fewer than three valid runs/);
});

test("the query-rank workload names the shipped search entry point", () => {
  assert.match(source, /query-rank\s+parseQuery \+ searchDocuments/);
  assert.match(source, /workload: "parseQuery \+ searchDocuments\(6 queries, limit 50\)"/);
  assert.doesNotMatch(source, /parseQuery \+ rankIndex/);
});

test("a non-provisional baseline must carry per-run p50s", () => {
  const withoutRuns = JSON.parse(JSON.stringify(syntheticBaseline));
  delete withoutRuns.benchmarks["index-build"].runP50Ms;
  assert.ok(validateBaseline(withoutRuns).some((error) => error.includes("runP50Ms is required")));
  withoutRuns.benchmarks["index-build"].runP50Ms = [10, 10];
  assert.ok(validateBaseline(withoutRuns).some((error) => error.includes("at least three runs")));
});

test("the registered baseline records per-run p50, p95 and p99", () => {
  for (const [id, entry] of Object.entries(baseline.benchmarks)) {
    for (const field of ["runP50Ms", "runP95Ms", "runP99Ms"]) {
      assert.ok(Array.isArray(entry[field]), id + " " + field);
      assert.equal(entry[field].length, baseline.runsUsed, id + " " + field);
    }
  }
});

test("a workload mismatch is inconclusive, never a silent pass", () => {
  const changed = syntheticReport(10.5, { workload: { units: 13, chunks: 45, indexTerms: 360 } });
  const gate = evaluateGate(syntheticBaseline, changed);
  assert.equal(gate.status, "inconclusive");
  assert.equal(gate.workloadMatch, false);
  assert.match(gate.reasons.join(" "), /workload/);
});

test("a baseline row missing from the run is inconclusive", () => {
  const partial = syntheticReport(10.5);
  delete partial.benchmarks["query-rank"];
  const gate = evaluateGate(syntheticBaseline, partial);
  assert.equal(gate.status, "inconclusive");
  assert.deepEqual(gate.missing, ["query-rank"]);
  assert.match(gate.reasons.join(" "), /not measured/);
});

test("a non-numeric between-run spread is invalid, not reliable", () => {
  const broken = JSON.parse(JSON.stringify(syntheticBaseline));
  broken.benchmarks["index-build"].betweenRunSpread = "0.02";
  broken.benchmarks["index-build"].betweenRunSpreadP95 = "0.02";
  const errors = validateBaseline(broken);
  assert.ok(errors.some((error) => error.includes("betweenRunSpread")));
  assert.ok(errors.some((error) => error.includes("betweenRunSpreadP95")));
});

test("a p95 regression fails even when p50 is within budget (REQ-NF-006)", () => {
  const report = syntheticReport(10);
  report.benchmarks["index-build"].p95Ms = 30;
  const gate = evaluateGate(syntheticBaseline, report);
  const row = gate.rows.find((entry) => entry.id === "index-build");
  assert.equal(row.status, "ok");
  assert.equal(row.p95Status, "regressed");
  assert.equal(gate.status, "fail");
  assert.deepEqual(gate.regressions, ["index-build"]);
  // An unmeasured p95 is reported as not gated, never as a pass.
  delete report.benchmarks["index-build"].p95Ms;
  const unmeasured = evaluateGate(syntheticBaseline, report);
  assert.equal(unmeasured.rows.find((entry) => entry.id === "index-build").p95Reliable, false);
  assert.match(unmeasured.reasons.join(" "), /p95 not gated/);
});

test("a baseline with no gateable row says so explicitly", () => {
  const noisy = {
    ...syntheticBaseline,
    benchmarks: Object.fromEntries(
      Object.entries(syntheticBaseline.benchmarks).map(([id, entry]) => [
        id,
        { ...entry, betweenRunSpread: 0.5, betweenRunSpreadP95: 0.5 },
      ]),
    ),
  };
  const gate = evaluateGate(noisy, syntheticReport(10));
  assert.equal(gate.status, "inconclusive");
  assert.equal(gate.gateableRows, 0);
  assert.equal(gate.p95GateableRows, 0);
  assert.match(gate.reasons.join(" "), /no gateable rows/);
});

test("registration marks a baseline provisional when a row exceeds the noise ceiling", () => {
  const makeRun = (p50) => ({
    validity: { valid: true },
    environment: { fingerprint: "sha256:" + "a".repeat(64) },
    settings: { noiseCeiling: 0.1 },
    workload: { units: 1, chunks: 1 },
    benchmarks: {
      "index-build": { p50Ms: p50, p95Ms: p50 * 2, p99Ms: p50 * 3, laneRatio: 0.01, samples: 10 },
    },
  });
  const noisy = [makeRun(10), makeRun(12), makeRun(14)];
  const marked = composeBaseline(noisy, noisy, { runs: 3, noiseCeiling: 0.1 });
  assert.equal(marked.provisional, true);
  assert.match(marked.provisionalReasons.join(" "), /above the noise ceiling: index-build/);
  assert.deepEqual(marked.stability.unreliableBenchmarks, ["index-build"]);
  assert.equal(validateBaseline(marked).length, 0);

  const stable = [10, 10.2, 10.1].map(makeRun);
  const clean = composeBaseline(stable, stable, { runs: 3, noiseCeiling: 0.1 });
  assert.equal(clean.provisional, false);
  assert.deepEqual(clean.provisionalReasons, []);
});

test("a missing baseline file is a policy error, not a stack trace", () => {
  const result = runBenchmark([
    "--baseline", path.join(tmpdir(), "nuxt-skills-missing-baseline-" + process.pid + ".json"),
    "--fail-on-regression", "--iterations", "3", "--no-mcp",
  ]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /baseline file not found/);
  assert.doesNotMatch(result.stderr, /\n\s+at /);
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
      provisional: false,
      environment: report.environment,
      workload: report.workload,
      benchmarks: {
        "corpus-load": {
          p50Ms: measured.p50Ms * factor,
          p95Ms: measured.p95Ms * factor,
          betweenRunSpread: 0.01,
          runP50Ms: [measured.p50Ms, measured.p50Ms, measured.p50Ms],
        },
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

test("a single-run baseline is provisional and cannot gate", () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "nuxt-skills-benchmark-policy-"));
  try {
    const baselineFile = path.join(scratch, "single.json");
    const register = runBenchmark([
      "--register", "--baseline", baselineFile, "--runs", "1", "--allow-provisional",
      "--only", "corpus-load", "--iterations", "3", "--warmup", "1", "--no-mcp",
    ]);
    assert.equal(register.status, 0, register.stdout + register.stderr);
    const single = JSON.parse(readFileSync(baselineFile, "utf8"));
    assert.equal(single.provisional, true, "one run is never a clean baseline");
    assert.equal(single.benchmarks["corpus-load"].betweenRunSpread, null);
    assert.equal(single.benchmarks["corpus-load"].runP50Ms.length, 1);

    const gate = runBenchmark([
      "--only", "corpus-load", "--iterations", "3", "--warmup", "1", "--no-mcp",
      "--noise-ceiling", "0.99", "--baseline", baselineFile, "--fail-on-regression",
    ]);
    assert.equal(gate.status, 0, gate.stdout + gate.stderr);
    assert.match(gate.stdout, /baseline: INCONCLUSIVE/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
