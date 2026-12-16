/**
 * Behavioral tests for deterministic token-budget packing.
 *
 * Every assertion runs against the built JavaScript in `dist/`, the same
 * artifact consumers import. The budget invariant is checked with a
 * shrinking-budget sweep, provenance is checked field by field, ranking order
 * is checked as a subsequence property, locale independence is proved with a
 * throwing `localeCompare` and child processes under different LANG/LC_ALL/TZ,
 * and the golden fixture is regenerated from real code (including source IDs
 * and licences parsed from the fixture corpus and registry) and compared byte
 * for byte.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  PACK_ERROR_CODES,
  PACK_LIMITS,
  PACK_POLICY,
  PACK_SEPARATOR_TOKENS,
  PACK_VERSION,
  PackError,
  buildInvertedIndex,
  getSource,
  isPackError,
  packHits,
  parseReference,
  parseRegistry,
  parseSkill,
  rankIndex,
  tokenize,
} from "../dist/index.js";
import { applyGoldenPolicy, formatByteDiff } from "../test-support/golden.mjs";

const CORE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const CORE_ENTRY_URL = pathToFileURL(fileURLToPath(new URL("../dist/index.js", import.meta.url))).href;
const CORPUS_ROOT = fileURLToPath(new URL("fixtures/corpus", import.meta.url));
const GOLDEN_PATH = fileURLToPath(new URL("fixtures/golden/pack-routing.json", import.meta.url));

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

function expectPackError(fn, code) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof PackError, `expected PackError, got ${String(error)}`);
    assert.equal(error.code, code);
    assert.ok(isPackError(error));
    return error;
  }
  return assert.fail(`expected ${code} to be thrown`);
}

function hit(chunkId, documentId, ordinal, score = 0, fields = {}) {
  return {
    chunkId,
    documentId,
    ordinal,
    score,
    skill: null,
    source: null,
    sourcePriority: 0,
    ...fields,
  };
}

function content(chunkId, text, sourceIds = [], licence = "MIT") {
  return { chunkId, text, sourceIds, licence };
}

function tokenCount(value) {
  return tokenize(value).length;
}

/**
 * Independent cost computation written with the literal formula and the
 * literal separator of one token. It does not import PACK_SEPARATOR_TOKENS,
 * so a drift between the documented formula and the implementation shows up
 * as a failure here.
 */
function expectedCost(record) {
  const contentTokens = tokenCount(record.text);
  const chunkId = tokenCount(record.chunkId);
  const licence = tokenCount(record.licence);
  const sourceIds = record.sourceIds.reduce((sum, sourceId) => sum + tokenCount(sourceId), 0);
  const separators = record.sourceIds.length + 1;
  const overheadTokens = chunkId + licence + sourceIds + separators;
  return {
    contentTokens,
    chunkId,
    licence,
    sourceIds,
    separators,
    overheadTokens,
    totalTokens: contentTokens + overheadTokens,
  };
}

function bytesOf(value) {
  return JSON.stringify(value);
}

/* ------------------------------------------------------------------ */
/* Metadata, policy and error taxonomy                                 */
/* ------------------------------------------------------------------ */

test("pack metadata, policy and limits are exact and frozen", () => {
  assert.equal(PACK_VERSION, "pack-v1");
  assert.equal(PACK_SEPARATOR_TOKENS, 1);
  assert.deepEqual(PACK_LIMITS, {
    minTokens: 1,
    maxTokens: 32000,
    maxHits: 50,
    maxSourceIds: 64,
    maxFieldLength: 512,
    maxTextLength: 1048576,
  });
  assert.ok(Object.isFrozen(PACK_LIMITS));
  assert.deepEqual(PACK_POLICY, {
    selection: "greedy-ranking-order",
    truncation: "none",
    tokenMode: "index",
    separatorTokens: 1,
  });
  assert.ok(Object.isFrozen(PACK_POLICY));
  assert.ok(Object.isFrozen(PACK_ERROR_CODES));
  assert.equal(new Set(PACK_ERROR_CODES).size, PACK_ERROR_CODES.length);
  for (const code of PACK_ERROR_CODES) {
    const error = new PackError(code, "message");
    assert.equal(error.code, code);
    assert.ok(isPackError(error));
    assert.equal(error.name, "PackError");
  }
  assert.equal(isPackError(new Error("other")), false);
});

test("every result carries the pack version and a frozen stable schema", () => {
  const empty = packHits([], { maxTokens: 10, contents: [] });
  assert.equal(empty.packVersion, PACK_VERSION);
  assert.equal(empty.packVersion, "pack-v1");
  assert.ok(Object.isFrozen(empty));
  assert.ok(Object.isFrozen(empty.packed));
  assert.ok(Object.isFrozen(empty.skipped));
  const packed = packHits([hit("a.md#0", "a.md", 0)], {
    maxTokens: 100,
    contents: [content("a.md#0", "route middleware")],
  });
  assert.ok(Object.isFrozen(packed.packed));
  for (const record of packed.packed) {
    assert.ok(Object.isFrozen(record));
    assert.ok(Object.isFrozen(record.sourceIds));
    assert.ok(Object.isFrozen(record.overhead));
  }
});

/* ------------------------------------------------------------------ */
/* Token accounting                                                    */
/* ------------------------------------------------------------------ */

test("content cost is the tokenizer count of the complete text", () => {
  const text = "Route middleware useFetch and use-fetch share identifiers.";
  const record = content("a.md#0", text, ["nuxt-docs"], "MIT");
  const result = packHits([hit("a.md#0", "a.md", 0)], { maxTokens: 1000, contents: [record] });
  assert.equal(result.packed.length, 1);
  const packed = result.packed[0];
  assert.equal(packed.text, text);
  assert.equal(packed.contentTokens, tokenize(text).length);
  assert.equal(packed.contentTokens, tokenCount(text));
});

test("overhead equals the documented provenance formula", () => {
  const record = content("skills/nuxt-routing/SKILL.md#2", "Pages and layouts.", ["vue-router-docs", "nuxt-docs"], "CC-BY-4.0");
  const expected = expectedCost(record);
  const result = packHits([hit(record.chunkId, "skills/nuxt-routing/SKILL.md", 2)], {
    maxTokens: 1000,
    contents: [record],
  });
  const packed = result.packed[0];
  assert.equal(packed.contentTokens, expected.contentTokens);
  assert.equal(packed.overheadTokens, expected.overheadTokens);
  assert.equal(packed.totalTokens, expected.totalTokens);
  assert.deepEqual(packed.overhead, {
    chunkId: expected.chunkId,
    licence: expected.licence,
    sourceIds: expected.sourceIds,
    separators: expected.separators,
  });
  // The breakdown is complete: no hidden term.
  assert.equal(
    packed.overhead.chunkId + packed.overhead.licence + packed.overhead.sourceIds + packed.overhead.separators,
    packed.overheadTokens,
  );
  assert.equal(packed.contentTokens + packed.overheadTokens, packed.totalTokens);
});

test("source ID input order does not change the cost or the output", () => {
  const one = content("a.md#0", "route middleware", ["vue-docs", "nuxt-docs"], "MIT");
  const two = content("a.md#0", "route middleware", ["nuxt-docs", "vue-docs"], "MIT");
  const hits = [hit("a.md#0", "a.md", 0)];
  const first = packHits(hits, { maxTokens: 1000, contents: [one] });
  const second = packHits(hits, { maxTokens: 1000, contents: [two] });
  assert.deepEqual(first.packed[0].sourceIds, ["nuxt-docs", "vue-docs"]);
  assert.equal(bytesOf(first), bytesOf(second));
});

test("an empty text still costs its provenance overhead", () => {
  const record = content("a.md#0", "", [], "MIT");
  const cost = expectedCost(record).totalTokens;
  const hits = [hit("a.md#0", "a.md", 0)];
  const exact = packHits(hits, { maxTokens: cost, contents: [record] });
  assert.equal(exact.packed.length, 1);
  assert.equal(exact.packed[0].contentTokens, 0);
  assert.equal(exact.packed[0].totalTokens, cost);
  const below = packHits(hits, { maxTokens: cost - 1, contents: [record] });
  assert.equal(below.packed.length, 0);
  assert.equal(below.reason, "BUDGET_INSUFFICIENT");
});

test("used and remaining tokens always add up to the budget", () => {
  const contents = [
    content("a.md#0", "route middleware", ["nuxt-docs"], "MIT"),
    content("b.md#0", "server route handler", [], "MIT"),
    content("c.md#0", "pages layouts", ["vue-docs"], "CC-BY-4.0"),
  ];
  const hits = [
    hit("a.md#0", "a.md", 0, 3),
    hit("b.md#0", "b.md", 0, 2),
    hit("c.md#0", "c.md", 0, 1),
  ];
  for (let budget = 1; budget <= 80; budget += 1) {
    const result = packHits(hits, { maxTokens: budget, contents });
    const sum = result.packed.reduce((total, record) => total + record.totalTokens, 0);
    assert.equal(result.usedTokens, sum, `budget ${budget}`);
    assert.equal(result.remainingTokens, budget - sum, `budget ${budget}`);
  }
});

/* ------------------------------------------------------------------ */
/* Budget invariant                                                    */
/* ------------------------------------------------------------------ */

test("shrinking budgets never exceed the budget", () => {
  const contents = [
    content("a.md#0", "route middleware useFetch and server routes", ["nuxt-docs"], "MIT"),
    content("b.md#0", "pages layouts dynamic routes", ["vue-router-docs"], "CC-BY-4.0"),
    content("c.md#0", "", [], "MIT"),
    content("d.md#0", "a ".repeat(120).trim(), ["nuxt-source"], "MIT"),
  ];
  const hits = [
    hit("a.md#0", "a.md", 0, 4),
    hit("b.md#0", "b.md", 0, 3),
    hit("c.md#0", "c.md", 0, 2),
    hit("d.md#0", "d.md", 0, 1),
  ];
  const total = contents.reduce((sum, record) => sum + expectedCost(record).totalTokens, 0);
  let sawPacked = 0;
  for (let budget = 1; budget <= total + 3; budget += 1) {
    const result = packHits(hits, { maxTokens: budget, contents });
    assert.ok(result.usedTokens <= budget, `budget ${budget}: used ${result.usedTokens}`);
    assert.equal(result.remainingTokens, budget - result.usedTokens);
    for (const record of result.packed) {
      assert.ok(record.totalTokens <= budget, `budget ${budget}: chunk ${record.totalTokens}`);
    }
    if (result.packed.length > 0) sawPacked += 1;
  }
  assert.ok(sawPacked > 0, "the sweep must include at least one packed result");
});

test("a chunk larger than the whole budget is never included", () => {
  const record = content("a.md#0", "a ".repeat(300).trim(), ["nuxt-docs"], "MIT");
  const cost = expectedCost(record).totalTokens;
  assert.ok(cost > PACK_LIMITS.minTokens);
  const hits = [hit("a.md#0", "a.md", 0)];
  const result = packHits(hits, { maxTokens: PACK_LIMITS.minTokens, contents: [record] });
  assert.deepEqual(result.packed, []);
  assert.equal(result.usedTokens, 0);
  assert.equal(result.remainingTokens, 1);
  assert.equal(result.reason, "BUDGET_INSUFFICIENT");
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0].reason, "CHUNK_TOO_LARGE");
  assert.equal(result.skipped[0].totalTokens, cost);
});

test("the exact boundary is inclusive and one token less is not", () => {
  const record = content("a.md#0", "Route middleware useFetch", ["nuxt-docs"], "MIT");
  const cost = expectedCost(record).totalTokens;
  const hits = [hit("a.md#0", "a.md", 0)];
  const exact = packHits(hits, { maxTokens: cost, contents: [record] });
  assert.equal(exact.packed.length, 1);
  assert.equal(exact.usedTokens, cost);
  assert.equal(exact.remainingTokens, 0);
  const below = packHits(hits, { maxTokens: cost - 1, contents: [record] });
  assert.equal(below.packed.length, 0);
  assert.equal(below.usedTokens, 0);
  assert.equal(below.reason, "BUDGET_INSUFFICIENT");
});

test("greedy selection skips a chunk that does not fit and keeps later smaller ones", () => {
  const big = content("a.md#0", "alpha ".repeat(20).trim(), [], "MIT");
  const medium = content("b.md#0", "beta gamma", [], "MIT");
  const small = content("c.md#0", "delta epsilon", [], "MIT");
  const bigCost = expectedCost(big).totalTokens;
  const restCost = expectedCost(medium).totalTokens + expectedCost(small).totalTokens;
  assert.ok(bigCost - 1 >= restCost, "fixture must let both smaller chunks fit");
  const hits = [
    hit("a.md#0", "a.md", 0, 3),
    hit("b.md#0", "b.md", 0, 2),
    hit("c.md#0", "c.md", 0, 1),
  ];
  const result = packHits(hits, { maxTokens: bigCost - 1, contents: [big, medium, small] });
  assert.deepEqual(result.packed.map((record) => record.chunkId), ["b.md#0", "c.md#0"]);
  assert.deepEqual(result.skipped.map((record) => record.chunkId), ["a.md#0"]);
  // The skipped chunk costs more than this whole budget, so it can never fit.
  assert.equal(result.skipped[0].reason, "CHUNK_TOO_LARGE");
  assert.equal(result.skipped[0].remainingTokens, bigCost - 1);
  // With exactly enough for the first chunk, greedy takes it and stops.
  const exact = packHits(hits, { maxTokens: bigCost, contents: [big, medium, small] });
  assert.deepEqual(exact.packed.map((record) => record.chunkId), ["a.md#0"]);
  assert.equal(exact.remainingTokens, 0);
});

test("a chunk that fits the budget but not the remainder is BUDGET_EXHAUSTED", () => {
  const first = content("a.md#0", "alpha", [], "MIT");
  const second = content("b.md#0", "b ".repeat(12).trim(), [], "MIT");
  const firstCost = expectedCost(first).totalTokens;
  const secondCost = expectedCost(second).totalTokens;
  const budget = firstCost + secondCost - 1;
  assert.ok(secondCost <= budget, "the second chunk fits the whole budget");
  const hits = [hit("a.md#0", "a.md", 0, 2), hit("b.md#0", "b.md", 0, 1)];
  const result = packHits(hits, { maxTokens: budget, contents: [first, second] });
  assert.deepEqual(result.packed.map((record) => record.chunkId), ["a.md#0"]);
  assert.equal(result.skipped[0].chunkId, "b.md#0");
  assert.equal(result.skipped[0].reason, "BUDGET_EXHAUSTED");
  assert.equal(result.skipped[0].remainingTokens, budget - firstCost);
});

test("insufficient budget returns zero chunks with a machine-readable reason", () => {
  const contents = [content("a.md#0", "route middleware", [], "MIT")];
  const hits = [hit("a.md#0", "a.md", 0)];
  const result = packHits(hits, { maxTokens: 1, contents });
  assert.equal(result.reason, "BUDGET_INSUFFICIENT");
  assert.equal(result.packedCount, 0);
  assert.deepEqual(result.packed, []);
  assert.equal(result.totalHits, 1);
  assert.equal(result.skipped.length, 1);
  const fixture = JSON.parse(bytesOf(result));
  assert.equal(fixture.reason, "BUDGET_INSUFFICIENT");
  assert.equal(fixture.skipped[0].reason, "CHUNK_TOO_LARGE");
});

test("empty hits produce NO_HITS with an empty result", () => {
  for (const maxTokens of [1, 10, PACK_LIMITS.maxTokens]) {
    const result = packHits([], { maxTokens, contents: [] });
    assert.equal(result.reason, "NO_HITS");
    assert.equal(result.totalHits, 0);
    assert.equal(result.packedCount, 0);
    assert.equal(result.usedTokens, 0);
    assert.equal(result.remainingTokens, maxTokens);
    assert.deepEqual(result.packed, []);
    assert.deepEqual(result.skipped, []);
  }
});

test("the maximum budget packs content that fits and reports the rest", () => {
  const contents = [
    content("a.md#0", "route middleware", [], "MIT"),
    content("b.md#0", "server route", [], "MIT"),
  ];
  const hits = [hit("a.md#0", "a.md", 0, 2), hit("b.md#0", "b.md", 0, 1)];
  const result = packHits(hits, { maxTokens: PACK_LIMITS.maxTokens, contents });
  assert.equal(result.reason, "PACKED");
  assert.equal(result.packedCount, 2);
  assert.equal(result.usedTokens, expectedCost(contents[0]).totalTokens + expectedCost(contents[1]).totalTokens);
});

/* ------------------------------------------------------------------ */
/* Provenance and no truncation                                        */
/* ------------------------------------------------------------------ */

test("packed records preserve chunk ID, source IDs and licence", () => {
  const record = content("refs/pages.md#3", "Pages map files to routes.", ["vue-docs", "nuxt-docs"], "CC-BY-4.0");
  const result = packHits([hit("refs/pages.md#3", "refs/pages.md", 3, 1.25, { skill: "nuxt-routing", source: "nuxt-docs", sourcePriority: 100 })], {
    maxTokens: 1000,
    contents: [record],
  });
  const packed = result.packed[0];
  assert.equal(packed.chunkId, "refs/pages.md#3");
  assert.equal(packed.licence, "CC-BY-4.0");
  assert.deepEqual(packed.sourceIds, ["nuxt-docs", "vue-docs"]);
  assert.equal(packed.documentId, "refs/pages.md");
  assert.equal(packed.ordinal, 3);
  assert.equal(packed.score, 1.25);
  assert.equal(packed.skill, "nuxt-routing");
  assert.equal(packed.source, "nuxt-docs");
  assert.equal(packed.sourcePriority, 100);
});

test("packed text is complete: a chunk is included whole or not at all", () => {
  const text = "First paragraph with route middleware.\n\nSecond paragraph with useFetch.";
  const record = content("a.md#0", text, ["nuxt-docs"], "MIT");
  const result = packHits([hit("a.md#0", "a.md", 0)], { maxTokens: 1000, contents: [record] });
  assert.equal(result.packed[0].text, text);
  assert.equal(result.packed[0].contentTokens, tokenCount(text));
  const tooSmall = packHits([hit("a.md#0", "a.md", 0)], {
    maxTokens: expectedCost(record).totalTokens - 1,
    contents: [record],
  });
  assert.equal(tooSmall.packed.length, 0);
  assert.equal(bytesOf(tooSmall).includes("First paragraph"), false, "no partial content may leak");
});

test("authored content with no source IDs keeps its licence and chunk ID", () => {
  const record = content("skills/SKILL.md#0", "Router skill body.", [], "MIT");
  const result = packHits([hit("skills/SKILL.md#0", "skills/SKILL.md", 0)], { maxTokens: 100, contents: [record] });
  assert.deepEqual(result.packed[0].sourceIds, []);
  assert.equal(result.packed[0].licence, "MIT");
  assert.equal(result.packed[0].chunkId, "skills/SKILL.md#0");
});

/* ------------------------------------------------------------------ */
/* Ranking order                                                       */
/* ------------------------------------------------------------------ */

test("packed chunks are a subsequence of the ranking order", () => {
  const contents = [
    content("a.md#0", "a ".repeat(30).trim(), [], "MIT"),
    content("b.md#0", "beta", [], "MIT"),
    content("c.md#0", "c ".repeat(20).trim(), [], "MIT"),
    content("d.md#0", "delta", [], "MIT"),
    content("e.md#0", "epsilon", [], "MIT"),
  ];
  const hits = [
    hit("a.md#0", "a.md", 0, 5),
    hit("b.md#0", "b.md", 0, 4),
    hit("c.md#0", "c.md", 0, 3),
    hit("d.md#0", "d.md", 0, 2),
    hit("e.md#0", "e.md", 0, 1),
  ];
  const result = packHits(hits, { maxTokens: 60, contents });
  const order = hits.map((entry) => entry.chunkId);
  let position = 0;
  for (const record of result.packed) {
    const found = order.indexOf(record.chunkId, position);
    assert.ok(found >= position, "packing must not reorder hits");
    position = found + 1;
  }
  assert.ok(result.packed.length < hits.length, "the fixture must exclude something");
});

test("an inverted hit order is rejected instead of repacked", () => {
  const contents = [content("a.md#0", "alpha", [], "MIT"), content("b.md#0", "beta", [], "MIT")];
  const ordered = [hit("a.md#0", "a.md", 0, 2), hit("b.md#0", "b.md", 0, 1)];
  assert.equal(packHits(ordered, { maxTokens: 100, contents }).packedCount, 2);
  const error = expectPackError(
    () => packHits([...ordered].reverse(), { maxTokens: 100, contents }),
    "PACK_HIT_ORDER_INVALID",
  );
  assert.equal(error.details.position, 1);
  assert.equal(error.details.previous, "b.md#0");
  assert.equal(error.details.next, "a.md#0");
});

test("each ranking tie-breaker is enforced in order", () => {
  const contents = [
    content("a.md#0", "alpha", [], "MIT"),
    content("b.md#0", "beta", [], "MIT"),
    content("c.md#0", "gamma", [], "MIT"),
  ];
  const valid = [
    hit("a.md#0", "a.md", 0, 2, { sourcePriority: 1 }),
    hit("b.md#0", "b.md", 0, 2, { sourcePriority: 0 }),
    hit("c.md#0", "c.md", 0, 1),
  ];
  assert.equal(packHits(valid, { maxTokens: 100, contents }).packedCount, 3);
  for (let position = 1; position < valid.length; position += 1) {
    const inverted = [...valid];
    const previous = inverted[position - 1];
    inverted[position - 1] = inverted[position];
    inverted[position] = previous;
    expectPackError(() => packHits(inverted, { maxTokens: 100, contents }), "PACK_HIT_ORDER_INVALID");
  }
  // Same score, priority, document and ordinal: not a strict order.
  const equal = [hit("a.md#0", "a.md", 0, 1), hit("a.md#0b", "a.md", 0, 1)];
  expectPackError(() => packHits(equal, { maxTokens: 100, contents: [content("a.md#0", "x"), content("a.md#0b", "y")] }), "PACK_HIT_ORDER_INVALID");
});

/* ------------------------------------------------------------------ */
/* Duplicates and malformed input                                      */
/* ------------------------------------------------------------------ */

test("duplicate hit chunk IDs are rejected", () => {
  const error = expectPackError(
    () =>
      packHits([hit("a.md#0", "a.md", 0, 2), hit("a.md#0", "a.md", 0, 1)], {
        maxTokens: 100,
        contents: [content("a.md#0", "alpha")],
      }),
    "PACK_HIT_DUPLICATE",
  );
  assert.equal(error.details.chunkId, "a.md#0");
  assert.equal(error.details.first, 0);
  assert.equal(error.details.second, 1);
});

test("duplicate content records are rejected", () => {
  expectPackError(
    () =>
      packHits([hit("a.md#0", "a.md", 0)], {
        maxTokens: 100,
        contents: [content("a.md#0", "alpha"), content("a.md#0", "beta")],
      }),
    "PACK_CONTENT_DUPLICATE",
  );
});

test("invalid budgets are rejected", () => {
  const hits = [hit("a.md#0", "a.md", 0)];
  const contents = [content("a.md#0", "alpha")];
  for (const maxTokens of [-1, 0, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "10", null, undefined, true, {}, [], 32001, 2 ** 53]) {
    const error = expectPackError(() => packHits(hits, { maxTokens, contents }), "PACK_BUDGET_INVALID");
    assert.equal(error.field, "maxTokens");
  }
  for (const maxTokens of [PACK_LIMITS.minTokens, 64, PACK_LIMITS.maxTokens]) {
    assert.ok(packHits(hits, { maxTokens, contents }).maxTokens === maxTokens);
  }
});

test("a missing budget is rejected", () => {
  expectPackError(() => packHits([], { contents: [] }), "PACK_BUDGET_INVALID");
});

test("malformed hits are rejected", () => {
  const contents = [content("a.md#0", "alpha")];
  const base = () => hit("a.md#0", "a.md", 0, 1);
  const cases = [
    null,
    [],
    "hit",
    42,
    {},
    { ...base(), chunkId: "" },
    { ...base(), chunkId: " a.md#0" },
    { ...base(), chunkId: "a.md#0\u0000" },
    { ...base(), documentId: 7 },
    { ...base(), ordinal: -1 },
    { ...base(), ordinal: 1.5 },
    { ...base(), ordinal: "0" },
    { ...base(), score: Number.NaN },
    { ...base(), score: Number.POSITIVE_INFINITY },
    { ...base(), score: "1" },
    { ...base(), skill: 7 },
    { ...base(), source: {} },
    { ...base(), sourcePriority: -1 },
    { ...base(), sourcePriority: 1.5 },
    { ...base(), unknown: true },
  ];
  for (const hitValue of cases) {
    expectPackError(() => packHits([hitValue], { maxTokens: 100, contents }), "PACK_HIT_INVALID");
  }
  const missing = base();
  delete missing.chunkId;
  expectPackError(() => packHits([missing], { maxTokens: 100, contents }), "PACK_HIT_INVALID");
});

test("hits must be an array and bounded", () => {
  expectPackError(() => packHits("hits", { maxTokens: 100, contents: [] }), "PACK_INPUT_INVALID");
  const many = [];
  for (let position = 0; position <= PACK_LIMITS.maxHits; position += 1) {
    many.push(hit(`d${String(position).padStart(2, "0")}.md#0`, `d${String(position).padStart(2, "0")}.md`, 0, 100 - position));
  }
  expectPackError(() => packHits(many, { maxTokens: 100, contents: [] }), "PACK_INPUT_INVALID");
});

test("options and contents are strict", () => {
  expectPackError(() => packHits([], null), "PACK_INPUT_INVALID");
  expectPackError(() => packHits([], []), "PACK_INPUT_INVALID");
  expectPackError(() => packHits([], { maxTokens: 1, contents: [], extra: true }), "PACK_INPUT_INVALID");
  expectPackError(() => packHits([], { maxTokens: 1 }), "PACK_INPUT_INVALID");
  expectPackError(() => packHits([], { maxTokens: 1, contents: "none" }), "PACK_INPUT_INVALID");
});

test("malformed content records are rejected", () => {
  const hits = [hit("a.md#0", "a.md", 0)];
  const base = () => content("a.md#0", "alpha", ["nuxt-docs"], "MIT");
  const cases = [
    null,
    [],
    "content",
    { ...base(), chunkId: "" },
    { ...base(), chunkId: "a.md#0\n" },
    { ...base(), text: 7 },
    { ...base(), text: "x".repeat(PACK_LIMITS.maxTextLength + 1) },
    { ...base(), sourceIds: "nuxt-docs" },
    { ...base(), sourceIds: [""] },
    { ...base(), sourceIds: ["nuxt-docs", "nuxt-docs"] },
    { ...base(), sourceIds: new Array(PACK_LIMITS.maxSourceIds + 1).fill("s") },
    { ...base(), licence: "" },
    { ...base(), licence: " MIT" },
    { ...base(), licence: "MIT\u0000" },
    { ...base(), extra: true },
  ];
  for (const record of cases) {
    expectPackError(() => packHits(hits, { maxTokens: 100, contents: [record] }), "PACK_CONTENT_INVALID");
  }
  for (const field of ["chunkId", "text", "sourceIds", "licence"]) {
    const missing = base();
    delete missing[field];
    expectPackError(() => packHits(hits, { maxTokens: 100, contents: [missing] }), "PACK_CONTENT_INVALID");
  }
});

test("a hit without a content record is rejected", () => {
  const error = expectPackError(
    () => packHits([hit("a.md#0", "a.md", 0)], { maxTokens: 100, contents: [content("b.md#0", "beta")] }),
    "PACK_CONTENT_MISSING",
  );
  assert.equal(error.details.chunkId, "a.md#0");
});

test("unused content records are validated and then ignored", () => {
  const hits = [hit("a.md#0", "a.md", 0)];
  const used = content("a.md#0", "alpha");
  const baseline = packHits(hits, { maxTokens: 100, contents: [used] });
  const extra = packHits(hits, { maxTokens: 100, contents: [used, content("b.md#0", "beta")] });
  assert.equal(bytesOf(extra), bytesOf(baseline));
  expectPackError(
    () => packHits(hits, { maxTokens: 100, contents: [used, content("b.md#0", "beta", [], "")] }),
    "PACK_CONTENT_INVALID",
  );
});

/* ------------------------------------------------------------------ */
/* Determinism                                                         */
/* ------------------------------------------------------------------ */

function determinismFixture() {
  const hits = [
    hit("B.md#0", "B.md", 0, 2, { source: "s1", sourcePriority: 1 }),
    hit("á.md#0", "á.md", 0, 1, { skill: "ñ", source: "s2" }),
    hit("á.md#1", "á.md", 1, 1, { skill: "ñ", source: "s2" }),
  ];
  const contents = [
    content("B.md#0", "Route middleware İstanbul useFetch", ["á-source", "B-source"], "MIT"),
    content("á.md#0", "Otra página", ["z-source"], "CC-BY-4.0"),
    content("á.md#1", "Página con diseño", ["z-source"], "CC-BY-4.0"),
  ];
  return { hits, contents };
}

test("repeated calls produce identical bytes", () => {
  const { hits, contents } = determinismFixture();
  const first = packHits(hits, { maxTokens: 64, contents });
  const second = packHits(hits, { maxTokens: 64, contents });
  assert.deepEqual(first, second);
  assert.equal(bytesOf(first), bytesOf(second));
});

test("content array order and object key insertion order do not change the output", () => {
  const { hits, contents } = determinismFixture();
  const baseline = packHits(hits, { maxTokens: 64, contents });
  const reversed = packHits(hits, { maxTokens: 64, contents: [...contents].reverse() });
  assert.equal(bytesOf(reversed), bytesOf(baseline));
  const reshapedHits = hits.map((entry) => ({
    sourcePriority: entry.sourcePriority,
    source: entry.source,
    skill: entry.skill,
    score: entry.score,
    ordinal: entry.ordinal,
    documentId: entry.documentId,
    chunkId: entry.chunkId,
  }));
  const reshapedContents = contents.map((entry) => ({
    licence: entry.licence,
    sourceIds: entry.sourceIds,
    text: entry.text,
    chunkId: entry.chunkId,
  }));
  const reshaped = packHits(reshapedHits, { maxTokens: 64, contents: reshapedContents });
  assert.equal(bytesOf(reshaped), bytesOf(baseline));
});

test("packing never calls localeCompare", () => {
  const { hits, contents } = determinismFixture();
  const original = String.prototype.localeCompare;
  String.prototype.localeCompare = () => {
    throw new Error("localeCompare must not be called");
  };
  try {
    const result = packHits(hits, { maxTokens: 64, contents });
    assert.deepEqual(result.packed[0].sourceIds, ["B-source", "á-source"]);
  } finally {
    String.prototype.localeCompare = original;
  }
});

const LOCALE_CHILD = `
const { packHits } = await import(process.env.CORE_ENTRY_URL);
const hits = [
  { chunkId: "B.md#0", documentId: "B.md", ordinal: 0, score: 2, skill: null, source: "s1", sourcePriority: 1 },
  { chunkId: "á.md#0", documentId: "á.md", ordinal: 0, score: 1, skill: "ñ", source: "s2", sourcePriority: 0 },
];
const contents = [
  { chunkId: "B.md#0", text: "Route middleware İstanbul useFetch", sourceIds: ["á-source", "B-source"], licence: "MIT" },
  { chunkId: "á.md#0", text: "Página con diseño", sourceIds: ["z-source"], licence: "CC-BY-4.0" },
];
process.stdout.write(JSON.stringify(packHits(hits, { maxTokens: 64, contents })));
`;

test("the same packed output is produced under different LANG, LC_ALL and TZ", () => {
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
  const parsed = JSON.parse(baseline);
  assert.equal(parsed.packVersion, "pack-v1");
  assert.deepEqual(parsed.packed[0].sourceIds, ["B-source", "á-source"]);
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
    kind: "skill",
    skill: "nuxt-super-skills",
    source: null,
    sourcePriority: 200,
  },
  {
    documentId: "skills/nuxt-routing/SKILL.md",
    file: "skills/nuxt-routing/SKILL.md",
    kind: "skill",
    skill: "nuxt-routing",
    source: null,
    sourcePriority: 200,
  },
  {
    documentId: "references/nuxt-routing/pages.md",
    file: "references/nuxt-routing/pages.md",
    kind: "reference",
    skill: "nuxt-routing",
    source: "nuxt-docs",
    sourcePriority: 100,
  },
  {
    documentId: "sources/nuxt-docs/docs/routing.md",
    file: "sources/content/nuxt-docs/docs/routing.md",
    registrySource: "nuxt-docs",
    skill: null,
    source: "nuxt-docs",
    sourcePriority: 50,
  },
  {
    documentId: "sources/nuxt-docs/docs/getting-started.md",
    file: "sources/content/nuxt-docs/docs/getting-started.md",
    registrySource: "nuxt-docs",
    skill: null,
    source: "nuxt-docs",
    sourcePriority: 50,
  },
  {
    documentId: "sources/nuxt-source/packages/nuxt/src/app/nuxt.ts.txt",
    file: "sources/content/nuxt-source/packages/nuxt/src/app/nuxt.ts.txt",
    registrySource: "nuxt-source",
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

const GOLDEN_BUDGETS = [128, 64, 32, 1];

function compareCodeUnits(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Load the fixture corpus with the real parsers. Source IDs and licences are
 * not hand-written: skills and references come from their frontmatter and
 * locked source excerpts from the source registry.
 */
function goldenDocuments() {
  const registry = parseRegistry(readFileSync(`${CORPUS_ROOT}/sources/registry.toml`, "utf8"));
  return GOLDEN_DOCUMENTS.map((entry) => {
    if (entry.synthetic !== undefined) {
      return {
        documentId: entry.documentId,
        origin: "synthetic:authored in packages/core/test/pack.test.mjs",
        synthetic: true,
        text: entry.synthetic,
        skill: entry.skill,
        source: entry.source,
        sourcePriority: entry.sourcePriority,
        sourceIds: [],
        licence: "MIT",
      };
    }
    const text = readFileSync(`${CORPUS_ROOT}/${entry.file}`, "utf8");
    let sourceIds;
    let licence;
    if (entry.kind === "skill") {
      const parsed = parseSkill(text, entry.documentId);
      sourceIds = parsed.sources;
      licence = parsed.license;
    } else if (entry.kind === "reference") {
      const parsed = parseReference(text, entry.documentId);
      sourceIds = parsed.sources;
      licence = parsed.license;
    } else {
      const source = getSource(registry, entry.registrySource);
      assert.ok(source !== null, `registry must declare ${entry.registrySource}`);
      sourceIds = [entry.registrySource];
      licence = source.license;
    }
    return {
      documentId: entry.documentId,
      origin: `packages/core/test/fixtures/corpus/${entry.file}`,
      synthetic: false,
      text,
      skill: entry.skill,
      source: entry.source,
      sourcePriority: entry.sourcePriority,
      sourceIds: [...sourceIds].sort(compareCodeUnits),
      licence,
    };
  });
}

/**
 * Regenerate the golden fixture from real code. Paragraphs become chunks;
 * every chunk inherits its document's parsed source IDs and licence. Nothing
 * is hand-written except the corpus list, the query list and the budget list.
 */
function buildGolden() {
  const documents = goldenDocuments();
  const chunks = [];
  const owners = new Map();
  for (const document of documents) {
    const paragraphs = document.text
      .split(/\n\s*\n/u)
      .map((paragraph) => paragraph.trim())
      .filter((paragraph) => paragraph.length > 0);
    paragraphs.forEach((paragraph, ordinal) => {
      const record = { documentId: document.documentId, chunkId: `${document.documentId}#${ordinal}`, ordinal, text: paragraph };
      chunks.push(record);
      owners.set(record.chunkId, document);
    });
  }
  const index = buildInvertedIndex({ chunks });
  const metadata = documents.map((document) => ({
    documentId: document.documentId,
    skill: document.skill,
    source: document.source,
    sourcePriority: document.sourcePriority,
  }));
  const contents = chunks.map((record) => ({
    chunkId: record.chunkId,
    text: record.text,
    sourceIds: owners.get(record.chunkId).sourceIds,
    licence: owners.get(record.chunkId).licence,
  }));

  const cases = [];
  for (const query of GOLDEN_QUERIES) {
    const ranking = rankIndex(index, query, { documents: metadata, limit: 50 });
    for (const maxTokens of GOLDEN_BUDGETS) {
      cases.push({
        kind: "sweep",
        query,
        maxTokens,
        result: packHits(ranking.hits, { maxTokens, contents }),
      });
    }
  }
  // Exact-boundary case: the first packed chunk's cost becomes the budget.
  const boundaryRanking = rankIndex(index, GOLDEN_QUERIES[0], { documents: metadata, limit: 50 });
  const firstPacked = packHits(boundaryRanking.hits, { maxTokens: PACK_LIMITS.maxTokens, contents }).packed[0];
  assert.ok(firstPacked !== undefined, "the first golden query must have a first packed chunk");
  cases.push({
    kind: "boundary",
    query: GOLDEN_QUERIES[0],
    maxTokens: firstPacked.totalTokens,
    result: packHits(boundaryRanking.hits, { maxTokens: firstPacked.totalTokens, contents }),
  });

  return {
    provenance: {
      issue: "ISS-M1-008",
      packVersion: PACK_VERSION,
      packPolicy: PACK_POLICY,
      rankingVersion: rankingVersionOf(index, metadata),
      tokenizerVersion: index.tokenizerVersion,
      indexSchema: index.schema,
      indexSchemaVersion: index.schemaVersion,
      indexId: index.id,
      generatedBy: "packages/core/test/pack.test.mjs",
      queries: GOLDEN_QUERIES,
      budgets: GOLDEN_BUDGETS,
      boundary: `first packed chunk cost of ${JSON.stringify(GOLDEN_QUERIES[0])}`,
      corpus: documents.map((document) => ({
        documentId: document.documentId,
        origin: document.origin,
        synthetic: document.synthetic,
        sha256: sha256(document.text),
        skill: document.skill,
        source: document.source,
        sourcePriority: document.sourcePriority,
        sourceIds: document.sourceIds,
        licence: document.licence,
      })),
    },
    cases,
  };
}

function rankingVersionOf(index, metadata) {
  return rankIndex(index, GOLDEN_QUERIES[0], { documents: metadata, limit: 1 }).rankingVersion;
}

test("the golden pack output matches byte for byte and covers the budget sweep", () => {
  const generated = `${JSON.stringify(buildGolden(), null, 2)}\n`;
  const stored = readFileSync(GOLDEN_PATH, "utf8");
  applyGoldenPolicy({ goldenPath: GOLDEN_PATH, generated, stored, label: "pack-routing" });
  const current = readFileSync(GOLDEN_PATH, "utf8");
  assert.ok(current === generated, formatByteDiff(generated, current, { label: "pack routing golden" }));

  const fixture = JSON.parse(current);
  assert.equal(fixture.provenance.issue, "ISS-M1-008");
  assert.equal(fixture.provenance.packVersion, "pack-v1");
  assert.deepEqual(fixture.provenance.packPolicy, PACK_POLICY);
  assert.deepEqual(fixture.provenance.budgets, GOLDEN_BUDGETS);
  assert.deepEqual(fixture.provenance.queries, GOLDEN_QUERIES);
  assert.equal(fixture.cases.length, GOLDEN_QUERIES.length * GOLDEN_BUDGETS.length + 1);
  assert.equal(fixture.cases.filter((entry) => entry.kind === "boundary").length, 1);
  for (const entry of fixture.cases) {
    assert.ok(entry.result.usedTokens <= entry.maxTokens, `${entry.query} at ${entry.maxTokens}`);
    assert.equal(entry.result.remainingTokens, entry.maxTokens - entry.result.usedTokens);
    const sum = entry.result.packed.reduce((total, record) => total + record.totalTokens, 0);
    assert.equal(entry.result.usedTokens, sum);
    for (const record of entry.result.packed) {
      assert.ok(record.chunkId.length > 0);
      assert.ok(record.licence.length > 0);
      assert.ok(Array.isArray(record.sourceIds));
      assert.equal(record.contentTokens + record.overheadTokens, record.totalTokens);
    }
    if (entry.maxTokens === 1) {
      assert.equal(entry.result.packedCount, 0);
      assert.ok(["NO_HITS", "BUDGET_INSUFFICIENT"].includes(entry.result.reason));
    }
  }
  const boundary = fixture.cases.find((entry) => entry.kind === "boundary");
  assert.equal(boundary.result.packedCount, 1);
  assert.equal(boundary.result.usedTokens, boundary.maxTokens);
  assert.ok(fixture.cases.some((entry) => entry.result.packedCount > 0));
  assert.ok(
    fixture.cases.some(
      (entry) => entry.result.packedCount === 0 && entry.result.reason === "BUDGET_INSUFFICIENT",
    ),
  );
});