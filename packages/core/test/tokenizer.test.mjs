/**
 * Behavioral tests for the deterministic tokenizer and inverted index.
 *
 * Every assertion runs against the built JavaScript in `dist/`, the same
 * artifact consumers import. No test depends on the host locale: the
 * cross-process cases deliberately set `LANG`, `LC_ALL` and `TZ` and require
 * identical bytes.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ENGLISH_STOPWORDS,
  INDEX_LIMITS,
  INDEX_SCHEMA,
  INDEX_SCHEMA_VERSION,
  IndexError,
  TOKENIZER_LIMITS,
  TOKENIZER_VERSION,
  TokenizerError,
  buildInvertedIndex,
  canonicalJson,
  indexId,
  indexPayload,
  isIndexError,
  isStopword,
  isTokenizerError,
  lookupTerm,
  lookupText,
  parseIndex,
  reconstructIndex,
  serializeIndex,
  tokenize,
  verifyIndex,
} from "../dist/index.js";

const CORE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const CORE_ENTRY_URL = pathToFileURL(fileURLToPath(new URL("../dist/index.js", import.meta.url))).href;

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

function expectError(fn, ErrorClass, code) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof ErrorClass, `expected ${ErrorClass.name}, got ${String(error)}`);
    assert.equal(error.code, code);
    return error;
  }
  return assert.fail(`expected ${code} to be thrown`);
}

function terms(text, options) {
  return tokenize(text, options).map((token) => token.term);
}

function tokenJson(text) {
  return tokenize(text).map((token) => [token.term, token.kind, token.start, token.end]);
}

/* ------------------------------------------------------------------ */
/* Tokenizer                                                           */
/* ------------------------------------------------------------------ */

test("tokenizer metadata and limits are frozen and versioned", () => {
  assert.equal(TOKENIZER_VERSION, "1");
  assert.ok(Object.isFrozen(TOKENIZER_LIMITS));
  assert.equal(TOKENIZER_LIMITS.maxTokenLength, 128);
  assert.equal(TOKENIZER_LIMITS.maxInputLength, 1_048_576);
  assert.ok(Object.isFrozen(ENGLISH_STOPWORDS));
});

test("tokens are frozen records with offsets into the original text", () => {
  const text = "The useFetch composable";
  const tokens = tokenize(text);
  assert.ok(Object.isFrozen(tokens));
  assert.deepEqual(
    tokens.map((token) => [token.term, token.kind]),
    [
      ["the", "word"],
      ["use", "part"],
      ["fetch", "part"],
      ["usefetch", "compound"],
      ["composable", "word"],
    ],
  );
  for (const token of tokens) {
    assert.ok(Object.isFrozen(token));
    assert.equal(token.original, text.slice(token.start, token.end));
    assert.ok(token.start >= 0 && token.end > token.start && token.end <= text.length);
  }
  assert.equal(tokens[1]?.original, "useFetch");
  assert.equal(tokens[3]?.original, "useFetch");
});

test("useFetch, use-fetch and use_fetch share identifier terms and keep the original", () => {
  const inputs = ["useFetch", "use-fetch", "use_fetch", "USE_FETCH", "UseFetch"];
  for (const input of inputs) {
    const tokens = tokenize(input);
    assert.deepEqual(
      tokens.map((token) => token.term),
      ["use", "fetch", "usefetch"],
      input,
    );
    for (const token of tokens) {
      assert.equal(token.original, input, `${input} loses its original token`);
    }
  }
  // The shared terms do not erase the distinction between surface forms.
  assert.notEqual(tokenize("useFetch")[0]?.original, tokenize("use-fetch")[0]?.original);
});

test("acronym, case and digit boundaries are deterministic", () => {
  assert.deepEqual(terms("XMLHttpRequest"), ["xml", "http", "request", "xmlhttprequest"]);
  assert.deepEqual(terms("HTTPServer"), ["http", "server", "httpserver"]);
  assert.deepEqual(terms("getURLValue"), ["get", "url", "value", "geturlvalue"]);
  assert.deepEqual(terms("iPhone"), ["i", "phone", "iphone"]);
  assert.deepEqual(terms("Node22"), ["node", "22", "node22"]);
  assert.deepEqual(terms("sha256sum"), ["sha", "256", "sum", "sha256sum"]);
  assert.deepEqual(terms("2fast2furious"), ["2", "fast", "2", "furious", "2fast2furious"]);
  assert.deepEqual(terms("SCREAMING_SNAKE"), ["screaming", "snake", "screamingsnake"]);
  assert.deepEqual(terms("snake_case"), ["snake", "case", "snakecase"]);
  assert.deepEqual(terms("kebab-case"), ["kebab", "case", "kebabcase"]);
});

test("only a single joiner joins segments", () => {
  assert.deepEqual(terms("use__fetch"), ["use", "fetch"]);
  assert.deepEqual(terms("use--fetch"), ["use", "fetch"]);
  assert.deepEqual(terms("use.-fetch"), ["use", "fetch"]);
  assert.deepEqual(terms("use_fetch"), ["use", "fetch", "usefetch"]);
});

test("Unicode normalization is NFKC and preserves accents and scripts", () => {
  // Full-width and compatibility forms fold to the same terms as ASCII.
  assert.deepEqual(terms("ＡＢＣｕｓｅ"), terms("ABCuse"));
  assert.deepEqual(terms("ｕｓｅＦｅｔｃｈ"), terms("useFetch"));
  assert.deepEqual(terms("ﬁle"), ["file"]);
  assert.deepEqual(terms("①"), ["1"]);
  assert.deepEqual(terms("²"), ["2"]);
  // NFKC is not accent folding and not case folding beyond lowercase.
  assert.deepEqual(terms("café"), ["café"]);
  assert.notDeepEqual(terms("café"), terms("cafe"));
  assert.deepEqual(terms("中文"), ["中文"]);
  // Combining marks attach to their base and compose when possible.
  assert.deepEqual(terms("cafe\u0301"), ["café"]);
  assert.deepEqual(terms("q\u0307x"), ["q̇x"]);
});

test("case mapping is the locale-independent Unicode default", () => {
  assert.deepEqual(terms("I"), ["i"]);
  assert.deepEqual(terms("İ"), ["i̇"]);
  assert.deepEqual(terms("ı"), ["ı"]);
  assert.notDeepEqual(terms("İ"), terms("I"));
  assert.deepEqual(terms("İstanbul"), ["i̇stanbul"]);
});

test("tokenizer output is identical across processes, locales and time zones", () => {
  const inputs = ["Iİıi", "useFetch", "USE_FETCH", "İstanbul", "café", "ＡＢＣｕｓｅ", "XMLHttpRequest", "中文"];
  const script = `
const { tokenize } = await import(process.env.CORE_ENTRY_URL);
const inputs = JSON.parse(process.env.TOKENIZER_INPUTS);
process.stdout.write(JSON.stringify(inputs.map((text) =>
  tokenize(text).map((token) => [token.term, token.kind, token.start, token.end]))));
`;
  const expected = JSON.stringify(inputs.map((text) => tokenJson(text)));
  const environments = [
    {},
    { LANG: "C", LC_ALL: "C", TZ: "UTC" },
    { LANG: "tr_TR.UTF-8", LC_ALL: "tr_TR.UTF-8", TZ: "Europe/Istanbul" },
    { LANG: "es_ES.UTF-8", LC_ALL: "es_ES.UTF-8", TZ: "America/Los_Angeles" },
    { LANG: "ja_JP.UTF-8", LC_ALL: "ja_JP.UTF-8", TZ: "Asia/Tokyo" },
  ];
  const outputs = environments.map((environment) =>
    runInChild(script, { TOKENIZER_INPUTS: JSON.stringify(inputs), ...environment }),
  );
  assert.equal(new Set(outputs).size, 1, "locale or time zone changed the tokens");
  assert.equal(outputs[0], expected);
});

test("paths, URLs and dotted names segment without a giant joined term", () => {
  const path = terms("packages/core/src/fs-safe.ts");
  for (const expected of ["packages", "core", "src", "fs", "safe", "fssafe", "ts"]) {
    assert.ok(path.includes(expected), `missing ${expected}: ${path.join(",")}`);
  }
  assert.ok(!path.some((term) => term.includes("packagescoresrc")), path.join(","));

  const url = terms("https://nuxt.com/docs/4.x/api/use-fetch");
  for (const expected of ["https", "nuxt", "com", "docs", "4", "x", "api", "use", "fetch", "usefetch"]) {
    assert.ok(url.includes(expected), `missing ${expected}: ${url.join(",")}`);
  }

  assert.deepEqual(terms("router.options.ts"), ["router", "options", "ts"]);
  assert.deepEqual(terms("@nuxt/kit"), ["nuxt", "kit"]);
});

test("stopwords are frozen, sorted, ASCII and applied only to prose query terms", () => {
  assert.deepEqual(ENGLISH_STOPWORDS, [...ENGLISH_STOPWORDS].sort());
  assert.equal(new Set(ENGLISH_STOPWORDS).size, ENGLISH_STOPWORDS.length);
  for (const word of ENGLISH_STOPWORDS) assert.match(word, /^[a-z]+$/);
  assert.ok(isStopword("the"));
  assert.ok(!isStopword("fetch"));

  const text = "The fetch of the router";
  assert.deepEqual(terms(text), ["the", "fetch", "of", "the", "router"]);
  assert.deepEqual(terms(text, { mode: "query" }), ["fetch", "router"]);
  // Identifier parts are never stopword-filtered.
  assert.deepEqual(terms("the-fetch", { mode: "query" }), ["the", "fetch", "thefetch"]);
  assert.deepEqual(terms("theFetch", { mode: "query" }), ["the", "fetch", "thefetch"]);
});

test("empty, separator-only and hostile inputs produce deterministic tokens", () => {
  for (const input of ["", "   ", "!!!", "---", "___", "\0", "\u0000\0"]) {
    assert.deepEqual(tokenize(input), [], JSON.stringify(input));
  }
  assert.deepEqual(terms("\uD800abc\uDC00"), ["abc"]);
  assert.deepEqual(terms("\0use\0fetch\0"), ["use", "fetch"]);
  assert.deepEqual(terms("a\u0000b"), ["a", "b"]);
});

test("terms are truncated at the documented token length", () => {
  const tokens = tokenize("a".repeat(TOKENIZER_LIMITS.maxTokenLength + 72));
  assert.equal(tokens.length, 1);
  assert.equal(tokens[0]?.term.length, TOKENIZER_LIMITS.maxTokenLength);
});

test("input size limits are enforced, never truncated", () => {
  const atLimit = `${" ".repeat(TOKENIZER_LIMITS.maxInputLength - 1)}a`;
  assert.equal(atLimit.length, TOKENIZER_LIMITS.maxInputLength);
  assert.deepEqual(terms(atLimit), ["a"]);
  expectError(
    () => tokenize(`${atLimit} `),
    TokenizerError,
    "TOKENIZER_INPUT_TOO_LARGE",
  );
});

test("large inputs are processed deterministically", () => {
  const prose = "The quick brown fox uses useFetch and XMLHttpRequest 42. ";
  const text = prose.repeat(Math.ceil(100_000 / prose.length)).slice(0, 100_000);
  const first = tokenize(text);
  const second = tokenize(text);
  assert.ok(first.length > 10_000);
  assert.deepEqual(first, second);
});

test("non-string input and invalid options throw typed tokenizer errors", () => {
  for (const value of [42, null, undefined, {}, [], true, Symbol("x")]) {
    const error = expectError(() => tokenize(value), TokenizerError, "TOKENIZER_INPUT_INVALID");
    assert.ok(isTokenizerError(error));
  }
  for (const options of [null, [], "query", { mode: "bogus" }, { unknown: true }]) {
    expectError(() => tokenize("text", options), TokenizerError, "TOKENIZER_INPUT_INVALID");
  }
});

/* ------------------------------------------------------------------ */
/* Index builder                                                       */
/* ------------------------------------------------------------------ */

const SAMPLE_CHUNKS = [
  {
    documentId: "skills/nuxt-data/SKILL.md",
    chunkId: "skills/nuxt-data/SKILL.md#1",
    ordinal: 1,
    text: "Use use-fetch or use_fetch in prose; XMLHttpRequest is legacy.",
  },
  {
    documentId: "references/nuxt-routing/pages.md",
    chunkId: "references/nuxt-routing/pages.md#0",
    ordinal: 0,
    text: "Pages are files under app/pages; see router.options.ts.",
  },
  {
    documentId: "skills/nuxt-data/SKILL.md",
    chunkId: "skills/nuxt-data/SKILL.md#0",
    ordinal: 0,
    text: "The useFetch composable wraps $fetch with reactive options.",
  },
];

function sampleIndex() {
  return buildInvertedIndex({ chunks: SAMPLE_CHUNKS });
}

function clonePayload(index) {
  return JSON.parse(JSON.stringify(indexPayload(index)));
}

function payloadId(payload) {
  return `sha256:${createHash("sha256").update(canonicalJson(payload), "utf8").digest("hex")}`;
}

function envelope(payload, id = payloadId(payload)) {
  return canonicalJson({ index: payload, indexId: id });
}

test("the index schema is versioned and the limits are frozen", () => {
  const index = sampleIndex();
  assert.equal(index.schema, INDEX_SCHEMA);
  assert.equal(index.schemaVersion, INDEX_SCHEMA_VERSION);
  assert.equal(index.tokenizerVersion, TOKENIZER_VERSION);
  assert.ok(Object.isFrozen(INDEX_LIMITS));
  assert.equal(INDEX_LIMITS.maxTermLength, TOKENIZER_LIMITS.maxTokenLength);
  assert.match(index.id, /^sha256:[0-9a-f]{64}$/);
  assert.equal(indexId(index), index.id);
});

test("documents, chunks, terms and postings are sorted by content", () => {
  const index = sampleIndex();
  assert.deepEqual(
    index.documents.map((document) => document.documentId),
    ["references/nuxt-routing/pages.md", "skills/nuxt-data/SKILL.md"],
  );
  const data = index.documents[1];
  assert.equal(data?.chunkCount, 2);
  assert.deepEqual(data?.chunks.map((chunk) => chunk.ordinal), [0, 1]);
  assert.equal(data?.tokenCount, (data?.chunks ?? []).reduce((sum, chunk) => sum + chunk.tokenCount, 0));

  for (let position = 1; position < index.terms.length; position += 1) {
    const previous = index.terms[position - 1];
    const current = index.terms[position];
    assert.ok((previous?.term ?? "") < (current?.term ?? ""), "terms are not strictly sorted");
  }
  for (const entry of index.terms) {
    for (let position = 1; position < entry.postings.length; position += 1) {
      const previous = entry.postings[position - 1];
      const current = entry.postings[position];
      assert.ok(previous !== undefined && current !== undefined);
      const order =
        (previous.documentId < current.documentId ? -1 : previous.documentId > current.documentId ? 1 : 0) ||
        previous.ordinal - current.ordinal ||
        (previous.chunkId < current.chunkId ? -1 : previous.chunkId > current.chunkId ? 1 : 0);
      assert.ok(order < 0, "postings are not strictly sorted");
      for (let index = 1; index < current.positions.length; index += 1) {
        assert.ok((current.positions[index - 1] ?? 0) < (current.positions[index] ?? 0));
      }
    }
  }
});

test("stats and per-document frequencies are derived from the postings", () => {
  const index = sampleIndex();
  const chunkCount = index.documents.reduce((sum, document) => sum + document.chunkCount, 0);
  const postingCount = index.terms.reduce((sum, entry) => sum + entry.postings.length, 0);
  const tokenCount = index.documents.reduce((sum, document) => sum + document.tokenCount, 0);
  assert.deepEqual(index.stats, {
    documentCount: 2,
    chunkCount: 3,
    termCount: index.terms.length,
    postingCount,
    tokenCount,
  });
  assert.equal(index.stats.chunkCount, chunkCount);

  const use = lookupTerm(index, "use");
  assert.ok(use !== null);
  // Two chunks, one document: document frequency counts documents.
  assert.equal(use.documentFrequency, 1);
  assert.equal(use.postings.length, 2);
  // useFetch (1) + Use, use-fetch and use_fetch (3) in the other chunk.
  assert.equal(use.collectionFrequency, 4);
  const second = use.postings.find((posting) => posting.ordinal === 1);
  assert.deepEqual(second?.positions, [0, 1, 5]);

  const fetch = lookupTerm(index, "fetch");
  // Three chunks in two documents? No: both matching chunks belong to one document.
  assert.equal(fetch?.documentFrequency, 1);
  assert.equal(fetch?.postings.length, 2);
  assert.equal(lookupTerm(index, "not-a-term"), null);
});

test("rebuilding the same input yields byte-identical output", () => {
  const first = sampleIndex();
  const second = sampleIndex();
  const firstText = serializeIndex(first);
  assert.equal(serializeIndex(second), firstText);
  assert.equal(second.id, first.id);
  const reparsed = parseIndex(firstText);
  assert.equal(reparsed.id, first.id);
  assert.equal(serializeIndex(reparsed), firstText);
});

test("input order and object key order do not change the index", () => {
  const expected = serializeIndex(sampleIndex());
  const orders = [
    [0, 1, 2],
    [2, 1, 0],
    [1, 2, 0],
    [2, 0, 1],
  ];
  for (const order of orders) {
    const chunks = order.map((position) => {
      const chunk = SAMPLE_CHUNKS[position];
      // Reverse the field insertion order too.
      return {
        text: chunk.text,
        ordinal: chunk.ordinal,
        chunkId: chunk.chunkId,
        documentId: chunk.documentId,
      };
    });
    assert.equal(serializeIndex(buildInvertedIndex({ chunks })), expected, `order ${order.join("")}`);
  }
});

test("the serialized index is canonical JSON with no trailing newline", () => {
  const serialized = serializeIndex(sampleIndex());
  const parsed = JSON.parse(serialized);
  assert.equal(canonicalJson(parsed), serialized);
  assert.ok(!serialized.endsWith("\n"));
  assert.ok(!serialized.includes(" "));
  assert.ok(serialized.startsWith('{"index":'));
  assert.ok(serialized.indexOf('"index":') < serialized.indexOf('"indexId":'));
  assert.deepEqual(Object.keys(parsed).sort(), ["index", "indexId"]);
});

test("an empty chunk list builds a valid empty index", () => {
  const index = buildInvertedIndex({ chunks: [] });
  assert.deepEqual(index.documents, []);
  assert.deepEqual(index.terms, []);
  assert.deepEqual(index.stats, {
    documentCount: 0,
    chunkCount: 0,
    termCount: 0,
    postingCount: 0,
    tokenCount: 0,
  });
  const serialized = serializeIndex(index);
  assert.equal(serializeIndex(parseIndex(serialized)), serialized);
  assert.equal(verifyIndex(index).id, index.id);
});

test("several chunks of one document are grouped, ordered and deduplicated strictly", () => {
  const index = buildInvertedIndex({
    chunks: [
      { documentId: "doc", chunkId: "doc#2", ordinal: 2, text: "gamma" },
      { documentId: "doc", chunkId: "doc#0", ordinal: 0, text: "alpha alpha" },
      { documentId: "doc", chunkId: "doc#1", ordinal: 1, text: "" },
    ],
  });
  assert.equal(index.documents.length, 1);
  assert.deepEqual(index.documents[0]?.chunks.map((chunk) => chunk.chunkId), ["doc#0", "doc#1", "doc#2"]);
  assert.equal(index.documents[0]?.chunks[1]?.tokenCount, 0);
  assert.equal(lookupTerm(index, "alpha")?.collectionFrequency, 2);

  expectError(
    () =>
      buildInvertedIndex({
        chunks: [
          { documentId: "doc", chunkId: "same", ordinal: 0, text: "a" },
          { documentId: "other", chunkId: "same", ordinal: 0, text: "b" },
        ],
      }),
    IndexError,
    "INDEX_DUPLICATE_CHUNK",
  );
  expectError(
    () =>
      buildInvertedIndex({
        chunks: [
          { documentId: "doc", chunkId: "one", ordinal: 0, text: "a" },
          { documentId: "doc", chunkId: "two", ordinal: 0, text: "b" },
        ],
      }),
    IndexError,
    "INDEX_DUPLICATE_CHUNK",
  );
});

test("malformed chunk input is rejected with stable codes", () => {
  const valid = { documentId: "doc", chunkId: "doc#0", ordinal: 0, text: "text" };
  const invalidChunks = [
    42,
    null,
    [],
    { ...valid, documentId: undefined },
    { ...valid, extra: 1 },
    { ...valid, documentId: 1 },
    { ...valid, chunkId: "" },
    { ...valid, ordinal: -1 },
    { ...valid, ordinal: 1.5 },
    { ...valid, ordinal: Number.NaN },
    { ...valid, ordinal: Number.MAX_SAFE_INTEGER + 1 },
    { ...valid, text: 5 },
    { ...valid, documentId: " doc" },
    { ...valid, chunkId: "doc\n0" },
  ];
  for (const chunk of invalidChunks) {
    const error = expectError(() => buildInvertedIndex({ chunks: [chunk] }), IndexError, "INDEX_CHUNK_INVALID");
    assert.ok(isIndexError(error));
  }

  class Chunk {
    constructor() {
      this.documentId = "doc";
      this.chunkId = "doc#0";
      this.ordinal = 0;
      this.text = "text";
    }
  }
  expectError(() => buildInvertedIndex({ chunks: [new Chunk()] }), IndexError, "INDEX_CHUNK_INVALID");

  // A JSON-parsed __proto__ own key is an unknown field, and nothing is polluted.
  const hostile = JSON.parse(
    '{"documentId":"doc","chunkId":"doc#0","ordinal":0,"text":"x","__proto__":{"polluted":true}}',
  );
  expectError(() => buildInvertedIndex({ chunks: [hostile] }), IndexError, "INDEX_CHUNK_INVALID");
  assert.equal({}.polluted, undefined);
});

test("invalid build options are rejected", () => {
  for (const options of [null, [], "chunks", {}, { chunks: "x" }, { chunks: [], extra: 1 }]) {
    expectError(() => buildInvertedIndex(options), IndexError, "INDEX_INPUT_INVALID");
  }
});

test("documented limits are enforced while building", () => {
  expectError(
    () =>
      buildInvertedIndex({
        chunks: [{ documentId: "doc", chunkId: "doc#0", ordinal: 0, text: "a".repeat(INDEX_LIMITS.maxChunkChars + 1) }],
      }),
    IndexError,
    "INDEX_LIMIT_EXCEEDED",
  );

  const tooManyChunks = Array.from({ length: INDEX_LIMITS.maxChunks + 1 }, (_, position) => ({
    documentId: `doc-${position}`,
    chunkId: `chunk-${position}`,
    ordinal: 0,
    text: "x",
  }));
  expectError(() => buildInvertedIndex({ chunks: tooManyChunks }), IndexError, "INDEX_LIMIT_EXCEEDED");

  const tooManyDocuments = Array.from({ length: INDEX_LIMITS.maxDocuments + 1 }, (_, position) => ({
    documentId: `doc-${position}`,
    chunkId: `chunk-${position}`,
    ordinal: 0,
    text: "x",
  }));
  expectError(() => buildInvertedIndex({ chunks: tooManyDocuments }), IndexError, "INDEX_LIMIT_EXCEEDED");
});

test("term and posting limits are enforced", () => {
  // One distinct term per word, split in two chunks that respect the chunk size.
  const uniqueWords = Array.from({ length: INDEX_LIMITS.maxTerms + 1 }, (_, position) => {
    let remaining = position;
    let word = "q";
    do {
      word += String.fromCharCode(97 + (remaining % 26));
      remaining = Math.floor(remaining / 26);
    } while (remaining > 0);
    return word;
  });
  const half = Math.ceil(uniqueWords.length / 2);
  const termChunks = [uniqueWords.slice(0, half), uniqueWords.slice(half)].map((words, position) => ({
    documentId: "terms",
    chunkId: `terms#${position}`,
    ordinal: position,
    text: words.join(" "),
  }));
  expectError(() => buildInvertedIndex({ chunks: termChunks }), IndexError, "INDEX_LIMIT_EXCEEDED");

  // Repeated chunks push the posting count over the limit while terms stay few.
  const repeatedWords = Array.from({ length: 1500 }, (_, position) => `w${String.fromCharCode(97 + (position % 26))}${position}`);
  const repeatedText = repeatedWords.join(" ");
  const repeatedChunks = Array.from({ length: 90 }, (_, position) => ({
    documentId: "repeated",
    chunkId: `repeated#${position}`,
    ordinal: position,
    text: repeatedText,
  }));
  expectError(() => buildInvertedIndex({ chunks: repeatedChunks }), IndexError, "INDEX_LIMIT_EXCEEDED");
});

test("parseIndex round-trips and rejects non-canonical text", () => {
  const index = sampleIndex();
  const serialized = serializeIndex(index);
  assert.equal(serializeIndex(parseIndex(serialized)), serialized);
  expectError(() => parseIndex(`${serialized}\n`), IndexError, "INDEX_NOT_CANONICAL");
  expectError(() => parseIndex(JSON.stringify(JSON.parse(serialized), null, 2)), IndexError, "INDEX_NOT_CANONICAL");
  expectError(() => parseIndex(42), IndexError, "INDEX_INPUT_INVALID");
  expectError(() => parseIndex("{"), IndexError, "INDEX_MALFORMED_JSON");
});

test("parseIndex rejects malformed envelopes", () => {
  const index = sampleIndex();
  const serialized = serializeIndex(index);
  const parsed = JSON.parse(serialized);

  expectError(
    () => parseIndex(canonicalJson({ ...parsed, extra: 1 })),
    IndexError,
    "INDEX_UNKNOWN_FIELD",
  );
  expectError(
    () => parseIndex(canonicalJson({ index: parsed.index })),
    IndexError,
    "INDEX_MISSING_FIELD",
  );
  expectError(
    () => parseIndex(canonicalJson({ index: parsed.index, indexId: "sha256:abc" })),
    IndexError,
    "INDEX_INVALID_FIELD",
  );
  expectError(
    () =>
      parseIndex(
        canonicalJson({ index: parsed.index, indexId: `sha256:${"0".repeat(64)}` }),
      ),
    IndexError,
    "INDEX_ID_MISMATCH",
  );
  expectError(
    () => parseIndex(canonicalJson({ index: [], indexId: parsed.indexId })),
    IndexError,
    "INDEX_INVALID_FIELD",
  );
  expectError(
    () => parseIndex(canonicalJson({ index: {}, indexId: parsed.indexId })),
    IndexError,
    "INDEX_MISSING_FIELD",
  );
  expectError(() => parseIndex("[]"), IndexError, "INDEX_INVALID_FIELD");
  expectError(
    () => parseIndex("[[[[[[[[[[[[[[[[[[[[1]]]]]]]]]]]]]]]]]]]]"),
    IndexError,
    "INDEX_LIMIT_EXCEEDED",
  );
});

test("parseIndex revalidates every payload invariant with a matching ID", () => {
  const base = sampleIndex();
  const payload = clonePayload(base);
  const multiPosting = payload.terms.find((entry) => entry.postings.length >= 2);
  assert.ok(multiPosting !== undefined);

  const cases = [
    [
      "term frequency without positions",
      (value) => {
        const entry = value.terms.find((candidate) => candidate.postings.length >= 1);
        entry.postings[0].termFrequency += 1;
      },
      "INDEX_INCONSISTENT",
    ],
    [
      "unsorted terms",
      (value) => value.terms.reverse(),
      "INDEX_UNSORTED",
    ],
    [
      "duplicate term",
      (value) => {
        value.terms[1] = JSON.parse(JSON.stringify(value.terms[0]));
      },
      "INDEX_DUPLICATE",
    ],
    [
      "unsorted postings",
      (value) => {
        const entry = value.terms.find((candidate) => candidate.postings.length >= 2);
        entry.postings.reverse();
      },
      "INDEX_UNSORTED",
    ],
    [
      "stats mismatch",
      (value) => {
        value.stats.termCount += 1;
      },
      "INDEX_INCONSISTENT",
    ],
    [
      "chunk count mismatch",
      (value) => {
        value.documents[0].chunkCount += 1;
      },
      "INDEX_INCONSISTENT",
    ],
    [
      "unknown posting chunk",
      (value) => {
        value.terms[0].postings[0].chunkId = "unknown#0";
      },
      "INDEX_INCONSISTENT",
    ],
    [
      "over-long term",
      (value) => {
        value.terms[0].term = "a".repeat(INDEX_LIMITS.maxTermLength + 1);
      },
      "INDEX_INVALID_FIELD",
    ],
    [
      "missing stats field",
      (value) => {
        delete value.stats.postingCount;
      },
      "INDEX_MISSING_FIELD",
    ],
    [
      "unknown stats field",
      (value) => {
        value.stats.extra = 1;
      },
      "INDEX_UNKNOWN_FIELD",
    ],
    [
      "unsupported schema version",
      (value) => {
        value.schemaVersion = 2;
      },
      "INDEX_INVALID_FIELD",
    ],
    [
      "duplicate document",
      (value) => {
        value.documents[1] = JSON.parse(JSON.stringify(value.documents[0]));
      },
      "INDEX_DUPLICATE",
    ],
    [
      "positions no longer partition the chunk",
      (value) => {
        const chunkId = value.documents[0].chunks[0].chunkId;
        const entries = value.terms
          .filter((entry) => entry.postings.some((posting) => posting.chunkId === chunkId))
          .slice(0, 2);
        const first = entries[0].postings.find((posting) => posting.chunkId === chunkId);
        const second = entries[1].postings.find((posting) => posting.chunkId === chunkId);
        first.positions[0] = second.positions[0];
        first.positions.sort((left, right) => left - right);
      },
      "INDEX_INCONSISTENT",
    ],
    [
      "empty tokenizer version",
      (value) => {
        value.tokenizerVersion = "";
      },
      "INDEX_INVALID_FIELD",
    ],
  ];

  for (const [label, mutate, code] of cases) {
    const value = JSON.parse(JSON.stringify(payload));
    mutate(value);
    expectError(() => parseIndex(envelope(value)), IndexError, code);
    // The crafted document really is canonical and self-hashed: only the
    // invariant under test can reject it.
    assert.equal(canonicalJson(JSON.parse(envelope(value))), envelope(value), label);
  }
});

test("serializeIndex refuses a stale or forged ID", () => {
  const index = sampleIndex();
  const forged = { ...index, id: `sha256:${"f".repeat(64)}` };
  expectError(() => serializeIndex(forged), IndexError, "INDEX_ID_MISMATCH");
  const malformed = { ...index, id: "not-an-id" };
  expectError(() => serializeIndex(malformed), IndexError, "INDEX_ID_MISMATCH");
});

test("verifyIndex recomputes the ID and every invariant", () => {
  const index = sampleIndex();
  const verification = verifyIndex(index);
  assert.equal(verification.id, index.id);
  assert.equal(verification.documentCount, index.stats.documentCount);
  assert.equal(verification.postingCount, index.stats.postingCount);
  const forged = { ...index, id: `sha256:${"0".repeat(64)}` };
  expectError(() => verifyIndex(forged), IndexError, "INDEX_ID_MISMATCH");
});

test("reconstructIndex recomputes the postings from the source chunks", () => {
  const index = sampleIndex();
  const rebuilt = reconstructIndex(index, SAMPLE_CHUNKS);
  assert.equal(rebuilt.id, index.id);
  assert.equal(serializeIndex(rebuilt), serializeIndex(index));
  // File order is irrelevant to the reconstruction.
  reconstructIndex(index, [SAMPLE_CHUNKS[2], SAMPLE_CHUNKS[0], SAMPLE_CHUNKS[1]]);

  const altered = SAMPLE_CHUNKS.map((chunk, position) =>
    position === 0 ? { ...chunk, text: `${chunk.text} extra` } : chunk,
  );
  expectError(() => reconstructIndex(index, altered), IndexError, "INDEX_REBUILD_MISMATCH");
  expectError(() => reconstructIndex(index, SAMPLE_CHUNKS.slice(1)), IndexError, "INDEX_REBUILD_MISMATCH");
  expectError(
    () =>
      reconstructIndex(index, [
        ...SAMPLE_CHUNKS,
        { documentId: "extra", chunkId: "extra#0", ordinal: 0, text: "extra" },
      ]),
    IndexError,
    "INDEX_REBUILD_MISMATCH",
  );
});

test("lookupText tokenizes and deduplicates terms in first-emission order", () => {
  const index = sampleIndex();
  const lookups = lookupText(index, "The useFetch use_fetch");
  assert.deepEqual(
    lookups.map((lookup) => lookup.term),
    ["use", "fetch", "usefetch"],
  );
  for (const lookup of lookups) {
    assert.equal(lookup.found, true);
    assert.ok(lookup.postings.length > 0);
  }
  const withStopwords = lookupText(index, "The useFetch", { mode: "index" });
  assert.equal(withStopwords[0]?.term, "the");
  const missing = lookupText(index, "nonexistentterm");
  assert.deepEqual(missing, [{ term: "nonexistentterm", found: false, postings: [] }]);
  assert.ok(Object.isFrozen(missing[0]));
});

test("index structures are frozen", () => {
  const index = sampleIndex();
  assert.ok(Object.isFrozen(index));
  assert.ok(Object.isFrozen(index.documents));
  assert.ok(Object.isFrozen(index.documents[0]));
  assert.ok(Object.isFrozen(index.documents[0]?.chunks));
  assert.ok(Object.isFrozen(index.terms));
  assert.ok(Object.isFrozen(index.terms[0]));
  assert.ok(Object.isFrozen(index.terms[0]?.postings));
  assert.ok(Object.isFrozen(index.terms[0]?.postings[0]?.positions));
  assert.ok(Object.isFrozen(index.stats));
});

test("index serialization is identical across processes, locales and file order", () => {
  const chunks = [
    ...SAMPLE_CHUNKS,
    { documentId: "references/nuxt-data/use-fetch.md", chunkId: "references/nuxt-data/use-fetch.md#0", ordinal: 0, text: "İstanbul café 中文 XMLHttpRequest Node22." },
  ];
  const expected = serializeIndex(buildInvertedIndex({ chunks }));
  const script = `
const { buildInvertedIndex, serializeIndex } = await import(process.env.CORE_ENTRY_URL);
const chunks = JSON.parse(process.env.INDEX_CHUNKS);
const rotation = Number(process.env.INDEX_ROTATION ?? "0");
const rotated = chunks.slice(rotation).concat(chunks.slice(0, rotation));
process.stdout.write(serializeIndex(buildInvertedIndex({ chunks: rotated })));
`;
  const environments = [
    { INDEX_ROTATION: "0" },
    { INDEX_ROTATION: "1", LANG: "C", LC_ALL: "C", TZ: "UTC" },
    { INDEX_ROTATION: "2", LANG: "tr_TR.UTF-8", LC_ALL: "tr_TR.UTF-8", TZ: "Europe/Istanbul" },
    { INDEX_ROTATION: "3", LANG: "es_ES.UTF-8", LC_ALL: "es_ES.UTF-8", TZ: "America/Los_Angeles" },
  ];
  const outputs = environments.map((environment) =>
    runInChild(script, { INDEX_CHUNKS: JSON.stringify(chunks), ...environment }),
  );
  assert.equal(new Set(outputs).size, 1, "locale, time zone or file order changed the index bytes");
  assert.equal(outputs[0], expected);
});
test("astral characters keep exact UTF-16 offsets", () => {
  const text = "𐐀bc 𝒜de";
  const tokens = tokenize(text);
  assert.ok(tokens.length > 0);
  for (const token of tokens) {
    assert.equal(token.original, text.slice(token.start, token.end));
  }
  assert.deepEqual(terms("𝒜de"), ["ade"]);
  assert.deepEqual(terms("𐐀bc"), ["𐐨bc"]);
});

test("posting order follows the document, ordinal and chunk ID tuple", () => {
  const index = buildInvertedIndex({
    chunks: [
      { documentId: "doc", chunkId: "z-first", ordinal: 0, text: "shared" },
      { documentId: "doc", chunkId: "a-second", ordinal: 1, text: "shared" },
    ],
  });
  assert.deepEqual(index.documents[0]?.chunks.map((chunk) => chunk.chunkId), ["z-first", "a-second"]);
  assert.deepEqual(
    lookupTerm(index, "shared")?.postings.map((posting) => [posting.ordinal, posting.chunkId]),
    [
      [0, "z-first"],
      [1, "a-second"],
    ],
  );
});

test("sparse chunk arrays and unsafe JSON keys are rejected", () => {
  const sparse = new Array(1);
  expectError(() => buildInvertedIndex({ chunks: sparse }), IndexError, "INDEX_CHUNK_INVALID");
  expectError(
    () => parseIndex(`{"__proto__":{},"index":{},"indexId":"sha256:${"0".repeat(64)}"}`),
    IndexError,
    "INDEX_MALFORMED_JSON",
  );
  assert.equal({}.polluted, undefined);
});

test("terms are limited by code points, not UTF-16 code units", () => {
  // Deseret capital long I: a letter with no NFKC folding. 200 code points
  // are 400 UTF-16 code units; the term limit is 128 code points.
  const astral = "𐐀".repeat(200);
  const index = buildInvertedIndex({
    chunks: [{ documentId: "astral", chunkId: "astral#0", ordinal: 0, text: astral }],
  });
  const term = index.terms[0]?.term ?? "";
  assert.equal(Array.from(term).length, TOKENIZER_LIMITS.maxTokenLength);
  assert.equal(term.length, TOKENIZER_LIMITS.maxTokenLength * 2);
  const serialized = serializeIndex(index);
  const parsed = parseIndex(serialized);
  assert.equal(parsed.id, index.id);
  assert.equal(serializeIndex(parsed), serialized);
  assert.equal(verifyIndex(index).termCount, 1);
});

test("the global chunk limit is enforced when parsing", () => {
  const makeChunks = (documentId, count) =>
    Array.from({ length: count }, (_, position) => ({
      chunkId: `${documentId}#${position}`,
      ordinal: position,
      tokenCount: 0,
    }));
  const payload = {
    schema: INDEX_SCHEMA,
    schemaVersion: INDEX_SCHEMA_VERSION,
    tokenizerVersion: TOKENIZER_VERSION,
    documents: [
      { documentId: "d0", chunkCount: 2049, tokenCount: 0, chunks: makeChunks("d0", 2049) },
      { documentId: "d1", chunkCount: 2048, tokenCount: 0, chunks: makeChunks("d1", 2048) },
    ],
    terms: [],
    stats: { documentCount: 2, chunkCount: 4097, termCount: 0, postingCount: 0, tokenCount: 0 },
  };
  // Every per-document count is legal; only the total exceeds the limit.
  for (const document of payload.documents) {
    assert.ok(document.chunks.length <= INDEX_LIMITS.maxChunks);
  }
  expectError(() => parseIndex(envelope(payload)), IndexError, "INDEX_LIMIT_EXCEEDED");
});

test("joined compound terms are re-normalized", () => {
  assert.deepEqual(terms("a-\u0301b"), ["a", "\u0301b", "áb"]);
  assert.deepEqual(terms("áb"), ["áb"]);
  assert.deepEqual(terms("a\u0301b"), ["áb"]);
});

test("malformed index objects fail with the documented IndexError taxonomy", () => {
  const index = sampleIndex();
  const malformed = [
    { ...index, terms: undefined },
    { ...index, stats: undefined },
    { ...index, documents: [{ ...index.documents[0], chunks: undefined }] },
  ];
  for (const value of malformed) {
    const error = expectError(() => indexId(value), IndexError, "INDEX_INPUT_INVALID");
    assert.equal(error.details.jsonCode, "JSON_UNSUPPORTED_VALUE");
    expectError(() => serializeIndex(value), IndexError, "INDEX_INPUT_INVALID");
    expectError(() => verifyIndex(value), IndexError, "INDEX_INPUT_INVALID");
  }
});

test("compatibility symbols are separators, not letters", () => {
  // U+338F SQUARE KG is a symbol (So): segmentation runs before NFKC, so it
  // is a separator and its "kg" decomposition is not recovered. Documented.
  assert.deepEqual(tokenize("㎏"), []);
  assert.deepEqual(terms("5 ㎏"), ["5"]);
  assert.deepEqual(terms("5 kg"), ["5", "kg"]);
});

test("a position swap that preserves the partition is only caught by reconstruction", () => {
  const index = sampleIndex();
  const payload = clonePayload(index);
  const chunkId = payload.documents[0].chunks[0].chunkId;
  const entries = payload.terms
    .filter((entry) => entry.postings.some((posting) => posting.chunkId === chunkId))
    .slice(0, 2);
  const first = entries[0].postings.find((posting) => posting.chunkId === chunkId);
  const second = entries[1].postings.find((posting) => posting.chunkId === chunkId);
  assert.equal(first.positions.length, 1);
  assert.equal(second.positions.length, 1);
  const swapped = first.positions[0];
  first.positions[0] = second.positions[0];
  second.positions[0] = swapped;
  // The multiset of positions is unchanged, so parseIndex accepts the forged index.
  const forged = parseIndex(envelope(payload));
  assert.equal(forged.id, payloadId(payload));
  // Rebuilding from the source chunks recomputes the postings and rejects it.
  expectError(() => reconstructIndex(forged, SAMPLE_CHUNKS), IndexError, "INDEX_REBUILD_MISMATCH");
});