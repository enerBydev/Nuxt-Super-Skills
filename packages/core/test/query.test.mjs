/**
 * Behavioral tests for query parsing and versioned BM25 ranking.
 *
 * Every assertion runs against the built JavaScript in `dist/`, the same
 * artifact consumers import. Locale independence is proved twice: by
 * replacing `String.prototype.localeCompare` with a throwing function and by
 * running the same query in child processes with different `LANG`, `LC_ALL`
 * and `TZ` values. The golden fixture is regenerated from real code and
 * compared byte for byte.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  BM25_B,
  BM25_K1,
  QUERY_ERROR_CODES,
  QUERY_ERROR_EXIT_CODES,
  QUERY_LIMITS,
  QueryError,
  RANKING_ERROR_CODES,
  RANKING_LIMITS,
  RANKING_VERSION,
  RankingError,
  buildInvertedIndex,
  isQueryError,
  isRankingError,
  parseQuery,
  queryExitCode,
  rankIndex,
  roundScore,
  tokenize,
} from "../dist/index.js";
import { applyGoldenPolicy, formatByteDiff } from "../test-support/golden.mjs";

const CORE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const CORE_ENTRY_URL = pathToFileURL(fileURLToPath(new URL("../dist/index.js", import.meta.url))).href;
const CORPUS_ROOT = fileURLToPath(new URL("fixtures/corpus", import.meta.url));
const GOLDEN_PATH = fileURLToPath(new URL("fixtures/golden/search-routing.json", import.meta.url));

function runInChild(script, environment = {}) {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: CORE_ROOT,
    env: { ...process.env, CORE_ENTRY_URL, ...environment },
    encoding: "utf8",
    timeout: 120000,
  });
  assert.equal(result.status, 0, `child failed: ${result.stderr || result.error?.message || "unknown"}`);
  return result.stdout;
}

function expectQueryError(fn, code) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof QueryError, `expected QueryError, got ${String(error)}`);
    assert.equal(error.code, code);
    assert.equal(queryExitCode(error), 2);
    return error;
  }
  return assert.fail(`expected ${code} to be thrown`);
}

function expectRankingError(fn, code) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof RankingError, `expected RankingError, got ${String(error)}`);
    assert.equal(error.code, code);
    return error;
  }
  return assert.fail(`expected ${code} to be thrown`);
}

function termsOf(text) {
  return parseQuery(text).terms;
}

function chunk(documentId, ordinal, text) {
  return { documentId, chunkId: `${documentId}#${ordinal}`, ordinal, text };
}

function meta(documentId, fields = {}) {
  return { documentId, skill: null, source: null, sourcePriority: 0, ...fields };
}

function indexOf(chunks) {
  return buildInvertedIndex({ chunks });
}

function hitIds(result) {
  return result.hits.map((hit) => hit.chunkId);
}

/**
 * Independent BM25 computation for one term and one chunk, with the
 * parameters written literally. It does not import the module constants, so
 * a drift in k1, b or the formula changes the implementation's output but
 * not this expectation.
 */
function expectedBm25({ termFrequency, length, averageLength, documentFrequency, chunkCount }) {
  const k1 = 1.2;
  const b = 0.75;
  const idf = Math.log(1 + (chunkCount - documentFrequency + 0.5) / (documentFrequency + 0.5));
  const lengthRatio = averageLength === 0 ? 0 : length / averageLength;
  const denominator = termFrequency + k1 * (1 - b + b * lengthRatio);
  const raw = (idf * (termFrequency * (k1 + 1))) / denominator;
  return Math.round(raw * 1e6) / 1e6;
}

/* ------------------------------------------------------------------ */
/* Query parser                                                        */
/* ------------------------------------------------------------------ */

test("query metadata, limits and exit codes are frozen and complete", () => {
  assert.ok(Object.isFrozen(QUERY_LIMITS));
  assert.equal(QUERY_LIMITS.maxCodePoints, 512);
  assert.ok(Object.isFrozen(QUERY_ERROR_CODES));
  assert.equal(new Set(QUERY_ERROR_CODES).size, QUERY_ERROR_CODES.length);
  assert.ok(Object.isFrozen(QUERY_ERROR_EXIT_CODES));
  for (const code of QUERY_ERROR_CODES) {
    assert.equal(QUERY_ERROR_EXIT_CODES[code], 2, code);
    const error = new QueryError(code, "message");
    assert.equal(queryExitCode(error), 2);
    assert.ok(isQueryError(error));
  }
  assert.equal(queryExitCode(new Error("other")), 1);
  assert.equal(isQueryError(new Error("other")), false);
});

test("terms are deduplicated in first-emission order and stopwords are dropped", () => {
  assert.deepEqual(termsOf("the route route middleware and pages"), [
    "route",
    "middleware",
    "pages",
  ]);
  assert.deepEqual(termsOf("Route"), ["route"]);
  assert.deepEqual(termsOf("the and of"), []);
});

test("identifier spellings share terms through the tokenizer", () => {
  const expected = ["use", "fetch", "usefetch"];
  assert.deepEqual(termsOf("useFetch"), expected);
  assert.deepEqual(termsOf("use-fetch"), expected);
  assert.deepEqual(termsOf("use_fetch"), expected);
  assert.deepEqual(termsOf("USE FETCH"), ["use", "fetch"]);
});

test("skill and source filters are parsed once each", () => {
  const parsed = parseQuery("pages skill:nuxt-routing source:nuxt-docs");
  assert.deepEqual(parsed.terms, ["pages"]);
  assert.deepEqual(parsed.filters, { skill: "nuxt-routing", source: "nuxt-docs" });
  assert.equal(parsed.text, "pages skill:nuxt-routing source:nuxt-docs");
  assert.ok(Object.isFrozen(parsed));
  assert.ok(Object.isFrozen(parsed.terms));
  assert.ok(Object.isFrozen(parsed.filters));
});

test("empty, whitespace and punctuation queries parse to an empty AST", () => {
  for (const text of ["", "   ", "\t\n", "?!,.", "()[]"]) {
    const parsed = parseQuery(text);
    assert.deepEqual(parsed.terms, [], text);
    assert.deepEqual(parsed.filters, { skill: null, source: null }, text);
  }
});

test("field names are exact lowercase words; unknown operators are rejected", () => {
  const upper = expectQueryError(() => parseQuery("Skill:nuxt-routing"), "QUERY_UNKNOWN_FIELD");
  assert.equal(upper.field, "Skill");
  expectQueryError(() => parseQuery("SKILL:nuxt-routing"), "QUERY_UNKNOWN_FIELD");
  expectQueryError(() => parseQuery("foo:bar"), "QUERY_UNKNOWN_FIELD");
  expectQueryError(() => parseQuery("skill-x:value"), "QUERY_UNKNOWN_FIELD");
});

test("prototype keys are rejected as field names and values", () => {
  for (const query of ["__proto__:x", "constructor:x", "prototype:x", "skill:__proto__", "source:constructor"]) {
    expectQueryError(() => parseQuery(query), "QUERY_FORBIDDEN_KEY");
  }
});

test("filter values are required and validated", () => {
  expectQueryError(() => parseQuery("skill:"), "QUERY_SYNTAX");
  expectQueryError(() => parseQuery("source:"), "QUERY_SYNTAX");
  expectQueryError(() => parseQuery("skill:a:b"), "QUERY_SYNTAX");
});

test("a repeated filter is an explicit error, not an implicit union", () => {
  const error = expectQueryError(() => parseQuery("skill:a skill:b"), "QUERY_DUPLICATE_FILTER");
  assert.equal(error.details.field, "skill");
  assert.equal(error.details.previous, "a");
  assert.equal(error.details.next, "b");
  expectQueryError(() => parseQuery("source:a source:a"), "QUERY_DUPLICATE_FILTER");
});

test("negation, required and phrase operators are rejected instead of degraded", () => {
  for (const query of ["-route", "+route", "!route", '"route middleware"', 'route "middleware"']) {
    expectQueryError(() => parseQuery(query), "QUERY_UNSUPPORTED_OPERATOR");
  }
});

test("URL schemes and drive paths remain free text", () => {
  assert.deepEqual(termsOf("https://nuxt.com/docs"), ["https", "nuxt", "com", "docs"]);
  assert.deepEqual(termsOf("C:\\Users\\nuxt"), ["c", "users", "nuxt"]);
  assert.deepEqual(termsOf("C:/Users/nuxt"), ["c", "users", "nuxt"]);
  // A known field wins over the URL heuristic: this is a filter, not a URL.
  assert.deepEqual(parseQuery("skill://x").filters, { skill: "//x", source: null });
});

test("non-string and control-character input is rejected", () => {
  for (const value of [42, null, undefined, [], {}, true]) {
    expectQueryError(() => parseQuery(value), "QUERY_INPUT_INVALID");
  }
  expectQueryError(() => parseQuery("route\u0000middleware"), "QUERY_SYNTAX");
  expectQueryError(() => parseQuery("route\u007f"), "QUERY_SYNTAX");
  // Tab, LF and CR are whitespace, not rejected controls.
  assert.deepEqual(termsOf("route\tmiddleware"), ["route", "middleware"]);
});

test("the 512 limit is measured in code points, not UTF-16 code units", () => {
  const astral = "𐐀";
  assert.equal(parseQuery("a".repeat(512)).text.length, 512);
  const tooLong = expectQueryError(() => parseQuery("a".repeat(513)), "QUERY_TOO_LONG");
  assert.equal(tooLong.details.length, 513);
  assert.equal(tooLong.details.max, 512);

  // 300 astral characters are 600 UTF-16 units but only 300 code points.
  const astral300 = parseQuery(astral.repeat(300));
  assert.equal(astral300.text.length, 600);
  // Exactly 512 astral code points (1024 units) is accepted; 513 is not.
  assert.equal(parseQuery(astral.repeat(512)).text.length, 1024);
  expectQueryError(() => parseQuery(astral.repeat(513)), "QUERY_TOO_LONG");
  // A mixed boundary: 1 BMP + 511 astral = 512 code points.
  parseQuery("a" + astral.repeat(511));
  expectQueryError(() => parseQuery("a" + astral.repeat(512)), "QUERY_TOO_LONG");
});

/* ------------------------------------------------------------------ */
/* Ranking: metadata, parameters and empty results                     */
/* ------------------------------------------------------------------ */

test("ranking metadata, BM25 parameters and limits are exact and frozen", () => {
  assert.equal(RANKING_VERSION, "bm25-v1");
  assert.equal(BM25_K1, 1.2);
  assert.equal(BM25_B, 0.75);
  assert.deepEqual(RANKING_LIMITS, { defaultLimit: 10, maxLimit: 50, scoreDecimals: 6 });
  assert.ok(Object.isFrozen(RANKING_LIMITS));
  assert.ok(Object.isFrozen(RANKING_ERROR_CODES));
  assert.equal(new Set(RANKING_ERROR_CODES).size, RANKING_ERROR_CODES.length);
});

test("the ranking version is part of every result", () => {
  const index = indexOf([chunk("a.md", 0, "route middleware")]);
  const result = rankIndex(index, "route");
  assert.equal(result.rankingVersion, RANKING_VERSION);
  assert.equal(result.rankingVersion, "bm25-v1");
  const empty = rankIndex(index, "");
  assert.equal(empty.rankingVersion, "bm25-v1");
});

test("empty, stopword-only and unknown-term queries return deterministic empty results", () => {
  const index = indexOf([chunk("a.md", 0, "route middleware"), chunk("b.md", 0, "server route")]);
  for (const query of ["", "   ", "the and of", "nonexistentterm"]) {
    const first = rankIndex(index, query);
    const second = rankIndex(index, query);
    assert.deepEqual(first, second);
    assert.equal(first.totalHits, 0, query);
    assert.deepEqual(first.hits, [], query);
  }
});

test("a filter that matches nothing returns an empty result, not an error", () => {
  const index = indexOf([chunk("a.md", 0, "route middleware")]);
  const documents = [meta("a.md", { skill: "nuxt-routing", source: "nuxt-docs" })];
  assert.deepEqual(rankIndex(index, "route", { documents, skill: "nuxt-server" }).hits, []);
  assert.deepEqual(rankIndex(index, "route", { documents, source: "vue-docs" }).hits, []);
  assert.deepEqual(rankIndex(index, "route", { skill: "nuxt-routing" }).hits, []);
  assert.deepEqual(rankIndex(index, "skill:nuxt-server route", { documents }).hits, []);
});

test("a filter-only query lists matching chunks with score zero in tie-break order", () => {
  const index = indexOf([
    chunk("b.md", 0, "one"),
    chunk("a.md", 1, "two"),
    chunk("a.md", 0, "three"),
    chunk("c.md", 0, "four"),
  ]);
  const documents = [
    meta("a.md", { source: "nuxt-docs", sourcePriority: 5 }),
    meta("b.md", { source: "nuxt-docs", sourcePriority: 9 }),
    meta("c.md", { source: "nuxt-docs", sourcePriority: 5 }),
  ];
  const result = rankIndex(index, "source:nuxt-docs", { documents });
  assert.deepEqual(hitIds(result), ["b.md#0", "a.md#0", "a.md#1", "c.md#0"]);
  for (const hit of result.hits) assert.equal(hit.score, 0);
  // Without a filter a query with no terms stays empty.
  assert.equal(rankIndex(index, "").totalHits, 0);
});

/* ------------------------------------------------------------------ */
/* Ranking: BM25 behavior                                              */
/* ------------------------------------------------------------------ */

test("more occurrences of a term rank higher at equal chunk length", () => {
  const index = indexOf([
    chunk("more.md", 0, "route route alpha beta"),
    chunk("less.md", 0, "route alpha beta gamma"),
  ]);
  const result = rankIndex(index, "route");
  assert.deepEqual(hitIds(result), ["more.md#0", "less.md#0"]);
  assert.ok(result.hits[0].score > result.hits[1].score);
});

test("longer chunks are penalized at equal term frequency", () => {
  const index = indexOf([
    chunk("short.md", 0, "route alpha"),
    chunk("long.md", 0, "route " + "alpha ".repeat(19).trim()),
  ]);
  const result = rankIndex(index, "route");
  assert.deepEqual(hitIds(result), ["short.md#0", "long.md#0"]);
  assert.ok(result.hits[0].score > result.hits[1].score);
});

test("BM25 scores equal an independent computation with literal k1 and b", () => {
  const chunks = [
    chunk("a.md", 0, "route route alpha beta"),
    chunk("b.md", 0, "route alpha beta gamma delta epsilon"),
    chunk("c.md", 0, "route alpha"),
  ];
  const index = indexOf(chunks);
  const result = rankIndex(index, "route");

  const lengths = chunks.map((entry) => tokenize(entry.text).length);
  const averageLength = lengths.reduce((sum, value) => sum + value, 0) / lengths.length;
  const byId = new Map(chunks.map((entry, position) => [entry.chunkId, lengths[position]]));
  for (const hit of result.hits) {
    const expected = expectedBm25({
      termFrequency: hit.chunkId === "a.md#0" ? 2 : 1,
      length: byId.get(hit.chunkId),
      averageLength,
      documentFrequency: chunks.length,
      chunkCount: chunks.length,
    });
    assert.equal(hit.score, expected, hit.chunkId);
  }
  // Same tf, longer chunk loses; more occurrences beat the length penalty.
  const scores = new Map(result.hits.map((hit) => [hit.chunkId, hit.score]));
  assert.ok(scores.get("c.md#0") > scores.get("b.md#0"));
  assert.ok(scores.get("a.md#0") > scores.get("c.md#0"));
});

test("scores are rounded to six decimals before sorting and output", () => {
  assert.equal(roundScore(0), 0);
  assert.equal(roundScore(-0), 0);
  assert.equal(roundScore(1 / 3), 0.333333);
  assert.equal(roundScore(1.2345674), 1.234567);
  assert.equal(roundScore(1.2345675), 1.234568);
  const index = indexOf([chunk("a.md", 0, "route middleware useFetch")]);
  for (const hit of rankIndex(index, "route middleware useFetch").hits) {
    assert.equal(hit.score, roundScore(hit.score));
    assert.ok(Math.abs(hit.score * 1e6 - Math.round(hit.score * 1e6)) < 1e-6);
  }
});

/* ------------------------------------------------------------------ */
/* Ranking: total order                                                */
/* ------------------------------------------------------------------ */

test("equal scores fall back to source priority before document ID", () => {
  const index = indexOf([
    chunk("b.md", 0, "route alpha"),
    chunk("a.md", 0, "route alpha"),
    chunk("c.md", 0, "route alpha"),
  ]);
  const documents = [
    meta("a.md", { sourcePriority: 5 }),
    meta("b.md", { sourcePriority: 5 }),
    meta("c.md", { sourcePriority: 9 }),
  ];
  const result = rankIndex(index, "route", { documents });
  assert.deepEqual(hitIds(result), ["c.md#0", "a.md#0", "b.md#0"]);
  const scores = new Set(result.hits.map((hit) => hit.score));
  assert.equal(scores.size, 1, "the crafted chunks must tie on score");
});

test("document ID breaks a tie before ordinal, using UTF-16 order", () => {
  const index = indexOf([
    chunk("b.md", 1, "route alpha"),
    chunk("a.md", 0, "middleware beta"),
  ]);
  // Both terms occur once in a two-token chunk: equal score. Route's posting
  // is inserted first, so only the document tie-breaker produces a.md first.
  const result = rankIndex(index, "route middleware");
  assert.deepEqual(hitIds(result), ["a.md#0", "b.md#1"]);
  assert.equal(result.hits[0].score, result.hits[1].score);
});

test("chunk ordinal breaks a tie inside one document", () => {
  const index = indexOf([
    chunk("a.md", 1, "route alpha"),
    chunk("a.md", 0, "middleware beta"),
  ]);
  const result = rankIndex(index, "route middleware");
  assert.deepEqual(hitIds(result), ["a.md#0", "a.md#1"]);
  assert.equal(result.hits[0].score, result.hits[1].score);
});

test("document IDs sort by code unit, never by locale collation", () => {
  const index = indexOf([
    chunk("á.md", 0, "route alpha"),
    chunk("B.md", 0, "route alpha"),
    chunk("a.md", 0, "route alpha"),
  ]);
  const result = rankIndex(index, "route");
  assert.deepEqual(result.hits.map((hit) => hit.documentId), ["B.md", "a.md", "á.md"]);
  assert.equal(new Set(result.hits.map((hit) => hit.score)).size, 1);
});

test("default metadata is null skill/source and priority zero", () => {
  const index = indexOf([chunk("a.md", 0, "route alpha"), chunk("b.md", 0, "route alpha")]);
  const result = rankIndex(index, "route", { documents: [meta("b.md", { sourcePriority: 3 })] });
  assert.deepEqual(hitIds(result), ["b.md#0", "a.md#0"]);
  const defaults = result.hits[1];
  assert.equal(defaults.skill, null);
  assert.equal(defaults.source, null);
  assert.equal(defaults.sourcePriority, 0);
});

/* ------------------------------------------------------------------ */
/* Ranking: filters                                                    */
/* ------------------------------------------------------------------ */

function filterFixture() {
  const index = indexOf([
    chunk("z.md", 0, "route middleware"),
    chunk("a.md", 0, "route middleware route"),
    chunk("b.md", 1, "route"),
    chunk("b.md", 0, "route route"),
    chunk("c.md", 0, "middleware"),
  ]);
  const documents = [
    meta("z.md", { skill: "other", source: "s1", sourcePriority: 100 }),
    meta("a.md", { skill: "nuxt-routing", source: "s2", sourcePriority: 10 }),
    meta("b.md", { skill: "nuxt-routing", source: "s1", sourcePriority: 5 }),
    meta("c.md", { skill: "nuxt-routing", source: "s2", sourcePriority: 1 }),
  ];
  return { index, documents };
}

test("filters never alter the relative order of the remaining results", () => {
  const { index, documents } = filterFixture();
  const full = rankIndex(index, "route middleware", { documents, limit: 50 });
  for (const [options, predicate] of [
    [{ skill: "nuxt-routing" }, (hit) => hit.skill === "nuxt-routing"],
    [{ source: "s2" }, (hit) => hit.source === "s2"],
    [{ skill: "nuxt-routing", source: "s2" }, (hit) => hit.skill === "nuxt-routing" && hit.source === "s2"],
  ]) {
    const filtered = rankIndex(index, "route middleware", { documents, limit: 50, ...options });
    assert.deepEqual(filtered.hits, full.hits.filter(predicate));
  }
});

test("query filters and option filters agree and combine with AND", () => {
  const { index, documents } = filterFixture();
  const viaQuery = rankIndex(index, "skill:nuxt-routing source:s2 route middleware", { documents });
  const viaOptions = rankIndex(index, "route middleware", {
    documents,
    skill: "nuxt-routing",
    source: "s2",
  });
  assert.deepEqual(viaQuery.hits, viaOptions.hits);
  assert.equal(viaQuery.totalHits, viaOptions.totalHits);
  assert.ok(viaQuery.totalHits > 0);
  // Two different values for one field cannot both hold.
  assert.equal(
    rankIndex(index, "skill:nuxt-routing route", { documents, skill: "other" }).totalHits,
    0,
  );
  // Repeating the same value in both places is harmless.
  assert.deepEqual(
    rankIndex(index, "skill:nuxt-routing route", { documents, skill: "nuxt-routing" }),
    rankIndex(index, "skill:nuxt-routing route", { documents }),
  );
});

test("filters are applied before the limit, not after it", () => {
  const index = indexOf([
    chunk("z.md", 0, "route route route"),
    chunk("a.md", 0, "route alpha beta gamma delta"),
  ]);
  const documents = [
    meta("z.md", { skill: "other", sourcePriority: 100 }),
    meta("a.md", { skill: "nuxt-routing", sourcePriority: 10 }),
  ];
  const unfilteredTop = rankIndex(index, "route", { documents, limit: 1 });
  assert.equal(unfilteredTop.hits[0].documentId, "z.md");
  const filteredTop = rankIndex(index, "route", { documents, skill: "nuxt-routing", limit: 1 });
  const expected = rankIndex(index, "route", { documents, skill: "nuxt-routing", limit: 50 });
  assert.equal(filteredTop.hits.length, 1);
  assert.equal(filteredTop.hits[0].documentId, "a.md");
  assert.deepEqual(filteredTop.hits, expected.hits.slice(0, 1));
});

/* ------------------------------------------------------------------ */
/* Ranking: limits, validation and errors                              */
/* ------------------------------------------------------------------ */

test("the limit defaults to 10, caps at 50 and never changes totalHits", () => {
  const chunks = [];
  for (let position = 0; position < 60; position += 1) {
    chunks.push(chunk(`d${String(position).padStart(2, "0")}.md`, 0, "route alpha"));
  }
  const index = indexOf(chunks);
  const defaultLimit = rankIndex(index, "route");
  assert.equal(defaultLimit.hits.length, 10);
  assert.equal(defaultLimit.totalHits, 60);
  const one = rankIndex(index, "route", { limit: 1 });
  assert.equal(one.hits.length, 1);
  assert.equal(one.totalHits, 60);
  assert.deepEqual(one.hits, defaultLimit.hits.slice(0, 1));
  const max = rankIndex(index, "route", { limit: 50 });
  assert.equal(max.hits.length, 50);
  assert.equal(max.totalHits, 60);
  assert.deepEqual(rankIndex(index, "route", { limit: 50 }), max);

  for (const limit of [0, 51, -1, 1.5, "2", null]) {
    expectRankingError(() => rankIndex(index, "route", { limit }), "RANKING_INPUT_INVALID");
  }
});

test("document metadata is validated and duplicates are rejected", () => {
  const index = indexOf([chunk("a.md", 0, "route")]);
  expectRankingError(
    () => rankIndex(index, "route", { documents: [meta("a.md"), meta("a.md")] }),
    "RANKING_DOCUMENT_DUPLICATE",
  );
  expectRankingError(
    () => rankIndex(index, "route", { documents: [{ documentId: "a.md", extra: 1 }] }),
    "RANKING_DOCUMENT_INVALID",
  );
  expectRankingError(
    () => rankIndex(index, "route", { documents: [{ documentId: "" }] }),
    "RANKING_DOCUMENT_INVALID",
  );
  expectRankingError(
    () => rankIndex(index, "route", { documents: [meta("a.md", { sourcePriority: -1 })] }),
    "RANKING_DOCUMENT_INVALID",
  );
  expectRankingError(
    () => rankIndex(index, "route", { documents: [meta("a.md", { sourcePriority: 1.5 })] }),
    "RANKING_DOCUMENT_INVALID",
  );
  expectRankingError(
    () => rankIndex(index, "route", { documents: [meta("a.md", { skill: 7 })] }),
    "RANKING_DOCUMENT_INVALID",
  );
  expectRankingError(
    () => rankIndex(index, "route", { documents: "a.md" }),
    "RANKING_INPUT_INVALID",
  );
});

test("unknown options are rejected", () => {
  const index = indexOf([chunk("a.md", 0, "route")]);
  expectRankingError(() => rankIndex(index, "route", { unknown: true }), "RANKING_INPUT_INVALID");
  expectRankingError(() => rankIndex(index, "route", null), "RANKING_INPUT_INVALID");
});

test("a malformed index fails closed with RANKING_INDEX_INVALID", () => {
  expectRankingError(() => rankIndex({}, "route"), "RANKING_INDEX_INVALID");
  expectRankingError(() => rankIndex(null, "route"), "RANKING_INDEX_INVALID");
  const index = indexOf([chunk("a.md", 0, "route alpha")]);
  expectRankingError(
    () => rankIndex({ ...index, stats: { ...index.stats, chunkCount: 99 } }, "route"),
    "RANKING_INDEX_INVALID",
  );
  expectRankingError(
    () => rankIndex({ ...index, terms: [...index.terms].reverse() }, "route"),
    "RANKING_INDEX_INVALID",
  );
  expectRankingError(
    () => rankIndex({ ...index, schemaVersion: 99 }, "route"),
    "RANKING_INDEX_INVALID",
  );
});

test("parser errors propagate unchanged through rankIndex", () => {
  const index = indexOf([chunk("a.md", 0, "route")]);
  try {
    rankIndex(index, "-route");
    assert.fail("expected a QueryError");
  } catch (error) {
    assert.ok(error instanceof QueryError);
    assert.equal(error.code, "QUERY_UNSUPPORTED_OPERATOR");
  }
});

test("an already parsed AST is accepted, deduplicated and validated", () => {
  const index = indexOf([chunk("a.md", 0, "route alpha")]);
  const parsed = parseQuery("route route");
  assert.deepEqual(parsed.terms, ["route"]);
  const fromAst = rankIndex(index, parsed);
  const fromText = rankIndex(index, "route");
  assert.equal(fromAst.query, "route route");
  assert.deepEqual(fromAst.hits, fromText.hits);
  assert.equal(fromAst.totalHits, fromText.totalHits);
  const manual = rankIndex(index, {
    text: "route",
    terms: ["route", "route"],
    filters: { skill: null, source: null },
  });
  assert.deepEqual(manual, fromText);
  expectRankingError(
    () => rankIndex(index, { text: "route", terms: ["route"], filters: {}, extra: 1 }),
    "RANKING_INPUT_INVALID",
  );
  expectRankingError(
    () => rankIndex(index, { text: "route", terms: ["route"], filters: { unknown: null } }),
    "RANKING_INPUT_INVALID",
  );
  expectRankingError(
    () => rankIndex(index, { text: "route", terms: ["not a term"], filters: { skill: null, source: null } }),
    "RANKING_INPUT_INVALID",
  );
});

test("results and hits are frozen records", () => {
  const index = indexOf([chunk("a.md", 0, "route")]);
  const result = rankIndex(index, "route");
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.hits));
  for (const hit of result.hits) assert.ok(Object.isFrozen(hit));
});

test("ranking errors and query errors are distinguishable", () => {
  const rankingError = new RankingError("RANKING_INPUT_INVALID", "x");
  const queryError = new QueryError("QUERY_SYNTAX", "y");
  assert.ok(isRankingError(rankingError));
  assert.ok(isQueryError(queryError));
  assert.equal(isRankingError(queryError), false);
  assert.equal(isQueryError(rankingError), false);
});

/* ------------------------------------------------------------------ */
/* Locale independence                                                 */
/* ------------------------------------------------------------------ */

const LOCALE_CHILD = `
const { buildInvertedIndex, parseQuery, rankIndex } = await import(process.env.CORE_ENTRY_URL);
const index = buildInvertedIndex({ chunks: [
  { documentId: "a.md", chunkId: "a#0", ordinal: 0, text: "Route middleware useFetch İstanbul" },
  { documentId: "B.md", chunkId: "B#0", ordinal: 0, text: "route server middleware" },
  { documentId: "á.md", chunkId: "á#0", ordinal: 0, text: "route alpha beta" },
]});
const parsed = parseQuery("I İ ı USE-FETCH route");
const result = rankIndex(index, parsed, { documents: [
  { documentId: "a.md", skill: "nuxt-routing", source: "nuxt-docs", sourcePriority: 3 },
  { documentId: "B.md", skill: "nuxt-server", source: "nuxt-docs", sourcePriority: 1 },
  { documentId: "á.md", skill: "nuxt-routing", source: "vue-docs", sourcePriority: 1 },
]});
process.stdout.write(JSON.stringify({ parsed, result }));
`;

test("the same query produces identical bytes under different LANG, LC_ALL and TZ", () => {
  const baseline = runInChild(LOCALE_CHILD, { LANG: "C", LC_ALL: "C", TZ: "UTC" });
  const environments = [
    { LANG: "tr_TR.UTF-8", LC_ALL: "tr_TR.UTF-8", TZ: "Europe/Istanbul" },
    { LANG: "es_ES.UTF-8", LC_ALL: "es_ES.UTF-8", TZ: "America/Los_Angeles" },
    { LANG: "ja_JP.UTF-8", LC_ALL: "ja_JP.UTF-8", TZ: "Asia/Tokyo" },
    { LANG: "tr_TR", LC_ALL: "", TZ: "UTC" },
  ];
  for (const environment of environments) {
    assert.equal(runInChild(LOCALE_CHILD, environment), baseline, JSON.stringify(environment));
  }
  const parsed = JSON.parse(baseline).parsed;
  // "I" is an English stopword and is dropped; "İ" keeps its combining dot.
  assert.deepEqual(parsed.terms.slice(0, 3), ["i\u0307", "ı", "use"]);
});

test("query and ranking never call localeCompare", () => {
  const index = indexOf([chunk("á.md", 0, "route alpha"), chunk("B.md", 0, "route alpha")]);
  const original = String.prototype.localeCompare;
  String.prototype.localeCompare = () => {
    throw new Error("localeCompare must not be called");
  };
  try {
    const parsed = parseQuery("Route middleware skill:nuxt-routing");
    const result = rankIndex(index, parsed, {
      documents: [
        meta("á.md", { skill: "nuxt-routing", sourcePriority: 1 }),
        meta("B.md", { skill: "nuxt-routing", sourcePriority: 1 }),
      ],
    });
    assert.deepEqual(result.hits.map((hit) => hit.documentId), ["B.md", "á.md"]);
  } finally {
    String.prototype.localeCompare = original;
  }
});

/* ------------------------------------------------------------------ */
/* Golden fixture                                                      */
/* ------------------------------------------------------------------ */

const SYNTHETIC_DATA_SKILL = [
  "## Data fetching",
  "",
  "The useFetch composable wraps useAsyncData and $fetch for SSR-safe data",
  "loading. Call useFetch in a page or component setup; a server route handler",
  "can share the same key. Invalidate cached data with refresh or clear.",
].join("\n");

const GOLDEN_DOCUMENTS = [
  {
    documentId: "skills/SKILL.md",
    file: "skills/SKILL.md",
    skill: "nuxt-super-skills",
    source: null,
    sourcePriority: 200,
  },
  {
    documentId: "skills/nuxt-routing/SKILL.md",
    file: "skills/nuxt-routing/SKILL.md",
    skill: "nuxt-routing",
    source: null,
    sourcePriority: 200,
  },
  {
    documentId: "references/nuxt-routing/pages.md",
    file: "references/nuxt-routing/pages.md",
    skill: "nuxt-routing",
    source: "nuxt-docs",
    sourcePriority: 100,
  },
  {
    documentId: "sources/nuxt-docs/docs/routing.md",
    file: "sources/content/nuxt-docs/docs/routing.md",
    skill: null,
    source: "nuxt-docs",
    sourcePriority: 50,
  },
  {
    documentId: "sources/nuxt-docs/docs/getting-started.md",
    file: "sources/content/nuxt-docs/docs/getting-started.md",
    skill: null,
    source: "nuxt-docs",
    sourcePriority: 50,
  },
  {
    documentId: "sources/nuxt-source/packages/nuxt/src/app/nuxt.ts.txt",
    file: "sources/content/nuxt-source/packages/nuxt/src/app/nuxt.ts.txt",
    skill: null,
    source: "nuxt-source",
    sourcePriority: 10,
  },
  {
    documentId: "skills/nuxt-data/SKILL.md",
    synthetic: SYNTHETIC_DATA_SKILL,
    skill: "nuxt-data",
    source: null,
    sourcePriority: 200,
  },
];

const GOLDEN_QUERIES = [
  "route middleware",
  "useFetch",
  "server route",
  "skill:nuxt-routing route",
  "source:nuxt-docs middleware",
  "the and of",
];

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function goldenDocuments() {
  return GOLDEN_DOCUMENTS.map((entry) => {
    if (entry.synthetic !== undefined) {
      return {
        documentId: entry.documentId,
        origin: "synthetic:authored in packages/core/test/query.test.mjs",
        synthetic: true,
        text: entry.synthetic,
        skill: entry.skill,
        source: entry.source,
        sourcePriority: entry.sourcePriority,
      };
    }
    return {
      documentId: entry.documentId,
      origin: `packages/core/test/fixtures/corpus/${entry.file}`,
      synthetic: false,
      text: readFileSync(`${CORPUS_ROOT}/${entry.file}`, "utf8"),
      skill: entry.skill,
      source: entry.source,
      sourcePriority: entry.sourcePriority,
    };
  });
}

/**
 * Regenerate the golden fixture from real code. Paragraphs become chunks;
 * nothing is hand-written except the corpus list and the query list.
 */
function buildGolden() {
  const documents = goldenDocuments();
  const chunks = [];
  for (const document of documents) {
    const paragraphs = document.text
      .split(/\n\s*\n/u)
      .map((paragraph) => paragraph.trim())
      .filter((paragraph) => paragraph.length > 0);
    paragraphs.forEach((paragraph, ordinal) => {
      chunks.push(chunk(document.documentId, ordinal, paragraph));
    });
  }
  const index = buildInvertedIndex({ chunks });
  const metadata = documents.map((document) => ({
    documentId: document.documentId,
    skill: document.skill,
    source: document.source,
    sourcePriority: document.sourcePriority,
  }));
  return {
    provenance: {
      issue: "ISS-M1-007",
      rankingVersion: RANKING_VERSION,
      bm25: { k1: BM25_K1, b: BM25_B },
      tokenizerVersion: index.tokenizerVersion,
      indexSchema: index.schema,
      indexSchemaVersion: index.schemaVersion,
      indexId: index.id,
      generatedBy: "packages/core/test/query.test.mjs",
      corpus: documents.map((document) => ({
        documentId: document.documentId,
        origin: document.origin,
        synthetic: document.synthetic,
        sha256: sha256(document.text),
        skill: document.skill,
        source: document.source,
        sourcePriority: document.sourcePriority,
      })),
      queries: GOLDEN_QUERIES,
    },
    cases: GOLDEN_QUERIES.map((query) => ({
      query,
      result: rankIndex(index, query, { documents: metadata, limit: 50 }),
    })),
  };
}

test("the golden search output matches byte for byte and covers the routing queries", () => {
  const generated = `${JSON.stringify(buildGolden(), null, 2)}\n`;
  const stored = readFileSync(GOLDEN_PATH, "utf8");
  applyGoldenPolicy({ goldenPath: GOLDEN_PATH, generated, stored, label: "search-routing" });
  const current = readFileSync(GOLDEN_PATH, "utf8");
  assert.ok(current === generated, formatByteDiff(generated, current, { label: "search routing golden" }));

  const fixture = JSON.parse(current);
  assert.equal(fixture.provenance.issue, "ISS-M1-007");
  assert.equal(fixture.provenance.rankingVersion, "bm25-v1");
  assert.deepEqual(fixture.provenance.bm25, { k1: 1.2, b: 0.75 });
  assert.deepEqual(
    fixture.cases.map((entry) => entry.query),
    GOLDEN_QUERIES,
  );
  for (const query of ["route middleware", "useFetch", "server route"]) {
    const entry = fixture.cases.find((candidate) => candidate.query === query);
    assert.ok(entry !== undefined, query);
    assert.equal(entry.result.query, query);
    assert.equal(entry.result.rankingVersion, "bm25-v1");
    assert.ok(entry.result.totalHits > 0, `${query} must match the routing corpus`);
  }
  // A stopword-only query is a deterministic empty result in the same bytes.
  const empty = fixture.cases.find((entry) => entry.query === "the and of");
  assert.equal(empty.result.totalHits, 0);
  assert.deepEqual(empty.result.hits, []);
});
