import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  activateSession,
  buildSnapshot,
  indexDocuments,
  openSnapshotContext,
  resolveConfig,
} from "../packages/core/dist/index.js";
import {
  BASELINE_SCHEMA,
  BASELINE_PATH,
  GOLDEN_PATH,
  HOLDOUT_BASELINE_PATH,
  HOLDOUT_PATH,
  METRIC_KEYS,
  QUERY_CATEGORIES,
  SCHEMA_VERSION,
  buildEvalState,
  checkDeterminism,
  compareWithBaseline,
  createBaseline,
  evaluateQuerySet,
  findHoldoutLeaks,
  findPrivateData,
  findSetOverlap,
  loadQuerySet,
  parseArgs,
  querySetDigest,
  scoreHits,
  validateBaseline,
  validateQuerySet,
} from "../scripts/eval.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(path.join(repoRoot, "scripts", "eval.mjs"), "utf8");
const golden = loadQuerySet(GOLDEN_PATH);
const holdout = loadQuerySet(HOLDOUT_PATH);
const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));

function runEval(args) {
  return spawnSync(process.execPath, ["scripts/eval.mjs", ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 180_000,
  });
}

/* ------------------------------------------------------------------ */
/* Methodology                                                        */
/* ------------------------------------------------------------------ */

test("the harness never imports or calls the network", () => {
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

test("the harness reads only the checked-in corpus and query sets", () => {
  assert.match(source, /join\(EVAL_DIR, "golden\.json"\)/);
  assert.match(source, /join\(EVAL_DIR, "holdout\.json"\)/);
  assert.match(source, /join\(EVAL_DIR, "baseline\.json"\)/);
  assert.doesNotMatch(source, /Math\.random/);
  assert.doesNotMatch(source, /randomUUID/);
  assert.doesNotMatch(source, /https?:\/\//);
});

/* ------------------------------------------------------------------ */
/* Metrics on a hand-built tiny case                                   */
/* ------------------------------------------------------------------ */

function tinyState() {
  const documents = [
    { id: "alpha", unitPath: "content/alpha.md", kind: "skill", skill: "demo", sourceIds: [], licence: "MIT", sha256: "a".repeat(64), bytes: 1 },
    { id: "beta", unitPath: "content/beta.md", kind: "skill", skill: "demo", sourceIds: [], licence: "MIT", sha256: "b".repeat(64), bytes: 1 },
  ];
  const texts = new Map([
    ["alpha", "nuxt routing middleware pages layouts"],
    ["beta", "nitro server handler"],
  ]);
  const search = indexDocuments({
    documents,
    readText: (document) => texts.get(document.id),
  });
  return {
    search,
    documentIds: new Set(documents.map((document) => document.id)),
    chunkIds: new Set(search.chunks.map((chunk) => chunk.chunkId)),
    chunkCount: search.chunks.length,
  };
}

function tinyQuerySet() {
  return {
    id: "tiny",
    queries: [
      { id: "q-routing", query: "routing", category: "routing", provenance: ["skills/SKILL.md"], relevant: ["alpha"] },
      { id: "q-middleware", query: "middleware", category: "routing", provenance: ["skills/SKILL.md"], relevant: ["alpha", "beta"] },
      { id: "q-server", query: "server", category: "server", provenance: ["skills/SKILL.md"], relevant: ["beta"] },
      { id: "q-none", query: "unknownterm", category: "edge", provenance: ["skills/SKILL.md"], relevant: ["alpha"] },
      { id: "q-empty", query: "the and of", category: "edge", provenance: ["skills/SKILL.md"], relevant: [], expectedEmpty: true },
    ],
  };
}

test("recall@k and MRR are computed with known values", () => {
  const evaluation = evaluateQuerySet(tinyState(), tinyQuerySet());
  const byId = Object.fromEntries(evaluation.rows.map((row) => [row.id, row]));
  assert.equal(byId["q-routing"].metrics.recallAt1, 1);
  assert.equal(byId["q-routing"].metrics.reciprocalRank, 1);
  assert.equal(byId["q-middleware"].metrics.recallAt1, 0.5);
  assert.equal(byId["q-middleware"].metrics.recallAt10, 0.5);
  assert.equal(byId["q-middleware"].metrics.reciprocalRank, 1);
  assert.equal(byId["q-server"].metrics.recallAt3, 1);
  assert.equal(byId["q-none"].metrics.recallAt1, 0);
  assert.equal(byId["q-none"].metrics.reciprocalRank, 0);
  assert.equal(byId["q-empty"].metrics, null);
  assert.equal(byId["q-empty"].emptyPassed, true);
  assert.deepEqual(evaluation.negative, { total: 1, passed: 1 });
  // Means over the four scored queries: recall (1 + 0.5 + 1 + 0) / 4,
  // precision@10 (0.1 + 0.1 + 0.1 + 0) / 4 and RR (1 + 1 + 1 + 0) / 4.
  assert.equal(evaluation.metrics.recallAt1, 0.625);
  assert.equal(evaluation.metrics.recallAt10, 0.625);
  assert.equal(evaluation.metrics.precisionAt10, 0.075);
  assert.equal(evaluation.metrics.mrr, 0.75);
  assert.ok(evaluation.metrics.ndcgAt10 > 0.65 && evaluation.metrics.ndcgAt10 < 0.66);
  assert.deepEqual(Object.keys(evaluation.metrics), [...METRIC_KEYS]);
});

test("a rank swap changes nDCG but not recall@1", () => {
  const hit = (id) => ({ documentId: id, chunkId: id + "#0" });
  const relevant = ["alpha", "beta"];
  const before = [hit("alpha"), hit("gamma"), hit("beta")];
  const swapped = [hit("alpha"), hit("beta"), hit("gamma")];
  const first = scoreHits(before, relevant);
  const second = scoreHits(swapped, relevant);
  assert.equal(first.recallAt1, second.recallAt1, "the top hit is relevant in both orders");
  assert.equal(first.recallAt1, 0.5);
  assert.notEqual(first.ndcgAt10, second.ndcgAt10, "nDCG sees the rank of the second relevant document");
  assert.ok(second.ndcgAt10 > first.ndcgAt10);
  // Moving the only relevant document out of the top spot does change recall@1.
  const demoted = [hit("gamma"), hit("alpha"), hit("beta")];
  assert.equal(scoreHits(demoted, relevant).recallAt1, 0);
});

test("chunk-level relevance and an expected-empty failure are handled", () => {
  const chunkEval = evaluateQuerySet(tinyState(), {
    id: "tiny-chunk",
    queries: [
      { id: "q-chunk", query: "handler", category: "server", provenance: ["skills/SKILL.md"], relevant: ["beta#0"] },
      { id: "q-wrong-empty", query: "server", category: "edge", provenance: ["skills/SKILL.md"], relevant: [], expectedEmpty: true },
    ],
  });
  assert.equal(chunkEval.rows[0].metrics.recallAt1, 1);
  assert.equal(chunkEval.rows[0].metrics.reciprocalRank, 1);
  assert.equal(chunkEval.rows[1].emptyPassed, false);
  assert.deepEqual(chunkEval.negative, { total: 1, passed: 0 });
});

test("a stale relevant ID is rejected instead of silently lowering recall", () => {
  const querySet = {
    id: "tiny",
    queries: [
      { id: "q-stale", query: "routing", category: "routing", provenance: ["skills/SKILL.md"], relevant: ["missing-document"] },
    ],
  };
  assert.throws(
    () => evaluateQuerySet(tinyState(), querySet),
    (error) => error.code === "EVAL_QUERY_SET_STALE" && error.message.includes("missing-document"),
  );
});

/* ------------------------------------------------------------------ */
/* Determinism                                                        */
/* ------------------------------------------------------------------ */

test("three identical runs are deterministic and any difference fails", () => {
  const same = checkDeterminism([{ a: 1 }, { a: 1 }, { a: 1 }]);
  assert.equal(same.runs, 3);
  assert.equal(same.identical, true);
  assert.equal(same.digests.length, 3);
  assert.equal(new Set(same.digests).size, 1);
  const different = checkDeterminism([{ a: 1 }, { a: 1 }, { a: 2 }]);
  assert.equal(different.identical, false);
});

test("the CLI executes the pipeline three times and reports one digest", () => {
  const result = runEval(["--baseline", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.determinism.runs, 3);
  assert.equal(report.determinism.identical, true);
  assert.equal(report.determinism.digests.length, 3);
  assert.equal(new Set(report.determinism.digests).size, 1);
  assert.equal(report.rankingVersion, "bm25-v1");
});

/* ------------------------------------------------------------------ */
/* Holdout separation                                                 */
/* ------------------------------------------------------------------ */

test("holdout is never referenced by ranking-relevant code", () => {
  const scan = findHoldoutLeaks(repoRoot);
  assert.deepEqual(scan.violations, []);
  assert.ok(scan.scanned > 20, "the scan must cover the code tree");
});

test("the scanner catches a holdout reference in tuning code and data", () => {
  const root = mkdtempSync(path.join(tmpdir(), "eval-policy-scan-"));
  try {
    mkdirSync(path.join(root, "packages", "core", "src"), { recursive: true });
    mkdirSync(path.join(root, "scripts"), { recursive: true });
    mkdirSync(path.join(root, "eval"), { recursive: true });
    writeFileSync(path.join(root, "packages", "core", "src", "leak.ts"), "export const tune = 'holdout';\n");
    writeFileSync(path.join(root, "packages", "core", "src", "clean.ts"), "export const clean = 1;\n");
    writeFileSync(path.join(root, "scripts", "tune.mjs"), "const set = 'eval/holdout.json';\n");
    writeFileSync(path.join(root, "eval", "golden.json"), "{\"leak\":\"holdout\"}\n");
    const scan = findHoldoutLeaks(root);
    assert.deepEqual(scan.violations.sort(), [
      "eval/golden.json",
      "packages/core/src/leak.ts",
      "scripts/tune.mjs",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("golden and holdout never share an ID or a query", () => {
  assert.deepEqual(findSetOverlap(golden, holdout), []);
  const goldenTexts = new Set(golden.queries.map((entry) => entry.query.trim().toLowerCase()));
  for (const entry of holdout.queries) {
    assert.equal(goldenTexts.has(entry.query.trim().toLowerCase()), false, entry.id);
  }
  assert.match(holdout.separationRule, /never used/i);
});

test("the CLI gates the holdout separately from the golden set", () => {
  const result = runEval(["--holdout", "--check", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.set.id, "holdout");
  assert.equal(report.baseline.file, "eval/baseline-holdout.json");
  assert.equal(report.baseline.compared, true);
  assert.equal(report.baseline.changed, false);
  assert.equal(report.separation.combinedWithGolden, false);
  assert.deepEqual(report.separation.overlap, []);
  assert.equal(report.queries.length, holdout.queries.length);
  for (const row of report.queries) assert.ok(row.id.startsWith("holdout-"), row.id);
  assert.equal(report.determinism.identical, true);
});

test("the harness index units equal the MCP server's for the same snapshot", () => {
  const box = mkdtempSync(path.join(tmpdir(), "eval-cross-check-"));
  const home = path.join(box, "home");
  const project = path.join(box, "project");
  mkdirSync(home);
  mkdirSync(project);
  const state = buildEvalState(repoRoot);
  try {
    const snapshotId = buildSnapshot({
      corpusRoot: repoRoot,
      storeDir: path.join(home, "snapshots"),
      meta: { createdAt: "2026-01-01T00:00:00.000Z", toolVersion: "0.0.0" },
    }).id;
    const config = resolveConfig({ overrides: { home }, cwd: project });
    activateSession({ config, snapshotId });
    const context = openSnapshotContext({ overrides: { home }, cwd: project });
    // Same document IDs, same text and same chunking: the harness can only
    // measure what the MCP server actually serves.
    assert.deepEqual(
      context.documents.map((document) => document.id),
      state.catalogue.documents.map((document) => document.id),
    );
    for (const document of context.documents) {
      assert.equal(context.readText(document), state.catalogue.readText(document), document.id);
    }
    const mcpSearch = indexDocuments({
      documents: context.documents,
      readText: (document) => context.readText(document),
    });
    assert.equal(mcpSearch.index.id, state.search.index.id);
    assert.deepEqual(mcpSearch.chunks, state.search.chunks);
    assert.deepEqual(mcpSearch.documents, state.search.documents);
  } finally {
    state.dispose();
    rmSync(box, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* Baseline delta and decision                                        */
/* ------------------------------------------------------------------ */

test("the registered baseline follows the baseline schema", () => {
  assert.deepEqual(validateBaseline(baseline), []);
  assert.equal(baseline.schema, BASELINE_SCHEMA);
  assert.equal(baseline.schemaVersion, SCHEMA_VERSION);
  assert.equal(baseline.rankingVersion, "bm25-v1");
  assert.deepEqual(Object.keys(baseline.metrics), [...METRIC_KEYS]);
  assert.equal(baseline.querySet.sha256, querySetDigest(golden));
  assert.deepEqual(Object.keys(baseline.queries).sort(), golden.queries.map((entry) => entry.id).sort());
  // The holdout has its own baseline and is gated only against it.
  const holdoutBaseline = JSON.parse(readFileSync(HOLDOUT_BASELINE_PATH, "utf8"));
  assert.deepEqual(validateBaseline(holdoutBaseline), []);
  assert.equal(holdoutBaseline.querySet.id, "holdout");
  assert.equal(holdoutBaseline.querySet.sha256, querySetDigest(holdout));
  assert.deepEqual(Object.keys(holdoutBaseline.queries).sort(), holdout.queries.map((entry) => entry.id).sort());
});

test("a metric change produces a delta and requires a decision", () => {
  const result = runEval(["--baseline", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  const unchanged = compareWithBaseline(baseline, report);
  assert.equal(unchanged.changed, false);
  assert.deepEqual(unchanged.changes, []);

  const changedReport = JSON.parse(JSON.stringify(report));
  changedReport.metrics.recallAt1 = Math.round((changedReport.metrics.recallAt1 + 0.1) * 1e6) / 1e6;
  const changed = compareWithBaseline(baseline, changedReport);
  assert.equal(changed.changed, true);
  const row = changed.changes.find((change) => change.scope === "mean" && change.metric === "recallAt1");
  assert.ok(row);
  assert.ok(Math.abs(row.delta - 0.1) < 1e-9);

  const queryChange = JSON.parse(JSON.stringify(report));
  queryChange.queries[0].metrics.reciprocalRank = 0.5;
  const perQuery = compareWithBaseline(baseline, queryChange);
  assert.ok(perQuery.changes.some((change) => change.scope === "query" && change.metric === "reciprocalRank"));
});

test("the CLI exits 1 on a change unless --accept records a review note", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "eval-policy-baseline-"));
  const candidate = path.join(directory, "baseline.json");
  try {
    copyFileSync(BASELINE_PATH, candidate);
    const stale = JSON.parse(readFileSync(candidate, "utf8"));
    // A lower registered value: --check sees a change (an improvement here)
    // and --accept is allowed because the floor only refuses decreases.
    stale.metrics.recallAt1 = Math.round(Math.max(0, stale.metrics.recallAt1 - 0.1) * 1e6) / 1e6;
    writeFileSync(candidate, JSON.stringify(stale, null, 2) + "\n");

    const blocked = runEval(["--check", "--baseline-file", candidate]);
    assert.equal(blocked.status, 1);
    assert.match(blocked.stdout, /DECISION REQUIRED/);
    assert.match(blocked.stdout, /CHANGED/);

    const accepted = runEval(["--accept", "--baseline-file", candidate, "--note", "policy test"]);
    assert.equal(accepted.status, 0, accepted.stderr);
    const rewritten = JSON.parse(readFileSync(candidate, "utf8"));
    assert.equal(rewritten.reviewNote, "policy test");

    const clean = runEval(["--check", "--baseline-file", candidate]);
    assert.equal(clean.status, 0);
    assert.match(clean.stdout, /baseline: unchanged/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("--accept refuses a metric below the previous baseline unless --override records it", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "eval-policy-floor-"));
  const candidate = path.join(directory, "baseline.json");
  try {
    copyFileSync(BASELINE_PATH, candidate);
    const previous = JSON.parse(readFileSync(candidate, "utf8"));
    // A baseline that is better than the current code: accepting the current
    // metrics would silently bless a regression.
    previous.metrics.recallAt1 = Math.min(1, previous.metrics.recallAt1 + 0.1);
    writeFileSync(candidate, JSON.stringify(previous, null, 2) + "\n");

    const blocked = runEval(["--accept", "--baseline-file", candidate, "--note", "self-bless"]);
    assert.equal(blocked.status, 2, blocked.stderr);
    assert.match(blocked.stderr, /refusing to accept/);
    assert.equal(JSON.parse(readFileSync(candidate, "utf8")).metrics.recallAt1, previous.metrics.recallAt1);

    const overridden = runEval([
      "--accept", "--override", "--baseline-file", candidate, "--note", "measurement correction",
    ]);
    assert.equal(overridden.status, 0, overridden.stderr);
    const rewritten = JSON.parse(readFileSync(candidate, "utf8"));
    assert.equal(rewritten.override.reason, "measurement correction");
    assert.ok(rewritten.override.regressedMetrics.includes("recallAt1"));
    assert.equal(validateBaseline(rewritten).length, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an unreadable previous baseline is refused unless --override records it", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "eval-policy-corrupt-"));
  const candidate = path.join(directory, "baseline.json");
  try {
    writeFileSync(candidate, "{ not json\n");
    const blocked = runEval(["--accept", "--baseline-file", candidate, "--note", "probe"]);
    assert.equal(blocked.status, 2, blocked.stderr);
    assert.match(blocked.stderr, /unreadable or has no metrics/);
    assert.equal(readFileSync(candidate, "utf8"), "{ not json\n", "the corrupt baseline is not overwritten");

    const overridden = runEval([
      "--accept", "--override", "--baseline-file", candidate, "--note", "corrupt baseline reviewed",
    ]);
    assert.equal(overridden.status, 0, overridden.stderr);
    const rewritten = JSON.parse(readFileSync(candidate, "utf8"));
    assert.ok(rewritten.override.regressedMetrics.includes("previous-baseline-unreadable"));
    assert.equal(rewritten.override.reason, "corrupt baseline reviewed");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the acceptance floor refuses a per-query regression hidden by the mean", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "eval-policy-per-query-"));
  const candidate = path.join(directory, "baseline.json");
  try {
    copyFileSync(BASELINE_PATH, candidate);
    const previous = JSON.parse(readFileSync(candidate, "utf8"));
    const worse = Object.keys(previous.queries).find(
      (id) => previous.queries[id].recallAt1 !== undefined && previous.queries[id].recallAt1 < 1,
    );
    assert.ok(worse, "the baseline needs a query below 1");
    previous.queries[worse].recallAt1 = 1;
    // The aggregate is raised too, so only the per-query floor can refuse.
    previous.metrics.recallAt1 = 1;
    writeFileSync(candidate, JSON.stringify(previous, null, 2) + "\n");

    const blocked = runEval(["--accept", "--baseline-file", candidate, "--note", "mean looks fine"]);
    assert.equal(blocked.status, 2, blocked.stderr);
    assert.match(blocked.stderr, new RegExp("query:" + worse + ":recallAt1"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("--accept without a review note is a usage error", () => {
  const result = runEval(["--accept"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--note/);
});

test("a malformed baseline is rejected with the offending field", () => {
  const broken = JSON.parse(JSON.stringify(baseline));
  broken.rankingVersion = 7;
  broken.querySet.sha256 = "not-a-digest";
  broken.corpus.indexId = "not-an-index";
  broken.metrics.recallAt1 = -1;
  broken.queries[Object.keys(broken.queries)[0]].recallAt1 = 2;
  const errors = validateBaseline(broken);
  assert.ok(errors.some((error) => error.includes("rankingVersion")));
  assert.ok(errors.some((error) => error.includes("querySet.sha256")));
  assert.ok(errors.some((error) => error.includes("corpus.indexId")));
  assert.ok(errors.some((error) => error.includes("metrics.recallAt1")));
  assert.ok(errors.some((error) => error.includes("recallAt1 must be a number")));
  assert.deepEqual(validateBaseline(null), ["baseline must be a JSON object"]);
});

test("accepting a baseline requires a note", () => {
  assert.throws(
    () =>
      createBaseline({
        querySet: golden,
        report: { rankingVersion: "bm25-v1", set: { sha256: "a".repeat(64), queryCount: 1 }, corpus: { documents: 1, chunks: 1, indexId: "sha256:" + "b".repeat(64) }, metrics: {}, queries: [] },
        note: "   ",
      }),
    (error) => error.code === "EVAL_USAGE",
  );
});

test("ci.yml gates the golden and holdout evaluation on Linux and uploads the report", () => {
  const ci = readFileSync(path.join(repoRoot, ".github", "workflows", "ci.yml"), "utf8");
  assert.match(ci, /^ {2}eval:$/m);
  assert.match(ci, /^ {4}runs-on: ubuntu-latest$/m);
  assert.match(ci, /^ {4}timeout-minutes: \d+$/m);
  assert.match(ci, /npm run eval -- --json > eval-report\.json/);
  assert.match(ci, /npm run eval -- --holdout --check --json > eval-holdout-report\.json/);
  assert.match(ci, /name: eval-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}/);
});

/* ------------------------------------------------------------------ */
/* Privacy and invalid inputs                                         */
/* ------------------------------------------------------------------ */

test("no query set entry carries user data", () => {
  for (const entry of [...golden.queries, ...holdout.queries]) {
    assert.deepEqual(findPrivateData(entry.query), [], entry.id);
    assert.ok(entry.provenance.length > 0, entry.id);
    for (const path of entry.provenance) {
      assert.equal(path.startsWith("/"), false, entry.id);
      assert.equal(path.includes("\\"), false, entry.id);
      assert.deepEqual(findPrivateData(path), [], entry.id);
    }
  }
  assert.deepEqual(findPrivateData("route middleware useFetch"), []);
  assert.ok(findPrivateData("/home/alice/notes").includes("absolute home or temporary path"));
  assert.ok(findPrivateData("alice@example.com").includes("e-mail address"));
  assert.ok(findPrivateData("Bearer abcdefghijklmnop").includes("bearer token"));
});

test("the JSON report contains no host path or credential", () => {
  const result = runEval(["--baseline", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const text = result.stdout;
  for (const forbidden of [tmpdir(), homedir(), "Bearer ", "authorization:"]) {
    assert.ok(!text.includes(forbidden), "report leaks " + forbidden);
  }
  const report = JSON.parse(text);
  assert.equal(report.generatedBy, "scripts/eval.mjs");
  assert.equal(report.metricConvention, baseline.metricConvention);
});

test("an invalid query set is rejected with a specific error", () => {
  assert.deepEqual(validateQuerySet(null), ["query set must be a JSON object"]);
  const cases = [
    [(value) => { value.schema = "other"; }, "schema"],
    [(value) => { value.queries[1].id = value.queries[0].id; }, "id is duplicated"],
    [(value) => { value.queries[0].category = "unknown"; }, "category"],
    [(value) => { value.queries[0].provenance = ["/home/alice/doc.md"]; }, "must be relative"],
    [(value) => { value.queries[0].query = "alice@example.com"; }, "e-mail address"],
    [(value) => { value.queries[0].query = "x".repeat(513); }, "512 code points"],
    [(value) => { value.queries[0].query = "bad" + String.fromCharCode(7); }, "control characters"],
    [(value) => { value.queries[0].relevant = []; }, "needs at least one relevant ID"],
    [(value) => { value.queries[0].expectedEmpty = true; }, "must not list relevant IDs"],
    [(value) => { value.queries[0].extra = 1; }, "unknown field"],
  ];
  for (const [mutate, expected] of cases) {
    const copy = JSON.parse(JSON.stringify(golden));
    mutate(copy);
    const errors = validateQuerySet(copy);
    assert.ok(errors.some((error) => error.includes(expected)), expected + " <- " + errors.join("; "));
  }
});

test("an invalid CLI invocation is a usage error", () => {
  assert.throws(() => parseArgs(["--accept"]), (error) => error.code === "EVAL_USAGE");
  assert.throws(() => parseArgs(["--note", "x"]), (error) => error.code === "EVAL_USAGE");
  assert.throws(() => parseArgs(["--override"]), (error) => error.code === "EVAL_USAGE");
  assert.throws(() => parseArgs(["--unknown"]), (error) => error.code === "EVAL_USAGE");
  const defaults = parseArgs([]);
  assert.equal(defaults.mode, "check");
  assert.equal(defaults.baselineFile, BASELINE_PATH);
  const holdoutArgs = parseArgs(["--holdout"]);
  assert.equal(holdoutArgs.mode, "check");
  assert.equal(holdoutArgs.holdout, true);
  assert.equal(holdoutArgs.baselineFile, HOLDOUT_BASELINE_PATH);
  assert.equal(parseArgs(["--holdout", "--baseline"]).mode, "baseline");
  assert.equal(parseArgs(["--compare"]).mode, "check");
  assert.equal(parseArgs(["--accept", "--note", "x", "--override"]).override, true);
});

/* ------------------------------------------------------------------ */
/* Query-set coverage                                                 */
/* ------------------------------------------------------------------ */

test("the golden set is real, reviewed and covers every required topic", () => {
  assert.ok(golden.queries.length >= 20, "at least 20 golden queries");
  const categories = new Set(golden.queries.map((entry) => entry.category));
  for (const category of ["routing", "data", "rendering", "server", "testing", "deployment", "identifier", "filter", "edge"]) {
    assert.ok(categories.has(category), "missing category " + category);
    assert.ok(QUERY_CATEGORIES.includes(category));
  }
  assert.ok(golden.queries.some((entry) => entry.query === "useFetch"));
  assert.ok(golden.queries.some((entry) => entry.query.startsWith("skill:")));
  assert.ok(golden.queries.some((entry) => entry.query.startsWith("source:")));
  assert.ok(golden.queries.some((entry) => entry.expectedEmpty === true));
  assert.ok(holdout.queries.length >= 5);
  assert.equal(golden.id, "golden");
  assert.equal(holdout.id, "holdout");
});
