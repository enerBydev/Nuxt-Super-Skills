import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ADAPTER_ERROR_CODES } from "@nuxt-skills/adapters";
import {
  COMMITTED_JSON,
  COMMITTED_MARKDOWN,
  DashboardError,
  exitCodeFor,
  findUnsafeReportContent,
  main,
  parseBenchmark,
  parseCliErrors,
  parseCoverage,
  parseCoverageText,
  parseEval,
  parseMcpErrors,
} from "../scripts/coverage-report.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(repoRoot, "scripts", "coverage-report.mjs");
const committedMarkdown = path.join(repoRoot, COMMITTED_MARKDOWN);
const committedJson = path.join(repoRoot, COMMITTED_JSON);

/* ------------------------------------------------------------------ */
/* Fixture artifact set                                                */
/* ------------------------------------------------------------------ */

const LCOV = [
  "TN:",
  "SF:src/a.mjs",
  "FN:1,a",
  "FNDA:2,a",
  "DA:1,2",
  "DA:2,0",
  "BRDA:2,0,0,1",
  "BRDA:2,0,1,0",
  "LH:1",
  "LF:2",
  "BRH:1",
  "BRF:2",
  "FNH:1",
  "FNF:1",
  "end_of_record",
  "SF:src/b.mjs",
  "DA:1,1",
  "LH:1",
  "LF:1",
  "end_of_record",
  "",
].join("\n");

const TEXT_COVERAGE = [
  "\u2139 start of coverage report",
  "\u2139 -------------------------------------------------------------",
  "\u2139 file                | line % | branch % | funcs % | uncovered lines",
  "\u2139 -------------------------------------------------------------",
  "\u2139 packages            |        |          |         |",
  "\u2139  core               |        |          |         |",
  "\u2139   src               |        |          |         |",
  "\u2139    a.ts             |  50.00 |    25.00 |   100.00 | 2",
  "\u2139  cli                |        |          |         |",
  "\u2139   b.ts              | 100.00 |   100.00 |   100.00 |",
  "\u2139 -------------------------------------------------------------",
  "\u2139 all files           |  66.67 |    50.00 |   100.00 |",
  "\u2139 -------------------------------------------------------------",
  "\u2139 end of coverage report",
  "",
].join("\n");

const EVAL_BASELINE = {
  schema: "nuxt-skills-eval-baseline",
  schemaVersion: 1,
  rankingVersion: "bm25-v1",
  registeredAt: "2026-12-19T00:00:00.000Z",
  reviewNote: "registered on /home/alice with an old token",
  querySet: { id: "golden", sha256: "a".repeat(64), queryCount: 10 },
  corpus: { documents: 3, chunks: 7, indexId: "sha256:" + "b".repeat(64) },
  metrics: { recallAt1: 0.5, recallAt3: 0.6, recallAt5: 0.7, recallAt10: 0.8, mrr: 0.55 },
  queries: { q1: { recallAt1: 1, reciprocalRank: 1 } },
  environment: { home: "/home/alice", token: "ghp" + "_" + "0123456789abcdefghijABCDEFGHIJ012345" },
};

const EVAL_REPORT = {
  schema: "nuxt-skills-eval-report",
  schemaVersion: 1,
  generatedBy: "scripts/eval.mjs",
  mode: "check",
  rankingVersion: "bm25-v1",
  set: { id: "golden", sha256: "c".repeat(64), queryCount: 10, positiveQueries: 8, negativeQueries: 2 },
  corpus: { documents: 3, chunks: 7, indexId: "sha256:" + "d".repeat(64) },
  metrics: { recallAt1: 0.4, recallAt3: 0.5, recallAt5: 0.6, recallAt10: 0.7, mrr: 0.45 },
  negative: { expected: 2, passed: 2 },
  queries: [],
  determinism: { identical: true, digests: ["sha256:" + "e".repeat(64)] },
};

const BENCHMARK_BASELINE = {
  schema: "nuxt-skills-benchmark-baseline",
  schemaVersion: 1,
  registeredAt: "2026-12-19T00:00:00.000Z",
  generatedBy: "scripts/benchmark.mjs --register",
  provisional: false,
  environment: { cpuModel: "Secret CPU", home: "/home/alice", fingerprint: "sha256:" + "f".repeat(64) },
  benchmarks: {
    zeta: { p50Ms: 2, p95Ms: 3, p99Ms: 3.5, betweenRunSpread: 0.1 },
    alpha: { p50Ms: 1, p95Ms: 2 },
  },
};

const BENCHMARK_REPORT = {
  schema: "nuxt-skills-benchmark",
  schemaVersion: 1,
  generatedAt: "2026-12-19T00:00:00.000Z",
  generatedBy: "scripts/benchmark.mjs",
  environment: { cpuModel: "Secret CPU", home: "/home/alice" },
  settings: { gateRatio: 1.2 },
  workload: { corpusFiles: 12 },
  validity: { valid: true, noiseFloor: 0.02, noiseCeiling: 0.1, reasons: [], warnings: [] },
  benchmarks: {
    "query-rank": { id: "query-rank", p50Ms: 0.5, p95Ms: 0.7, p99Ms: 0.9, samples: 100 },
  },
};

const CLI_ERRORS = {
  contractVersion: 1,
  global: [{ exit: 2, code: "USAGE_UNKNOWN_COMMAND" }],
  commands: {
    search: [
      { exit: 3, code: "NOT_FOUND_DOCUMENT" },
      { exit: 2, code: "QUERY_TOO_LONG" },
    ],
    doctor: [{ exit: 4, problemId: "SNAPSHOT_INVALID" }],
  },
  unreachable: {
    "global:6": "No CLI path throws ProtocolError.",
    "help:2": "Argument errors win over --help and are global.",
  },
};

const MCP_ERRORS = {
  contractVersion: 1,
  cases: [
    { id: "parse-error", kind: "rpc-error", code: -32700, message: "Parse error", dataCode: null },
    { id: "invalid-params", kind: "rpc-error", code: -32602, message: "Invalid params", dataCode: "INVALID_PARAMS" },
    { id: "tool-not-found", kind: "tool-error", message: "not found", dataCode: "NOT_FOUND_DOCUMENT" },
  ],
};

const ADAPTER_ERRORS = {
  contractVersion: 1,
  classes: { path: "unsafe path", write: "failed write" },
  codes: [
    { code: "ADAPTER_UNSAFE_PATH", class: "path" },
    { code: "ADAPTER_WRITE_FAILED", class: "write" },
  ],
};

const FILES = {
  "coverage/lcov.info": LCOV,
  "eval/baseline.json": JSON.stringify(EVAL_BASELINE, null, 2) + "\n",
  "benchmark/baseline.json": JSON.stringify(BENCHMARK_BASELINE, null, 2) + "\n",
  "packages/cli/contracts/v1/errors.json": JSON.stringify(CLI_ERRORS, null, 2) + "\n",
  "packages/mcp/contracts/v1/errors.json": JSON.stringify(MCP_ERRORS, null, 2) + "\n",
  "packages/adapters/contracts/v1/errors.json": JSON.stringify(ADAPTER_ERRORS, null, 2) + "\n",
};

function withRoot(t) {
  const root = mkdtempSync(path.join(tmpdir(), "nuxt-skills-dashboard-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFixture(root);
  return root;
}

function writeFixture(root, files = FILES) {
  for (const [relative, text] of Object.entries(files)) {
    const file = path.join(root, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text, "utf8");
  }
}

function run(args, options = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: options.cwd ?? repoRoot,
    encoding: "utf8",
    timeout: 60_000,
  });
}

function read(file) {
  return readFileSync(file, "utf8");
}

/* ------------------------------------------------------------------ */
/* Parsers                                                             */
/* ------------------------------------------------------------------ */

test("the coverage parser reads lcov counts and the Node text table paths", () => {
  const lcov = parseCoverage(LCOV);
  assert.equal(lcov.format, "lcov");
  assert.deepEqual(lcov.totals.lines, { covered: 2, total: 3, percent: 66.67 });
  assert.deepEqual(lcov.totals.branches, { covered: 1, total: 2, percent: 50 });
  assert.deepEqual(lcov.totals.functions, { covered: 1, total: 1, percent: 100 });
  assert.deepEqual(lcov.files.map((file) => file.path), ["src/a.mjs", "src/b.mjs"]);

  // One file covered by two test processes: hits merge, nothing is counted twice.
  const merged = parseCoverage(
    [
      "SF:src/a.mjs",
      "DA:1,1",
      "DA:2,0",
      "FNDA:1,a",
      "end_of_record",
      "SF:src/a.mjs",
      "DA:1,0",
      "DA:2,2",
      "FNDA:0,a",
      "end_of_record",
      "",
    ].join("\n"),
  );
  assert.deepEqual(merged.totals.lines, { covered: 2, total: 2, percent: 100 });
  assert.deepEqual(merged.totals.functions, { covered: 1, total: 1, percent: 100 });

  const text = parseCoverageText(TEXT_COVERAGE);
  assert.equal(text.format, "node-text");
  assert.deepEqual(text.files.map((file) => file.path), ["packages/cli/b.ts", "packages/core/src/a.ts"]);
  assert.deepEqual(text.totals.lines, { covered: null, total: null, percent: 66.67 });
});

test("both the registered baselines and fresh run reports are accepted", () => {
  assert.equal(parseEval(EVAL_BASELINE).artifact, "baseline");
  const report = parseEval(EVAL_REPORT);
  assert.equal(report.artifact, "run");
  assert.equal(report.set.positiveQueries, 8);
  assert.equal(parseBenchmark(BENCHMARK_BASELINE).provisional, false);
  assert.equal(parseBenchmark(BENCHMARK_REPORT).valid, true);
  assert.equal(parseCliErrors(CLI_ERRORS).classes.length, 3);
  assert.equal(parseMcpErrors(MCP_ERRORS).classes.length, 3);
});

/* ------------------------------------------------------------------ */
/* Reproducibility                                                     */
/* ------------------------------------------------------------------ */

test("the same artifact set renders byte-identical reports across runs and path spellings", (t) => {
  const root = withRoot(t);
  const first = run(["--root", root, "--out", "out/one.md", "--json-out", "out/one.json"]);
  assert.equal(first.status, 0, first.stderr);
  const second = run(["--root", root, "--out", "out/two.md", "--json-out", "out/two.json"]);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(read(path.join(root, "out/one.md")), read(path.join(root, "out/two.md")));
  assert.equal(read(path.join(root, "out/one.json")), read(path.join(root, "out/two.json")));

  const absolute = run([
    "--root", root,
    "--coverage", path.join(root, "coverage/lcov.info"),
    "--eval", path.join(root, "eval/baseline.json"),
    "--benchmark", path.join(root, "benchmark/baseline.json"),
    "--cli-errors", path.join(root, "packages/cli/contracts/v1/errors.json"),
    "--mcp-errors", path.join(root, "packages/mcp/contracts/v1/errors.json"),
    "--adapter-errors", path.join(root, "packages/adapters/contracts/v1/errors.json"),
    "--out", "out/three.md",
    "--json-out", "out/three.json",
  ]);
  assert.equal(absolute.status, 0, absolute.stderr);
  assert.equal(read(path.join(root, "out/one.md")), read(path.join(root, "out/three.md")));
  assert.equal(read(path.join(root, "out/one.json")), read(path.join(root, "out/three.json")));

  const elsewhere = run(["--root", root, "--out", "out/four.md", "--json-out", "out/four.json"], { cwd: tmpdir() });
  assert.equal(elsewhere.status, 0, elsewhere.stderr);
  assert.equal(read(path.join(root, "out/one.md")), read(path.join(root, "out/four.md")));

  // A pipe in a real POSIX file name must stay inside its table cell.
  writeFileSync(path.join(root, "coverage/lcov.info"), "SF:src/a|b.mjs\nDA:1,1\nLH:1\nLF:1\nend_of_record\n");
  const piped = run(["--root", root, "--out", "out/piped.md"]);
  assert.equal(piped.status, 0, piped.stderr);
  assert.ok(read(path.join(root, "out/piped.md")).includes("src/a\\|b.mjs"));
});

test("the report exposes coverage, recall@k, MRR, p50/p95 and errors by class", (t) => {
  const root = withRoot(t);
  const result = run(["--root", root, "--out", "out/report.md", "--json-out", "out/report.json"]);
  assert.equal(result.status, 0, result.stderr);
  const markdown = read(path.join(root, "out/report.md"));
  assert.match(markdown, /\| Lines \| 2 \| 3 \| 66\.67 \|/);
  assert.match(markdown, /\| recallAt1 \| 0\.500000 \|/);
  assert.match(markdown, /\| recallAt10 \| 0\.800000 \|/);
  assert.match(markdown, /\| mrr \| 0\.550000 \|/);
  assert.match(markdown, /\| alpha \| 1\.000 \| 2\.000 \| - \|/);
  assert.match(markdown, /\| zeta \| 2\.000 \| 3\.000 \| 3\.500 \|/);
  assert.match(markdown, /\| cli \| exit:2 \| 2 \| QUERY_TOO_LONG, USAGE_UNKNOWN_COMMAND \|/);
  assert.match(markdown, /\| mcp \| rpc:-32602 \| 1 \| INVALID_PARAMS \|/);
  assert.match(markdown, /\| adapters \| path \| 1 \| ADAPTER_UNSAFE_PATH \|/);
  assert.match(markdown, /\| cli \| 3 \| 4 \|/);

  const json = JSON.parse(read(path.join(root, "out/report.json")));
  assert.equal(json.schema, "nuxt-skills-quality-dashboard");
  assert.deepEqual(json.benchmark.benchmarks.map((row) => row.id), ["alpha", "zeta"]);
  assert.deepEqual(json.errors.mcp.classes.map((row) => row.class), ["rpc:-32700", "rpc:-32602", "tool:NOT_FOUND_DOCUMENT"]);
  assert.equal(json.artifacts.coverage.format, "lcov");
  assert.equal(json.artifacts.coverage.path, "coverage/lcov.info");
});

/* ------------------------------------------------------------------ */
/* Failure modes                                                       */
/* ------------------------------------------------------------------ */

test("a missing artifact fails with exit code 3 instead of inventing a value", (t) => {
  const root = withRoot(t);
  rmSync(path.join(root, "eval/baseline.json"));
  const result = run(["--root", root]);
  assert.equal(result.status, 3);
  assert.match(result.stderr, /ARTIFACT_MISSING: eval: artifact not found: eval\/baseline\.json/);
});

test("--check passes on a fresh report, detects drift and reports a missing committed copy", (t) => {
  const root = withRoot(t);
  const evidence = path.join(root, "docs/internal/evidence/ISS-M5-004");
  mkdirSync(evidence, { recursive: true });
  const generated = run([
    "--root", root,
    "--out", COMMITTED_MARKDOWN,
    "--json-out", COMMITTED_JSON,
  ]);
  assert.equal(generated.status, 0, generated.stderr);

  const clean = run(["--root", root, "--check"]);
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /check: docs\/internal\/evidence\/ISS-M5-004\/QUALITY-DASHBOARD\.md is up to date/);
  assert.match(clean.stdout, /check: docs\/internal\/evidence\/ISS-M5-004\/quality-dashboard\.json is up to date/);

  appendFileSync(
    path.join(root, "coverage/lcov.info"),
    "SF:src/c.mjs\nDA:1,1\nLH:1\nLF:1\nend_of_record\n",
  );
  const drift = run(["--root", root, "--check"]);
  assert.equal(drift.status, 1);
  assert.match(drift.stderr, /DRIFT in docs\/internal\/evidence\/ISS-M5-004\/QUALITY-DASHBOARD\.md at line \d+/);

  rmSync(path.join(evidence, "QUALITY-DASHBOARD.md"));
  const missing = run(["--root", root, "--check"]);
  assert.equal(missing.status, 3);
  assert.match(missing.stderr, /committed report not found/);
});

test("usage errors exit 2 and --help exits 0", () => {
  const usage = run(["--not-a-flag"]);
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /USAGE: unknown argument/);
  const help = run(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: node scripts\/coverage-report\.mjs/);
});

/* ------------------------------------------------------------------ */
/* Privacy                                                             */
/* ------------------------------------------------------------------ */

test("no secret or private path reaches the report", (t) => {
  const root = withRoot(t);
  const result = run(["--root", root, "--out", "out/report.md", "--json-out", "out/report.json"]);
  assert.equal(result.status, 0, result.stderr);
  const markdown = read(path.join(root, "out/report.md"));
  const json = read(path.join(root, "out/report.json"));
  for (const text of [markdown, json]) {
    assert.equal(findUnsafeReportContent(text), null);
    assert.doesNotMatch(text, /\/home\/alice/);
    assert.doesNotMatch(text, /ghp_/);
    assert.doesNotMatch(text, /Secret CPU/);
    assert.doesNotMatch(text, /2026-12-19T00:00:00/);
  }
});

test("an unsafe generated value is refused, and absolute coverage paths are rejected", (t) => {
  const root = withRoot(t);
  writeFileSync(
    path.join(root, "packages/cli/contracts/v1/errors.json"),
    JSON.stringify({ global: [{ exit: 2, code: "AKIA" + "ABCDEFGHIJKLMNOP" }], commands: {} }, null, 2),
  );
  const unsafe = run(["--root", root]);
  assert.equal(unsafe.status, 4);
  assert.match(unsafe.stderr, /REPORT_UNSAFE: .*AWS access key/);

  writeFixture(root);
  writeFileSync(path.join(root, "coverage/lcov.info"), "SF:/home/alice/project/src/a.mjs\nDA:1,1\nend_of_record\n");
  const absolute = run(["--root", root]);
  assert.equal(absolute.status, 4);
  assert.match(absolute.stderr, /ARTIFACT_MALFORMED: coverage: file paths must be POSIX-relative/);
});

/* ------------------------------------------------------------------ */
/* Malformed artifacts                                                 */
/* ------------------------------------------------------------------ */

test("malformed or unsupported artifacts are rejected with exit code 4", (t) => {
  const cases = [
    ["unsupported coverage", "coverage/lcov.info", "not a coverage report\n", /unsupported format/],
    ["invalid DA count", "coverage/lcov.info", LCOV.replace("DA:1,2", "DA:x,2"), /DA line number/],
    ["inconsistent summary", "coverage/lcov.info", LCOV.replace("LH:1", "LH:2"), /declares LH=2/],
    ["eval without MRR", "eval/baseline.json", JSON.stringify({ ...EVAL_BASELINE, metrics: { recallAt1: 1, recallAt3: 1, recallAt5: 1, recallAt10: 1 } }), /metrics\.mrr/],
    ["eval query counts out of range", "eval/baseline.json", JSON.stringify({ ...EVAL_REPORT, set: { ...EVAL_REPORT.set, positiveQueries: 11 } }), /positiveQueries must be between 0 and queryCount/],
    ["benchmark p95 below p50", "benchmark/baseline.json", JSON.stringify({ ...BENCHMARK_BASELINE, benchmarks: { alpha: { p50Ms: 2, p95Ms: 1 } } }), /p95Ms must be >= p50Ms/],
    ["CLI exit out of range", "packages/cli/contracts/v1/errors.json", JSON.stringify({ global: [{ exit: 9, code: "USAGE_UNKNOWN_COMMAND" }], commands: {} }), /invalid exit code/],
    ["duplicate MCP case", "packages/mcp/contracts/v1/errors.json", JSON.stringify({ cases: [MCP_ERRORS.cases[0], MCP_ERRORS.cases[0]] }), /duplicate case id/],
    ["undocumented adapter class", "packages/adapters/contracts/v1/errors.json", JSON.stringify({ contractVersion: 1, classes: { path: "p" }, codes: [{ code: "ADAPTER_WRITE_FAILED", class: "write" }] }), /undocumented class write/],
  ];
  for (const [name, relative, text, expected] of cases) {
    const root = withRoot(t);
    writeFileSync(path.join(root, relative), text, "utf8");
    const result = run(["--root", root]);
    assert.equal(result.status, 4, name + ": " + result.stderr);
    assert.match(result.stderr, /ARTIFACT_MALFORMED/, name);
    assert.match(result.stderr, expected, name);
  }
});

/* ------------------------------------------------------------------ */
/* Committed artifacts and reports                                     */
/* ------------------------------------------------------------------ */

test("the adapter taxonomy matches the exported adapter error codes", () => {
  const taxonomy = JSON.parse(read(path.join(repoRoot, "packages/adapters/contracts/v1/errors.json")));
  const documented = taxonomy.codes.map((entry) => entry.code).sort();
  assert.deepEqual(documented, [...ADAPTER_ERROR_CODES].sort());
  for (const entry of taxonomy.codes) assert.ok(Object.hasOwn(taxonomy.classes, entry.class), entry.code);
});

test("the committed dashboard is reproducible from its recorded artifacts", (t) => {
  if (!existsSync(committedMarkdown) || !existsSync(committedJson)) {
    // The committed report lives in the private docs submodule; a public-only
    // checkout has no copy to verify.
    t.skip("docs/internal is not checked out");
    return;
  }
  const markdown = read(committedMarkdown);
  const json = read(committedJson);
  assert.equal(findUnsafeReportContent(markdown), null);
  assert.equal(findUnsafeReportContent(json), null);
  const report = JSON.parse(json);
  assert.equal(report.schema, "nuxt-skills-quality-dashboard");
  assert.equal(report.schemaVersion, 1);
  assert.deepEqual(Object.keys(report.artifacts), ["coverage", "eval", "benchmark", "cliErrors", "mcpErrors", "adapterErrors"]);
});

test("main is callable in process and its errors map to the documented exit codes", (t) => {
  const root = withRoot(t);
  const logs = [];
  assert.equal(main(["--root", root], { log: (line) => logs.push(line) }), 0);
  assert.match(logs.join("\n"), /# Quality dashboard/);
  assert.throws(
    () => main(["--root", root, "--check", "--out", "missing.md"]),
    (error) => error instanceof DashboardError && error.code === "ARTIFACT_MISSING" && exitCodeFor(error.code) === 3,
  );
});
