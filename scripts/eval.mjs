#!/usr/bin/env node
/**
 * Offline retrieval evaluation harness for the Nuxt Skills knowledge pack.
 *
 * It builds the real repository corpus into a deterministic snapshot, indexes
 * it with the same catalogue, one-chunk-per-document chunking and metadata as
 * the CLI and the MCP server (the shared retrieval pipeline in
 * `@nuxt-skills/core`) and ranks a checked-in query set with the production
 * BM25 pipeline. It then reports recall@k and precision@k (k = 1, 3, 5, 10),
 * nDCG@10 and MRR, per query and aggregated.
 *
 * ## Query sets
 *
 * - `eval/golden.json` is the reviewed golden set. It is the only set a
 *   baseline is registered from and the only set `--check` reads.
 * - `eval/holdout.json` is a separate reviewed set with its own baseline
 *   (`eval/baseline-holdout.json`, gated with `--holdout --check`). It is
 *   never used to tune ranking parameters: the harness scans the code that can
 *   influence ranking for a reference to it and reports its metrics
 *   separately, never combined with the golden metrics.
 *
 * Every query declares the corpus paths it was derived from (its provenance),
 * its expected relevant document/chunk IDs and a category. No query comes
 * from a user, a log or a private source: the sets are checked in and
 * reviewed, and the harness rejects absolute paths, home markers, e-mail
 * addresses and bearer tokens in a query.
 *
 * ## Metrics
 *
 * For a query with expected relevant IDs R and ranked hits H:
 *
 * - recall@k = |{r in R : some hit in H[0..k) matches r}| / |R|
 * - precision@k = |{r in R : some hit in H[0..k) matches r}| / k
 * - nDCG@10 = DCG@10 / IDCG@10 with binary gains (one per newly matched
 *   expected ID) discounted by log2(rank + 1)
 * - reciprocal rank = 1 / (rank of the first relevant hit), 0 if none
 * - MRR = mean of the reciprocal ranks over the scored queries
 *
 * A hit matches an expected ID when its document ID equals it (document
 * relevance) or its chunk ID equals it (chunk relevance). Metrics are rounded
 * to six decimals and aggregated as a plain mean over the queries with at
 * least one expected relevant ID. A query that expects an empty result is
 * reported separately as passed or failed and is excluded from the means.
 *
 * ## Determinism
 *
 * Three independent executions (fresh snapshot, index and ranking) must
 * produce the same per-query metrics and the same index ID. The report
 * records the three digests; a difference is a failure, never a warning.
 *
 * ## Baseline and decision
 *
 * `eval/baseline.json` (and `eval/baseline-holdout.json` for the holdout)
 * records RANKING_VERSION, the query-set digest, the index ID, the aggregate
 * metrics and every per-query metric. `--check` (default) compares against
 * it: any change prints a delta table and exits 1 until a reviewer reruns
 * `--accept --note "<why>"`, which rewrites the baseline with the note. A
 * changed ranking version, query set or corpus is a change too.
 *
 * `--accept` refuses to record a metric below the previous baseline: a note
 * is not enough to bless a regression. An intentional exception needs
 * `--override`; the note then lands in the baseline as the override reason
 * together with the regressed metric names.
 *
 * ## Modes
 *
 *   --check (default)   evaluate the selected set and compare with its baseline
 *   --compare           alias of --check
 *   --baseline          print the current metrics without comparing
 *   --accept            rewrite the baseline (requires --note; --override to
 *                       record a deliberate decrease)
 *   --holdout           select the holdout set (default: golden)
 *   --json              machine-readable report instead of the human table
 *
 * Exit codes: 0 success or no change, 1 metric change without a decision or a
 * non-deterministic run, 2 usage or invalid input.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  RANKING_LIMITS,
  RANKING_VERSION,
  buildSnapshot,
  canonicalJson,
  catalogueSnapshot,
  indexDocuments,
  parseQuery,
  searchDocuments,
  verifySnapshot,
} from "@nuxt-skills/core";

const HERE = dirname(fileURLToPath(import.meta.url));

/** Repository root, resolved from this script's location. */
export const REPO_ROOT = resolve(HERE, "..");
/** Directory holding the query sets and the registered baseline. */
export const EVAL_DIR = join(REPO_ROOT, "eval");
export const GOLDEN_PATH = join(EVAL_DIR, "golden.json");
export const HOLDOUT_PATH = join(EVAL_DIR, "holdout.json");
export const BASELINE_PATH = join(EVAL_DIR, "baseline.json");
export const HOLDOUT_BASELINE_PATH = join(EVAL_DIR, "baseline-holdout.json");

export const QUERY_SET_SCHEMA = "nuxt-skills-eval-queries";
export const BASELINE_SCHEMA = "nuxt-skills-eval-baseline";
export const REPORT_SCHEMA = "nuxt-skills-eval-report";
export const SCHEMA_VERSION = 1;
/** Recall cutoffs required by the evaluation issue. */
export const K_VALUES = Object.freeze([1, 3, 5, 10]);
/** Aggregate metric names, in report and baseline order. */
export const METRIC_KEYS = Object.freeze([
  "recallAt1",
  "recallAt3",
  "recallAt5",
  "recallAt10",
  "precisionAt1",
  "precisionAt3",
  "precisionAt5",
  "precisionAt10",
  "ndcgAt10",
  "mrr",
]);
/** Per-query metric names (the last one is named after its meaning). */
export const QUERY_METRIC_KEYS = Object.freeze([
  "recallAt1",
  "recallAt3",
  "recallAt5",
  "recallAt10",
  "precisionAt1",
  "precisionAt3",
  "precisionAt5",
  "precisionAt10",
  "ndcgAt10",
  "reciprocalRank",
]);
/** Query categories the reviewed sets may use. */
export const QUERY_CATEGORIES = Object.freeze([
  "routing",
  "data",
  "rendering",
  "server",
  "testing",
  "deployment",
  "identifier",
  "filter",
  "edge",
]);
/** The ranking limit used for every query: the documented maximum. */
export const RANK_LIMIT = RANKING_LIMITS.maxLimit;
/** Fixed snapshot metadata so the evaluated index is reproducible. */
const FIXED_META = Object.freeze({ createdAt: "2026-01-01T00:00:00.000Z", toolVersion: "0.0.0" });
/** Directories scanned for a holdout reference in ranking-relevant code. */
const HOLDOUT_SCAN_ROOTS = Object.freeze([
  "packages/core/src",
  "packages/cli/src",
  "packages/mcp/src",
  "packages/adapters/src",
  "scripts",
  "test",
]);
/** Files allowed to name the holdout: the harness and its policy test. */
const HOLDOUT_SCAN_ALLOWLIST = new Set(["scripts/eval.mjs", "test/eval-policy.test.mjs"]);
/** Data files that must never mention the holdout. */
const HOLDOUT_FORBIDDEN_DATA = Object.freeze(["eval/golden.json", "eval/baseline.json"]);
/** Extensions scanned for holdout references. */
const HOLDOUT_SCAN_EXTENSIONS = Object.freeze([".js", ".mjs", ".cjs", ".ts", ".json", ".toml"]);
/** Documented metric convention recorded in the baseline. */
export const METRIC_CONVENTION =
  "Mean over queries with at least one expected relevant ID; recall@k counts distinct expected IDs matched in the first k hits divided by the number of expected IDs; precision@k is the matched distinct expected IDs in the first k hits divided by k; nDCG@10 uses binary gains (one per newly matched expected ID) with log2(rank+1) discount; MRR is the mean reciprocal rank of the first relevant hit; expected-empty queries are reported separately; six-decimal rounding.";

/** A usage, policy or evaluation failure with a stable code. */
export class EvalError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "EvalError";
    this.code = code;
  }
}

function compareStrings(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function round(value, decimals = 6) {
  const factor = 10 ** decimals;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function isPlainObject(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function codePointLength(value) {
  return [...value].length;
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

/* ------------------------------------------------------------------ */
/* Query-set validation                                                */
/* ------------------------------------------------------------------ */

const QUERY_SET_FIELDS = new Set([
  "schema",
  "schemaVersion",
  "id",
  "description",
  "judgmentRule",
  "separationRule",
  "queries",
]);
const QUERY_FIELDS = new Set(["id", "query", "category", "provenance", "relevant", "expectedEmpty"]);
const QUERY_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,63}$/;
const CONTROL = /\p{Cc}/u;
const PRIVATE_PATTERNS = Object.freeze([
  { name: "absolute home or temporary path", pattern: /(?:^|[\s"'\x60])\/(?:home|Users|root|tmp)\//u },
  { name: "Windows drive path", pattern: /\b[A-Za-z]:[\\/]/u },
  { name: "home-directory marker", pattern: /(?:^|[\s"'\x60])~[\\/]/u },
  { name: "bearer token", pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{8,}/u },
  { name: "e-mail address", pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/u },
]);

/** Names of the private-data patterns a value matches (empty when clean). */
export function findPrivateData(value) {
  if (typeof value !== "string") return ["not a string"];
  return PRIVATE_PATTERNS.filter((entry) => entry.pattern.test(value)).map((entry) => entry.name);
}

function validateRelativePath(value, label, errors) {
  if (typeof value !== "string" || value.length === 0) {
    errors.push(label + " must be a non-empty string");
    return;
  }
  if (value !== value.trim()) errors.push(label + " must not have surrounding whitespace");
  if (value.includes("\\")) errors.push(label + " must use POSIX separators");
  if (value.startsWith("/")) errors.push(label + " must be relative");
  if (/^[A-Za-z]:/.test(value)) errors.push(label + " must not be a drive path");
  const segments = value.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    errors.push(label + " must not contain empty, '.' or '..' segments");
  }
  for (const finding of findPrivateData(value)) errors.push(label + " contains " + finding);
}

/**
 * Validate one query set document (shape, limits, privacy and uniqueness).
 * Returns a list of error strings; it never throws.
 */
export function validateQuerySet(value) {
  const errors = [];
  if (!isPlainObject(value)) return ["query set must be a JSON object"];
  for (const key of Object.keys(value).sort(compareStrings)) {
    if (!QUERY_SET_FIELDS.has(key)) errors.push("unknown field " + JSON.stringify(key));
  }
  if (value.schema !== QUERY_SET_SCHEMA) errors.push("schema must be " + QUERY_SET_SCHEMA);
  if (value.schemaVersion !== SCHEMA_VERSION) errors.push("schemaVersion must be " + SCHEMA_VERSION);
  if (typeof value.id !== "string" || value.id.length === 0) errors.push("id must be a non-empty string");
  if (typeof value.description !== "string" || value.description.length === 0) {
    errors.push("description must be a non-empty string");
  }
  for (const field of ["judgmentRule", "separationRule"]) {
    if (value[field] !== undefined && (typeof value[field] !== "string" || value[field].length === 0)) {
      errors.push(field + " must be a non-empty string when present");
    }
  }
  const queries = value.queries;
  if (!Array.isArray(queries) || queries.length === 0) {
    errors.push("queries must be a non-empty array");
    return errors;
  }
  const ids = new Set();
  const texts = new Set();
  for (let position = 0; position < queries.length; position += 1) {
    const entry = queries[position];
    const label = "queries[" + position + "]";
    if (!isPlainObject(entry)) {
      errors.push(label + " must be an object");
      continue;
    }
    for (const key of Object.keys(entry).sort(compareStrings)) {
      if (!QUERY_FIELDS.has(key)) errors.push(label + ": unknown field " + JSON.stringify(key));
    }
    if (typeof entry.id !== "string" || !QUERY_ID_PATTERN.test(entry.id)) {
      errors.push(label + ".id must match " + String(QUERY_ID_PATTERN));
    } else if (ids.has(entry.id)) {
      errors.push(label + ".id is duplicated: " + entry.id);
    } else {
      ids.add(entry.id);
    }
    if (typeof entry.query !== "string") {
      errors.push(label + ".query must be a string");
    } else {
      if (codePointLength(entry.query) > 512) errors.push(label + ".query exceeds 512 code points");
      if (CONTROL.test(entry.query)) errors.push(label + ".query must not contain control characters");
      for (const finding of findPrivateData(entry.query)) errors.push(label + ".query contains " + finding);
      const normalized = entry.query.trim().toLowerCase();
      if (texts.has(normalized)) errors.push(label + ".query is duplicated in this set");
      texts.add(normalized);
    }
    if (typeof entry.category !== "string" || !QUERY_CATEGORIES.includes(entry.category)) {
      errors.push(label + ".category must be one of " + QUERY_CATEGORIES.join(", "));
    }
    const provenance = entry.provenance;
    if (!Array.isArray(provenance) || provenance.length === 0) {
      errors.push(label + ".provenance must be a non-empty array of corpus paths");
    } else {
      const seen = new Set();
      for (let index = 0; index < provenance.length; index += 1) {
        const path = provenance[index];
        validateRelativePath(path, label + ".provenance[" + index + "]", errors);
        if (seen.has(path)) errors.push(label + ".provenance lists " + path + " twice");
        seen.add(path);
      }
    }
    const relevant = entry.relevant;
    if (!Array.isArray(relevant)) {
      errors.push(label + ".relevant must be an array of document or chunk IDs");
    } else {
      const seen = new Set();
      for (let index = 0; index < relevant.length; index += 1) {
        const id = relevant[index];
        if (typeof id !== "string" || id.length === 0) {
          errors.push(label + ".relevant[" + index + "] must be a non-empty string");
        } else if (seen.has(id)) {
          errors.push(label + ".relevant lists " + id + " twice");
        } else {
          seen.add(id);
        }
      }
    }
    const expectedEmpty = entry.expectedEmpty;
    if (expectedEmpty !== undefined && typeof expectedEmpty !== "boolean") {
      errors.push(label + ".expectedEmpty must be a boolean");
    }
    if (expectedEmpty === true && Array.isArray(relevant) && relevant.length > 0) {
      errors.push(label + ": an expected-empty query must not list relevant IDs");
    }
    if (expectedEmpty !== true && Array.isArray(relevant) && relevant.length === 0) {
      errors.push(label + ": a scored query needs at least one relevant ID (or expectedEmpty: true)");
    }
  }
  return errors;
}

/** Digest of the retrieval-relevant part of a query set. */
export function querySetDigest(querySet) {
  return sha256Hex(
    canonicalJson(
      querySet.queries.map((entry) => ({
        id: entry.id,
        query: entry.query,
        relevant: entry.relevant,
        expectedEmpty: entry.expectedEmpty === true,
      })),
    ),
  );
}

/**
 * Read and validate a query set. Provenance paths are checked against the
 * corpus root: they must be real checked-in corpus paths.
 */
export function loadQuerySet(file, options = {}) {
  const corpusRoot = options.corpusRoot ?? REPO_ROOT;
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new EvalError("EVAL_QUERY_SET_MISSING", "query set not found: " + file);
    }
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new EvalError("EVAL_QUERY_SET_INVALID", "query set is not valid JSON: " + file);
  }
  const errors = validateQuerySet(parsed);
  if (errors.length > 0) {
    throw new EvalError("EVAL_QUERY_SET_INVALID", file + ": " + errors.join("; "));
  }
  for (const entry of parsed.queries) {
    for (const path of entry.provenance) {
      if (!/^(?:skills|references|sources)\//u.test(path)) {
        throw new EvalError(
          "EVAL_QUERY_SET_INVALID",
          entry.id + ": provenance must point into skills/, references/ or sources/: " + path,
        );
      }
      const absolute = join(corpusRoot, ...path.split("/"));
      if (!absolute.startsWith(corpusRoot + sep) || !existsSync(absolute)) {
        throw new EvalError(
          "EVAL_QUERY_SET_INVALID",
          entry.id + ": provenance path does not exist in the corpus: " + path,
        );
      }
    }
  }
  return parsed;
}

/* ------------------------------------------------------------------ */
/* Holdout separation                                                 */
/* ------------------------------------------------------------------ */

function walkFiles(directory, extensions) {
  const files = [];
  if (!existsSync(directory)) return files;
  const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
    compareStrings(left.name, right.name),
  );
  for (const entry of entries) {
    const absolute = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkFiles(absolute, extensions));
    } else if (entry.isFile() && extensions.some((extension) => entry.name.endsWith(extension))) {
      files.push(absolute);
    }
  }
  return files;
}

function toPosix(root, absolute) {
  return relative(root, absolute).split(sep).join("/");
}

/**
 * Files in ranking-relevant code that reference the holdout. The holdout may
 * only be named by the harness and its policy test; any other reference in
 * core, CLI, MCP, adapter source, scripts, tests or the golden/baseline data
 * is a leak, because it would let a developer tune against it.
 */
export function findHoldoutLeaks(root = REPO_ROOT) {
  const violations = [];
  let scanned = 0;
  for (const directory of HOLDOUT_SCAN_ROOTS) {
    for (const file of walkFiles(join(root, ...directory.split("/")), HOLDOUT_SCAN_EXTENSIONS)) {
      const path = toPosix(root, file);
      if (HOLDOUT_SCAN_ALLOWLIST.has(path)) continue;
      scanned += 1;
      if (/holdout/iu.test(readFileSync(file, "utf8"))) violations.push(path);
    }
  }
  for (const path of HOLDOUT_FORBIDDEN_DATA) {
    const absolute = join(root, ...path.split("/"));
    if (!existsSync(absolute)) continue;
    scanned += 1;
    if (/holdout/iu.test(readFileSync(absolute, "utf8"))) violations.push(path);
  }
  return { violations, scanned };
}

/** Holdout entries that duplicate a golden query by ID or normalized text. */
export function findSetOverlap(golden, holdout) {
  const goldenTexts = new Set(golden.queries.map((entry) => entry.query.trim().toLowerCase()));
  const goldenIds = new Set(golden.queries.map((entry) => entry.id));
  const overlap = [];
  for (const entry of holdout.queries) {
    if (goldenIds.has(entry.id)) overlap.push("id " + entry.id);
    if (goldenTexts.has(entry.query.trim().toLowerCase())) overlap.push("query " + JSON.stringify(entry.query));
  }
  return overlap;
}

/* ------------------------------------------------------------------ */
/* Corpus, index and ranking                                          */
/* ------------------------------------------------------------------ */

/**
 * Build one deterministic evaluation state from the same catalogue the CLI
 * and the MCP server serve: a verified snapshot, one chunk per document and
 * the product's inverted index and ranking metadata. The caller must call
 * dispose() to remove the temporary store.
 */
export function buildEvalState(corpusRoot = REPO_ROOT) {
  const scratchRoot = mkdtempSync(join(tmpdir(), "nuxt-skills-eval-"));
  try {
    const built = buildSnapshot({
      corpusRoot,
      storeDir: join(scratchRoot, "store"),
      meta: FIXED_META,
    });
    const verification = verifySnapshot({ directory: built.directory, expectedId: built.id });
    const catalogue = catalogueSnapshot(verification.directory, verification.manifest);
    for (const document of catalogue.documents) {
      if (document.licence === null) {
        throw new EvalError("EVAL_CORPUS_INVALID", "document " + document.id + " has no licence");
      }
    }
    const search = indexDocuments({
      documents: catalogue.documents,
      readText: (document) => catalogue.readText(document),
    });
    return {
      scratchRoot,
      snapshotId: built.id,
      catalogue,
      search,
      documentIds: new Set(catalogue.documents.map((document) => document.id)),
      chunkIds: new Set(search.chunks.map((chunk) => chunk.chunkId)),
      chunkCount: search.chunks.length,
      dispose() {
        rmSync(scratchRoot, { recursive: true, force: true });
      },
    };
  } catch (error) {
    rmSync(scratchRoot, { recursive: true, force: true });
    throw error;
  }
}

function matchesExpected(hit, wanted) {
  return hit.chunkId === wanted || hit.documentId === wanted;
}

/**
 * Metrics of one ranked hit list against one query's expected IDs.
 *
 * - recall@k: distinct expected IDs matched in the first k hits / |expected|.
 * - precision@k: distinct expected IDs matched in the first k hits / k.
 * - nDCG@10: binary gains (one per newly matched expected ID) discounted by
 *   log2(rank + 1), divided by the ideal ordering of the expected IDs.
 * - reciprocal rank: 1 / rank of the first relevant hit, 0 when none.
 *
 * Exported so the sensitivity test can prove that swapping two ranks changes
 * nDCG while recall@1 stays identical.
 */
export function scoreHits(hits, relevant) {
  const expected = [...relevant];
  const matchedAt = (limit) => {
    const found = new Set();
    for (let position = 0; position < Math.min(limit, hits.length); position += 1) {
      const hit = hits[position];
      for (const wanted of expected) if (matchesExpected(hit, wanted)) found.add(wanted);
    }
    return found.size;
  };
  const seen = new Set();
  const gains = [];
  for (const hit of hits.slice(0, 10)) {
    let gain = 0;
    for (const wanted of expected) {
      if (!seen.has(wanted) && matchesExpected(hit, wanted)) {
        seen.add(wanted);
        gain += 1;
      }
    }
    gains.push(gain);
  }
  const dcg = gains.reduce((total, gain, position) => total + gain / Math.log2(position + 2), 0);
  const ideal = Array.from({ length: Math.min(expected.length, 10) }, (_, position) =>
    1 / Math.log2(position + 2),
  ).reduce((total, value) => total + value, 0);
  let firstRank = 0;
  for (let position = 0; position < hits.length; position += 1) {
    if (expected.some((wanted) => matchesExpected(hits[position], wanted))) {
      firstRank = position + 1;
      break;
    }
  }
  const metrics = {};
  for (const k of K_VALUES) metrics["recallAt" + k] = round(matchedAt(k) / expected.length);
  for (const k of K_VALUES) metrics["precisionAt" + k] = round(matchedAt(k) / k);
  metrics.ndcgAt10 = ideal === 0 ? 0 : round(Math.min(1, dcg / ideal));
  metrics.reciprocalRank = firstRank === 0 ? 0 : round(1 / firstRank);
  return metrics;
}

/**
 * Rank every query of one set against one state and compute its metrics.
 * Throws EVAL_QUERY_SET_STALE when an expected ID is no longer in the corpus.
 */
export function evaluateQuerySet(state, querySet) {
  const rows = [];
  for (const entry of querySet.queries) {
    for (const wanted of entry.relevant) {
      if (!state.documentIds.has(wanted) && !state.chunkIds.has(wanted)) {
        throw new EvalError(
          "EVAL_QUERY_SET_STALE",
          querySet.id + " query " + entry.id + ": relevant ID is not in the corpus: " + wanted,
        );
      }
    }
    const hits = searchDocuments(state.search, {
      query: parseQuery(entry.query),
      limit: RANK_LIMIT,
    }).ranked.hits;
    const base = {
      id: entry.id,
      category: entry.category,
      query: entry.query,
      provenance: [...entry.provenance],
      relevant: [...entry.relevant],
      topDocumentId: hits[0]?.documentId ?? null,
    };
    if (entry.expectedEmpty === true) {
      rows.push({ ...base, expectedEmpty: true, emptyPassed: hits.length === 0, metrics: null });
      continue;
    }
    rows.push({
      ...base,
      expectedEmpty: false,
      emptyPassed: null,
      metrics: scoreHits(hits, entry.relevant),
    });
  }
  const positive = rows.filter((row) => row.expectedEmpty !== true);
  const mean = (select) =>
    positive.length === 0
      ? null
      : round(positive.reduce((total, row) => total + select(row), 0) / positive.length);
  const metrics = {};
  for (const key of METRIC_KEYS) {
    metrics[key] = mean((row) => (key === "mrr" ? row.metrics.reciprocalRank : row.metrics[key]));
  }
  const negativeRows = rows.filter((row) => row.expectedEmpty === true);
  return {
    rows,
    metrics,
    negative: {
      total: negativeRows.length,
      passed: negativeRows.filter((row) => row.emptyPassed).length,
    },
  };
}

/**
 * Determinism verdict for a list of per-run projections: the digest of each
 * run must be identical.
 */
export function checkDeterminism(projections) {
  const digests = projections.map((projection) => "sha256:" + sha256Hex(canonicalJson(projection)));
  const identical = digests.length > 0 && digests.every((digest) => digest === digests[0]);
  return { runs: projections.length, identical, digests };
}

/**
 * Execute the whole pipeline `runs` times (default 3) and assert that every
 * run produces the same index ID, per-query metrics and aggregate metrics.
 */
export function runEvaluation(querySet, options = {}) {
  const runs = options.runs ?? 3;
  if (!Number.isSafeInteger(runs) || runs < 1 || runs > 10) {
    throw new EvalError("EVAL_USAGE", "runs must be an integer between 1 and 10");
  }
  const corpusRoot = options.corpusRoot ?? REPO_ROOT;
  const projections = [];
  let first = null;
  let corpus = null;
  for (let run = 0; run < runs; run += 1) {
    const state = buildEvalState(corpusRoot);
    try {
      const evaluation = evaluateQuerySet(state, querySet);
      projections.push({
        indexId: state.search.index.id,
        metrics: evaluation.metrics,
        queries: evaluation.rows.map((row) => ({
          id: row.id,
          expectedEmpty: row.expectedEmpty === true,
          emptyPassed: row.emptyPassed,
          metrics: row.metrics,
        })),
      });
      if (run === 0) {
        first = evaluation;
        corpus = { documents: state.catalogue.documents.length, chunks: state.chunkCount, indexId: state.search.index.id };
      }
    } finally {
      state.dispose();
    }
  }
  const determinism = checkDeterminism(projections);
  return {
    ...first,
    corpus,
    determinism,
  };
}

/* ------------------------------------------------------------------ */
/* Baseline                                                            */
/* ------------------------------------------------------------------ */

/** Validate a registered baseline document; returns error strings. */
export function validateBaseline(value) {
  const errors = [];
  if (!isPlainObject(value)) return ["baseline must be a JSON object"];
  if (value.schema !== BASELINE_SCHEMA) errors.push("schema must be " + BASELINE_SCHEMA);
  if (value.schemaVersion !== SCHEMA_VERSION) errors.push("schemaVersion must be " + SCHEMA_VERSION);
  if (typeof value.rankingVersion !== "string" || value.rankingVersion.length === 0) {
    errors.push("rankingVersion must be a non-empty string");
  }
  if (typeof value.registeredAt !== "string" || Number.isNaN(Date.parse(value.registeredAt))) {
    errors.push("registeredAt must be an ISO timestamp");
  }
  if (typeof value.reviewNote !== "string" || value.reviewNote.length === 0) {
    errors.push("reviewNote must be a non-empty string");
  }
  const querySet = value.querySet;
  if (!isPlainObject(querySet)) {
    errors.push("querySet is required");
  } else {
    if (typeof querySet.id !== "string" || querySet.id.length === 0) errors.push("querySet.id is required");
    if (typeof querySet.sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(querySet.sha256)) {
      errors.push("querySet.sha256 must be 64 lowercase hex characters");
    }
    if (!Number.isSafeInteger(querySet.queryCount) || querySet.queryCount < 1) {
      errors.push("querySet.queryCount must be a positive integer");
    }
  }
  const corpus = value.corpus;
  if (!isPlainObject(corpus) || typeof corpus.indexId !== "string" || !/^sha256:[0-9a-f]{64}$/u.test(corpus.indexId)) {
    errors.push("corpus.indexId must be sha256:<64 hex>");
  }
  const metrics = value.metrics;
  if (!isPlainObject(metrics)) {
    errors.push("metrics is required");
  } else {
    for (const metric of METRIC_KEYS) {
      const number = metrics[metric];
      if (typeof number !== "number" || !Number.isFinite(number) || number < 0 || number > 1) {
        errors.push("metrics." + metric + " must be a number between 0 and 1");
      }
    }
  }
  if (value.override !== undefined) {
    const override = value.override;
    if (!isPlainObject(override)) {
      errors.push("override must be an object");
    } else {
      if (typeof override.reason !== "string" || override.reason.trim().length === 0) {
        errors.push("override.reason must be a non-empty string");
      }
      if (
        !Array.isArray(override.regressedMetrics) ||
        override.regressedMetrics.length === 0 ||
        override.regressedMetrics.some((metric) => typeof metric !== "string" || metric.length === 0)
      ) {
        errors.push("override.regressedMetrics must be a non-empty array of metric names");
      }
    }
  }
  const queries = value.queries;
  if (!isPlainObject(queries) || Object.keys(queries).length === 0) {
    errors.push("queries must be a non-empty object");
    return errors;
  }
  for (const [id, entry] of Object.entries(queries)) {
    if (!isPlainObject(entry)) {
      errors.push("queries." + id + " must be an object");
      continue;
    }
    if (entry.expectedEmpty === true) {
      if (typeof entry.passed !== "boolean") errors.push("queries." + id + ".passed must be a boolean");
      continue;
    }
    for (const metric of QUERY_METRIC_KEYS) {
      const number = entry[metric];
      if (typeof number !== "number" || !Number.isFinite(number) || number < 0 || number > 1) {
        errors.push("queries." + id + "." + metric + " must be a number between 0 and 1");
      }
    }
  }
  return errors;
}

/** Compare a fresh report with the registered baseline. */
export function compareWithBaseline(baseline, report) {
  const changes = [];
  if (baseline.rankingVersion !== report.rankingVersion) {
    changes.push({
      scope: "rankingVersion",
      metric: "rankingVersion",
      baseline: baseline.rankingVersion,
      current: report.rankingVersion,
    });
  }
  if (baseline.querySet.sha256 !== report.set.sha256) {
    changes.push({
      scope: "querySet",
      metric: "sha256",
      baseline: baseline.querySet.sha256,
      current: report.set.sha256,
    });
  }
  if (baseline.corpus.indexId !== report.corpus.indexId) {
    changes.push({
      scope: "corpus",
      metric: "indexId",
      baseline: baseline.corpus.indexId,
      current: report.corpus.indexId,
    });
  }
  for (const metric of METRIC_KEYS) {
    const before = baseline.metrics[metric];
    const after = report.metrics[metric];
    if (before !== after) {
      changes.push({
        scope: "mean",
        metric,
        baseline: before,
        current: after,
        delta: typeof before === "number" && typeof after === "number" ? round(after - before) : null,
      });
    }
  }
  const currentById = new Map(report.queries.map((entry) => [entry.id, entry]));
  const ids = [...new Set([...Object.keys(baseline.queries), ...currentById.keys()])].sort(compareStrings);
  for (const id of ids) {
    const before = baseline.queries[id];
    const after = currentById.get(id);
    if (before === undefined) {
      changes.push({ scope: "query", id, metric: "-", baseline: null, current: "added" });
      continue;
    }
    if (after === undefined) {
      changes.push({ scope: "query", id, metric: "-", baseline: "present", current: "removed" });
      continue;
    }
    if (after.expectedEmpty === true) {
      if (before.expectedEmpty !== true || before.passed !== after.emptyPassed) {
        changes.push({
          scope: "query",
          id,
          metric: "expectedEmpty",
          baseline: before.expectedEmpty === true ? before.passed : false,
          current: after.emptyPassed,
        });
      }
      continue;
    }
    if (before.expectedEmpty === true) {
      changes.push({ scope: "query", id, metric: "-", baseline: "expectedEmpty", current: "scored" });
      continue;
    }
    for (const metric of QUERY_METRIC_KEYS) {
      if (before[metric] !== after.metrics[metric]) {
        changes.push({
          scope: "query",
          id,
          metric,
          baseline: before[metric],
          current: after.metrics[metric],
          delta: round(after.metrics[metric] - before[metric]),
        });
      }
    }
  }
  return { changed: changes.length > 0, changes };
}

/**
 * Build the baseline document from one deterministic report.
 *
 * `override` is only set when a reviewer accepted metrics worse than the
 * previous baseline: its reason (the review note) and the regressed metric
 * names are recorded in the baseline itself, so the exception is auditable.
 */
export function createBaseline({ querySet, report, note, override = null, now = new Date() }) {
  if (typeof note !== "string" || note.trim().length === 0) {
    throw new EvalError("EVAL_USAGE", "accepting a baseline requires a non-empty review note");
  }
  return {
    schema: BASELINE_SCHEMA,
    schemaVersion: SCHEMA_VERSION,
    rankingVersion: report.rankingVersion,
    registeredAt: now.toISOString(),
    generatedBy: "scripts/eval.mjs --accept",
    reviewNote: note,
    ...(override === null
      ? {}
      : {
          override: {
            reason: note,
            regressedMetrics: [...override.regressedMetrics],
          },
        }),
    querySet: {
      id: querySet.id,
      sha256: report.set.sha256,
      queryCount: report.set.queryCount,
    },
    corpus: {
      documents: report.corpus.documents,
      chunks: report.corpus.chunks,
      indexId: report.corpus.indexId,
    },
    metricConvention: METRIC_CONVENTION,
    metrics: report.metrics,
    queries: Object.fromEntries(
      report.queries.map((entry) =>
        entry.expectedEmpty === true
          ? [entry.id, { expectedEmpty: true, passed: entry.emptyPassed }]
          : [entry.id, entry.metrics],
      ),
    ),
  };
}

/* ------------------------------------------------------------------ */
/* Report                                                              */
/* ------------------------------------------------------------------ */

function buildReport({ mode, querySet, evaluation, corpus }) {
  return {
    schema: REPORT_SCHEMA,
    schemaVersion: SCHEMA_VERSION,
    generatedBy: "scripts/eval.mjs",
    mode,
    rankingVersion: RANKING_VERSION,
    metricConvention: METRIC_CONVENTION,
    set: {
      id: querySet.id,
      sha256: querySetDigest(querySet),
      queryCount: querySet.queries.length,
      positiveQueries: querySet.queries.filter((entry) => entry.expectedEmpty !== true).length,
      negativeQueries: querySet.queries.filter((entry) => entry.expectedEmpty === true).length,
    },
    corpus,
    metrics: evaluation.metrics,
    negative: evaluation.negative,
    queries: evaluation.rows,
    determinism: evaluation.determinism,
  };
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

function formatMetric(value) {
  return value === null || value === undefined ? "-" : value.toFixed(6);
}

function printTable(querySet, evaluation, options = {}) {
  const lines = [];
  lines.push(
    "Nuxt Skills eval · " + querySet.id + " · " + RANKING_VERSION +
      " · " + options.documents + " documents · " + options.chunks + " chunks",
  );
  lines.push(
    "queries " + querySet.queries.length + " (" + evaluation.negative.total +
      " expected-empty, excluded from the means) · index " + options.indexId,
  );
  if (options.determinism) {
    lines.push(
      "determinism: " + (options.determinism.identical ? "identical" : "DIFFERENT") +
        " across " + options.determinism.runs + " runs",
    );
  }
  lines.push("");
  const columns = [
    ["R@1", (row) => row.recallAt1],
    ["R@3", (row) => row.recallAt3],
    ["R@5", (row) => row.recallAt5],
    ["R@10", (row) => row.recallAt10],
    ["P@10", (row) => row.precisionAt10],
    ["nDCG@10", (row) => row.ndcgAt10],
    ["RR", (row) => row.reciprocalRank],
  ];
  lines.push(["query".padEnd(34), ...columns.map(([label]) => label.padStart(9))].join(" "));
  for (const row of evaluation.rows) {
    if (row.expectedEmpty === true) {
      lines.push(
        [row.id.padEnd(34), ...columns.map((_, position) => (position === columns.length - 1 ? (row.emptyPassed ? "empty:ok" : "empty:FAIL") : "-").padStart(9))].join(" "),
      );
      continue;
    }
    lines.push(
      [row.id.padEnd(34), ...columns.map(([, select]) => formatMetric(select(row.metrics)).padStart(9))].join(" "),
    );
  }
  const aggregate = { ...evaluation.metrics, reciprocalRank: evaluation.metrics.mrr };
  lines.push(
    ["mean".padEnd(34), ...columns.map(([, select]) => formatMetric(select(aggregate)).padStart(9))].join(" "),
  );
  return lines.join("\n") + "\n";
}

function printDeltas(comparison) {
  const lines = [];
  lines.push("");
  lines.push(
    "baseline: " + (comparison.changed ? "CHANGED" : "unchanged") + " · " + comparison.changes.length + " difference(s)",
  );
  if (!comparison.changed) return lines.join("\n") + "\n";
  lines.push(["scope".padEnd(9), "query/".padEnd(28), "metric".padEnd(15), "baseline".padStart(14), "current".padStart(14), "delta".padStart(11)].join(" "));
  for (const change of comparison.changes) {
    lines.push(
      [
        change.scope.padEnd(9),
        String(change.id ?? "-").padEnd(28),
        String(change.metric).padEnd(15),
        String(change.baseline ?? "-").padStart(14),
        String(change.current ?? "-").padStart(14),
        String(change.delta ?? "-").padStart(11),
      ].join(" "),
    );
  }
  lines.push("");
  lines.push(
    "DECISION REQUIRED: the ranking, query set or corpus changed. Review the deltas, then run " +
      '`npm run eval:accept -- --note "<why this is the new baseline>"`. If a metric genuinely ' +
      "decreases, `--accept` refuses unless the review explicitly adds `--override`; the reason " +
      "is then recorded in the baseline.",
  );
  return lines.join("\n") + "\n";
}

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

const HELP = `Usage: node scripts/eval.mjs [options]

  --check            Evaluate the selected set and compare with its baseline (default)
  --compare          Alias of --check
  --baseline         Print the current metrics without comparing
  --accept           Rewrite the baseline (requires --note)
  --note <text>      Review note recorded with an accepted baseline
  --override         With --accept: record the note as an override of the metric floor
  --baseline-file <path>  Baseline to compare with or rewrite (default: the selected set's)
  --holdout          Select the holdout set (default: golden); it has its own baseline
  --json             Print the machine-readable report instead of the table
  --help             Show this help

The harness is offline: it only reads the checked-in corpus and query sets.
--holdout --check gates the holdout against eval/baseline-holdout.json; the
holdout is never used to tune ranking parameters.
Exit codes: 0 pass, 1 change without a decision, 2 usage, invalid input or a
refused --accept.
`;

export function parseArgs(argv) {
  const options = {
    mode: "check",
    json: false,
    note: null,
    baselineFile: null,
    holdout: false,
    override: false,
    help: false,
  };
  let explicitMode = null;
  const setMode = (mode) => {
    if (explicitMode !== null && explicitMode !== mode) {
      throw new EvalError("EVAL_USAGE", "--" + explicitMode + " and --" + mode + " cannot be combined");
    }
    explicitMode = mode;
    options.mode = mode;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--check" || arg === "--compare") setMode("check");
    else if (arg === "--baseline") setMode("baseline");
    else if (arg === "--accept") setMode("accept");
    else if (arg === "--holdout") options.holdout = true;
    else if (arg === "--override") options.override = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--baseline-file") {
      const value = argv[index + 1];
      if (value === undefined || value.length === 0) {
        throw new EvalError("EVAL_USAGE", "--baseline-file needs a non-empty value");
      }
      options.baselineFile = resolve(value);
      index += 1;
    } else if (arg === "--note") {
      const value = argv[index + 1];
      if (value === undefined || value.length === 0) {
        throw new EvalError("EVAL_USAGE", "--note needs a non-empty value");
      }
      if (options.note !== null) throw new EvalError("EVAL_USAGE", "--note appears twice");
      options.note = value;
      index += 1;
    } else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new EvalError("EVAL_USAGE", "unknown option: " + arg);
  }
  if (options.note !== null && options.mode !== "accept") {
    throw new EvalError("EVAL_USAGE", "--note is only valid with --accept");
  }
  if (options.override && options.mode !== "accept") {
    throw new EvalError("EVAL_USAGE", "--override is only valid with --accept");
  }
  if (options.mode === "accept" && options.note === null) {
    throw new EvalError("EVAL_USAGE", "--accept requires --note <review note>");
  }
  if (options.baselineFile === null) {
    options.baselineFile = options.holdout ? HOLDOUT_BASELINE_PATH : BASELINE_PATH;
  }
  return options;
}

function baselineLabel(file) {
  const absolute = resolve(file);
  if (absolute === BASELINE_PATH) return "eval/baseline.json";
  if (absolute === HOLDOUT_BASELINE_PATH) return "eval/baseline-holdout.json";
  return "the requested baseline file";
}

/**
 * The selected query set. The holdout is only evaluated against its own
 * baseline and is still checked against the golden set: a shared ID or query
 * text would contaminate the separation.
 */
function selectedSet(options) {
  if (!options.holdout) return loadQuerySet(GOLDEN_PATH);
  const golden = loadQuerySet(GOLDEN_PATH);
  const holdout = loadQuerySet(HOLDOUT_PATH);
  const overlap = findSetOverlap(golden, holdout);
  if (overlap.length > 0) {
    throw new EvalError("EVAL_HOLDOUT_OVERLAP", "holdout duplicates the golden set: " + overlap.join(", "));
  }
  return holdout;
}

/** Separation block attached to every holdout report (never combined). */
function separationOf(options, leaks) {
  if (!options.holdout) return null;
  return {
    rule: "The holdout set is evaluated only; it is never used to tune ranking parameters.",
    scannedFiles: leaks.scanned,
    overlap: [],
    combinedWithGolden: false,
  };
}

function readBaseline(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new EvalError(
        "EVAL_BASELINE_MISSING",
        "no baseline at " + file + ": print the current metrics with --baseline, review them, then register them with --accept --note <text>",
      );
    }
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new EvalError("EVAL_BASELINE_INVALID", "baseline is not valid JSON: " + file);
  }
  const errors = validateBaseline(parsed);
  if (errors.length > 0) {
    throw new EvalError("EVAL_BASELINE_INVALID", file + ": " + errors.join("; "));
  }
  return parsed;
}

/**
 * Read the previous baseline for the acceptance floor.
 *
 * A missing file is a first registration: there is nothing to compare. An
 * existing but unreadable file (invalid JSON, no metrics) is refused unless
 * the review explicitly passed --override, because silently skipping the
 * floor would let a renamed or corrupted baseline self-bless a regression.
 * Unlike readBaseline it tolerates an older schema: metrics that no longer
 * exist are simply not compared.
 */
function readFloorBaseline(file, options = {}) {
  if (!existsSync(file)) return { previous: null, unreadable: false };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    parsed = null;
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.metrics)) {
    if (options.override !== true) {
      throw new EvalError(
        "EVAL_BASELINE_INVALID",
        "the previous baseline at " + file + " is unreadable or has no metrics: fix it, or pass --override to record the exception",
      );
    }
    return { previous: null, unreadable: true };
  }
  return { previous: parsed, unreadable: false };
}

function writeJsonAtomic(file, value) {
  const absolute = resolve(file);
  mkdirSync(dirname(absolute), { recursive: true });
  const temporary = absolute + ".tmp-" + process.pid;
  writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", "utf8");
  renameSync(temporary, absolute);
}

function requireDeterministic(evaluation) {
  if (!evaluation.determinism.identical) {
    throw new EvalError(
      "EVAL_NONDETERMINISTIC",
      "three executions produced different metrics: " + evaluation.determinism.digests.join(", "),
    );
  }
}

function runCheck(options, leaks) {
  const querySet = selectedSet(options);
  const baseline = readBaseline(options.baselineFile);
  const evaluation = runEvaluation(querySet);
  requireDeterministic(evaluation);
  const report = buildReport({
    mode: options.holdout ? "holdout-check" : "check",
    querySet,
    evaluation,
    corpus: evaluation.corpus,
  });
  const comparison = compareWithBaseline(baseline, report);
  report.baseline = {
    file: baselineLabel(options.baselineFile),
    compared: true,
    changed: comparison.changed,
    decision: comparison.changed ? "required" : "none",
    changes: comparison.changes,
  };
  const separation = separationOf(options, leaks);
  if (separation !== null) report.separation = separation;
  if (options.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    process.stdout.write(
      printTable(querySet, evaluation, {
        documents: report.corpus.documents,
        chunks: report.corpus.chunks,
        indexId: report.corpus.indexId,
        determinism: report.determinism,
      }),
    );
    process.stdout.write(printDeltas(comparison));
    if (separation !== null) {
      process.stdout.write(
        "\nholdout is gated against its own baseline and never combined with the golden set; " +
          separation.scannedFiles + " ranking-relevant files scanned for leaks, none found.\n",
      );
    }
  }
  return comparison.changed ? 1 : 0;
}

function runBaseline(options, leaks) {
  const querySet = selectedSet(options);
  const evaluation = runEvaluation(querySet);
  requireDeterministic(evaluation);
  const report = buildReport({
    mode: options.holdout ? "holdout-baseline" : "baseline",
    querySet,
    evaluation,
    corpus: evaluation.corpus,
  });
  const separation = separationOf(options, leaks);
  if (separation !== null) report.separation = separation;
  if (options.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    process.stdout.write(
      printTable(querySet, evaluation, {
        documents: report.corpus.documents,
        chunks: report.corpus.chunks,
        indexId: report.corpus.indexId,
        determinism: report.determinism,
      }),
    );
  }
  return 0;
}

function runAccept(options) {
  const querySet = selectedSet(options);
  const evaluation = runEvaluation(querySet);
  requireDeterministic(evaluation);
  const report = buildReport({ mode: "accept", querySet, evaluation, corpus: evaluation.corpus });
  // Acceptance floor: a reviewed note is not enough to bless a regression.
  // Every aggregate metric present in the previous baseline must stay at or
  // above its value, every per-query metric must stay at or above its value,
  // and no expected-empty query may fail (including a newly added one). An
  // unreadable previous baseline is refused above. An intentional exception
  // needs --override and its reason (the note) is written into the baseline.
  const { previous, unreadable } = readFloorBaseline(options.baselineFile, {
    override: options.override,
  });
  const regressed = new Set();
  if (unreadable) regressed.add("previous-baseline-unreadable");
  if (previous !== null) {
    for (const metric of METRIC_KEYS) {
      const before = previous.metrics[metric];
      const after = report.metrics[metric];
      if (typeof before === "number" && typeof after === "number" && after < before) {
        regressed.add(metric);
      }
    }
    for (const row of report.queries) {
      const before = previous.queries?.[row.id];
      if (row.expectedEmpty === true) {
        if (row.emptyPassed === false) regressed.add("query:" + row.id + ":expectedEmpty");
        continue;
      }
      if (before === undefined || before.expectedEmpty === true) continue;
      for (const metric of QUERY_METRIC_KEYS) {
        const beforeValue = before[metric];
        const afterValue = row.metrics[metric];
        if (
          typeof beforeValue === "number" &&
          typeof afterValue === "number" &&
          afterValue < beforeValue
        ) {
          regressed.add("query:" + row.id + ":" + metric);
        }
      }
    }
  }
  const regressedMetrics = [...regressed].sort(compareStrings);
  if (regressedMetrics.length > 0 && !options.override) {
    throw new EvalError(
      "EVAL_ACCEPT_REGRESSION",
      "refusing to accept a baseline below the previous one: " + regressedMetrics.join(", ") +
        " (rerun with --override only if the decrease is intentional; the note is recorded as the override reason)",
    );
  }
  const baseline = createBaseline({
    querySet,
    report,
    note: options.note,
    override: regressedMetrics.length === 0 ? null : { regressedMetrics },
  });
  writeJsonAtomic(options.baselineFile, baseline);
  report.baseline = {
    file: baselineLabel(options.baselineFile),
    compared: false,
    changed: false,
    decision: regressedMetrics.length === 0 ? "accepted" : "accepted-with-override",
    reviewNote: options.note,
    ...(regressedMetrics.length === 0 ? {} : { override: { regressedMetrics } }),
  };
  if (options.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    process.stdout.write(
      printTable(querySet, evaluation, {
        documents: report.corpus.documents,
        chunks: report.corpus.chunks,
        indexId: report.corpus.indexId,
        determinism: report.determinism,
      }),
    );
    process.stdout.write("\nbaseline written to " + baselineLabel(options.baselineFile) + " · review note: " + options.note + "\n");
  }
  return 0;
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(HELP);
    return 0;
  }
  const leaks = findHoldoutLeaks();
  if (leaks.violations.length > 0) {
    throw new EvalError(
      "EVAL_HOLDOUT_LEAK",
      "ranking-relevant code references the holdout: " + leaks.violations.join(", "),
    );
  }
  if (options.mode === "accept") return runAccept(options);
  if (options.mode === "baseline") return runBaseline(options, leaks);
  return runCheck(options, leaks);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    if (error instanceof EvalError) {
      process.stderr.write("eval: " + error.message + "\n");
      process.exitCode = error.code === "EVAL_NONDETERMINISTIC" ? 1 : 2;
    } else {
      throw error;
    }
  }
}
