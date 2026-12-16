/**
 * Determinism suite for the full offline pipeline.
 *
 * The same fixture corpus runs through content loading, registry/lockfile
 * parsing, snapshot build and verification, index construction, query/ranking,
 * token-budget packing and provenance citation. Every scenario runs in its own
 * child process and the raw output bytes are compared, not parsed objects.
 *
 * Environment matrix: TZ, LANG and LC_ALL are varied (including Turkish, which
 * changes case mapping in locale-aware code, and UTC+14/UTC-12 time zones).
 * File-order scenario: the corpus is copied to a temporary directory written
 * in SHA-256 path order.
 *
 * Golden update protocol: UPDATE_GOLDEN=1 writes a review diff under
 * reports/golden-review/ and fails; UPDATE_GOLDEN=1 ACCEPT_GOLDEN=1 rewrites
 * the golden only after that diff is reviewed. There is no silent rewrite.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PIPELINE_BUDGETS,
  PIPELINE_QUERIES,
  goldenText,
  runPipeline,
} from "../test-support/determinism-pipeline.mjs";
import {
  applyGoldenPolicy,
  formatByteDiff,
  unifiedLineDiff,
} from "../test-support/golden.mjs";

const CORE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const CORPUS_ROOT = fileURLToPath(new URL("fixtures/corpus", import.meta.url));
const GOLDEN_PATH = fileURLToPath(new URL("fixtures/golden/determinism-routing.json", import.meta.url));
const PIPELINE_URL = new URL("../test-support/determinism-pipeline.mjs", import.meta.url).href;

const ENVIRONMENT_MATRIX = Object.freeze([
  Object.freeze({ TZ: "UTC", LANG: "C", LC_ALL: "C" }),
  Object.freeze({ TZ: "America/Los_Angeles", LANG: "es_ES.UTF-8", LC_ALL: "es_ES.UTF-8" }),
  Object.freeze({ TZ: "Asia/Tokyo", LANG: "ja_JP.UTF-8", LC_ALL: "ja_JP.UTF-8" }),
  Object.freeze({ TZ: "Europe/Istanbul", LANG: "tr_TR.UTF-8", LC_ALL: "tr_TR.UTF-8" }),
  Object.freeze({ TZ: "Pacific/Kiritimati", LANG: "tr_TR", LC_ALL: "" }),
]);

const CHILD_SCRIPT = `
import { runPipeline } from ${JSON.stringify(PIPELINE_URL)};
const corpusRoot = process.env.DETERMINISM_CORPUS_ROOT;
const storeDir = process.env.DETERMINISM_STORE_DIR;
if (!corpusRoot || !storeDir) throw new Error("determinism child needs corpus and store paths");
process.stdout.write(runPipeline({ corpusRoot, storeDir }));
`;

function runChild(corpusRoot, storeDir, environment) {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", CHILD_SCRIPT], {
    cwd: CORE_ROOT,
    env: {
      ...process.env,
      DETERMINISM_CORPUS_ROOT: corpusRoot,
      DETERMINISM_STORE_DIR: storeDir,
      ...environment,
    },
    encoding: "utf8",
    timeout: 120000,
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(
    result.status,
    0,
    `child failed (${JSON.stringify(environment)}): ${result.stderr || result.error?.message || "unknown"}`,
  );
  return result.stdout;
}

function pipelineIds(artifactText) {
  const artifact = JSON.parse(artifactText);
  return { snapshot: artifact.snapshot.id, index: artifact.index.id };
}

function listFiles(root, prefix = "") {
  const files = [];
  for (const entry of readdirSync(prefix === "" ? root : join(root, prefix), { withFileTypes: true })) {
    const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) files.push(...listFiles(root, relative));
    else files.push(relative);
  }
  return files;
}

/** Copy every corpus file, writing them in SHA-256 path order. */
function copyCorpusShuffled(source, destination) {
  const sorted = listFiles(source).sort();
  const shuffled = sorted
    .map((relative) => ({
      relative,
      key: createHash("sha256").update(relative, "utf8").digest("hex"),
    }))
    .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0))
    .map((entry) => entry.relative);
  assert.notDeepEqual(shuffled, sorted, "the shuffled write order must differ from sorted order");
  for (const relative of shuffled) {
    const target = join(destination, ...relative.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(source, ...relative.split("/")), target);
  }
  return shuffled;
}

test("the full pipeline is byte-identical across processes, environments and file creation order", () => {
  const scratch = mkdtempSync(join(tmpdir(), "nss-determinism-"));
  try {
    const runs = ENVIRONMENT_MATRIX.map((environment, position) => ({
      environment,
      artifact: runChild(CORPUS_ROOT, join(scratch, `store-${position}`), environment),
    }));

    const shuffledCorpus = join(scratch, "shuffled-corpus");
    copyCorpusShuffled(CORPUS_ROOT, shuffledCorpus);
    runs.push({
      environment: { ...ENVIRONMENT_MATRIX[0], FILE_CREATION_ORDER: "shuffled" },
      artifact: runChild(shuffledCorpus, join(scratch, "store-shuffled"), ENVIRONMENT_MATRIX[0]),
    });

    const baseline = runs[0].artifact;
    const baselineIds = pipelineIds(baseline);
    assert.match(baselineIds.snapshot, /^sha256:[0-9a-f]{64}$/);
    assert.match(baselineIds.index, /^sha256:[0-9a-f]{64}$/);
    assert.equal(baseline.includes(scratch), false, "the artifact must not contain the temporary path");
    assert.equal(baseline.includes(CORPUS_ROOT), false, "the artifact must not contain the absolute corpus path");
    assert.doesNotMatch(baseline, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/, "the artifact must not contain a timestamp");

    for (const run of runs.slice(1)) {
      assert.ok(
        run.artifact === baseline,
        formatByteDiff(baseline, run.artifact, { label: `pipeline output under ${JSON.stringify(run.environment)}` }),
      );
      assert.deepEqual(
        pipelineIds(run.artifact),
        baselineIds,
        `snapshot/index IDs changed under ${JSON.stringify(run.environment)}`,
      );
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("the determinism golden matches the pipeline projection byte for byte", () => {
  const scratch = mkdtempSync(join(tmpdir(), "nss-determinism-golden-"));
  try {
    const artifact = runPipeline({ corpusRoot: CORPUS_ROOT, storeDir: join(scratch, "store") });
    const generated = goldenText(artifact);
    assert.equal(generated.includes(scratch), false, "the golden must not contain the temporary path");

    const stored = existsSync(GOLDEN_PATH) ? readFileSync(GOLDEN_PATH, "utf8") : "";
    applyGoldenPolicy({ goldenPath: GOLDEN_PATH, generated, stored, label: "determinism-routing" });
    const current = existsSync(GOLDEN_PATH) ? readFileSync(GOLDEN_PATH, "utf8") : "";
    assert.ok(
      current === generated,
      formatByteDiff(generated, current, { label: "determinism golden" }),
    );

    const golden = JSON.parse(current);
    const artifactValue = JSON.parse(artifact);
    assert.equal(golden.provenance.issue, "ISS-M1-010");
    assert.equal(golden.provenance.schema, "nuxt-skills-determinism");
    assert.deepEqual(golden.provenance.queries, [...PIPELINE_QUERIES]);
    assert.deepEqual(golden.provenance.budgets, [...PIPELINE_BUDGETS]);
    assert.equal(golden.snapshot.id, artifactValue.snapshot.id);
    assert.equal(golden.index.id, artifactValue.index.id);
    assert.equal(golden.verification.id, artifactValue.snapshot.id);
    assert.ok(golden.snapshot.units.some((unit) => unit.kind === "source"));
    assert.ok(golden.citations.length > 0);
    for (const citation of golden.citations) {
      assert.equal(citation.citation.split(" | ")[0], "nuxt-skills-source-v1");
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("a golden update writes a review diff and never rewrites silently", () => {
  const scratch = mkdtempSync(join(tmpdir(), "nss-golden-policy-"));
  const goldenPath = join(scratch, "example.json");
  const reviewDirectory = join(scratch, "review");
  const stored = "{\n  \"value\": 1\n}\n";
  const generated = "{\n  \"value\": 2\n}\n";
  writeFileSync(goldenPath, stored, "utf8");
  try {
    const idle = applyGoldenPolicy({
      env: {},
      goldenPath,
      generated,
      stored,
      label: "unit-example",
      reviewDirectory,
    });
    assert.deepEqual(idle, { reviewed: false, accepted: false });
    assert.equal(readFileSync(goldenPath, "utf8"), stored);

    assert.throws(
      () =>
        applyGoldenPolicy({
          env: { UPDATE_GOLDEN: "1" },
          goldenPath,
          generated,
          stored,
          label: "unit-example",
          reviewDirectory,
        }),
      /ACCEPT_GOLDEN/,
    );
    assert.equal(readFileSync(goldenPath, "utf8"), stored, "review must not modify the golden");
    const diff = readFileSync(join(reviewDirectory, "unit-example.diff"), "utf8");
    assert.match(diff, /^- {2}"value": 1$/m);
    assert.match(diff, /^\+ {2}"value": 2$/m);
    assert.equal(readFileSync(join(reviewDirectory, "unit-example.proposed.json"), "utf8"), generated);

    assert.throws(
      () =>
        applyGoldenPolicy({
          env: { ACCEPT_GOLDEN: "1" },
          goldenPath,
          generated,
          stored,
          label: "unit-example",
          reviewDirectory,
        }),
      /requires UPDATE_GOLDEN/,
    );
    assert.equal(readFileSync(goldenPath, "utf8"), stored);

    const identical = applyGoldenPolicy({
      env: { UPDATE_GOLDEN: "1" },
      goldenPath,
      generated: stored,
      stored,
      label: "unit-example",
      reviewDirectory,
    });
    assert.deepEqual(identical, { reviewed: false, accepted: false });

    const accepted = applyGoldenPolicy({
      env: { UPDATE_GOLDEN: "1", ACCEPT_GOLDEN: "1" },
      goldenPath,
      generated,
      stored,
      label: "unit-example",
      reviewDirectory,
    });
    assert.equal(accepted.reviewed, true);
    assert.equal(accepted.accepted, true);
    assert.equal(readFileSync(goldenPath, "utf8"), generated);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("a mismatch reports the first differing offset, context and snapshot ID", () => {
  const snapshot = `sha256:${"a".repeat(64)}`;
  const index = `sha256:${"b".repeat(64)}`;
  const expected = JSON.stringify(
    { snapshot: { id: snapshot }, index: { id: index }, payload: ["alpha", "beta"] },
    null,
    2,
  );
  const actual = expected.replace('"beta"', '"gamma"');
  const message = formatByteDiff(expected, actual, { label: "unit artifact" });
  assert.match(message, /unit artifact is not byte-identical/);
  assert.match(message, new RegExp(`snapshot: ${snapshot}`));
  assert.match(message, new RegExp(`index: ${index}`));
  assert.match(message, /first differing offset: \d+ \(expected \d+ bytes, actual \d+ bytes\)/);
  assert.match(message, /expected line \d+, column \d+; actual line \d+, column \d+/);
  assert.ok(message.includes("> "), "the report must mark the differing line");
  assert.ok(message.includes("expected:"));
  assert.ok(message.includes("actual:"));

  const unparseable = formatByteDiff("a\n", "b\n");
  assert.match(unparseable, /snapshot: <unavailable>/);
  assert.match(unparseable, /index: <unavailable>/);
});

test("the review diff is a unified diff with context", () => {
  const diff = unifiedLineDiff("a\nb\nc\nd\n", "a\nB\nc\nd\n", {
    beforeLabel: "stored",
    afterLabel: "generated",
  });
  assert.match(diff, /^--- stored$/m);
  assert.match(diff, /^\+\+\+ generated$/m);
  assert.match(diff, /^@@ -1,4 \+1,4 @@$/m);
  assert.match(diff, /^-b$/m);
  assert.match(diff, /^\+B$/m);
  assert.match(diff, /^ a$/m);
  assert.match(diff, /^ c$/m);
  assert.match(diff, /^ d$/m);

  const equal = unifiedLineDiff("same\n", "same\n");
  assert.doesNotMatch(equal, /^@@/m);
});
