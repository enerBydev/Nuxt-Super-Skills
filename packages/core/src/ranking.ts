/**
 * Versioned BM25 ranking over the deterministic inverted index.
 *
 * ## Scored unit and lengths
 *
 * BM25 scores a **document** once, using its token count and the average
 * document length from the index (`stats.tokenCount / stats.documentCount`).
 * Hits are **chunks**: a chunk is a candidate only when a posting of a query
 * term names it, and it inherits its document's score. Several matching
 * chunks of one document therefore tie on score and are ordered by chunk
 * ordinal, which is exactly why the documented tie-breakers end in ordinal.
 *
 * For one query term `t` and one document `D`:
 *
 * ```text
 * idf(t) = ln(1 + (N - df(t) + 0.5) / (df(t) + 0.5))
 * score  = idf(t) * (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * |D| / avgdl))
 * ```
 *
 * with `N` = indexed documents, `df(t)` = the index's document frequency,
 * `tf` = the sum of the term's posting frequencies in `D`, `|D|` = the
 * document's token count, `avgdl` = average document length, `k1 = 1.2` and
 * `b = 0.75`. The IDF variant with `1 +` is always positive, so a term
 * present in every document still adds a small positive score instead of a
 * negative one.
 *
 * A multi-term query sums the contribution of each distinct term. Terms are
 * deduplicated, so repeating a term does not double its weight. Terms absent
 * from the index contribute nothing. When `avgdl` is zero (an index of empty
 * documents) the length ratio is defined as zero.
 *
 * ## Ordering
 *
 * Scores are rounded to six decimals **before** sorting and output:
 * `Math.round(score * 1e6) / 1e6` (IEEE-754, half rounds up; no epsilon).
 * The comparator is a total order:
 *
 * 1. score descending;
 * 2. source priority descending;
 * 3. document ID ascending by UTF-16 code unit (never `localeCompare`);
 * 4. chunk ordinal ascending.
 *
 * Ordinals are unique inside a document (an index invariant), so keys 3 and
 * 4 already identify a chunk. `rankIndex` verifies that no two results
 * compare equal and fails with `RANKING_NOT_TOTAL_ORDER` instead of relying
 * on sort stability.
 *
 * ## Source priority
 *
 * Priority is **not** guessed from a source ID, URL or file path. The caller
 * assigns it per document in `documents[].sourcePriority` (default 0, higher
 * wins). A snapshot builder can derive it from provenance, for example
 * authored skills above references above raw source excerpts, but ranking
 * only consumes the number. Documents without metadata get skill `null`,
 * source `null` and priority 0.
 *
 * ## Filters
 *
 * `skill:` / `source:` query filters and the `skill` / `source` options are
 * combined with AND. Filtering happens while candidates are collected, before
 * scoring, sorting and limiting, so a filter can only remove results: the
 * relative order of the survivors is identical to their order in the
 * unfiltered ranking. Collection statistics (N, df, avgdl) always come from
 * the complete index, never from the filtered subset.
 *
 * ## Empty results
 *
 * An empty query (no terms, no filters), an unknown term and a filter that
 * matches nothing all produce a deterministic empty hit list. A filter-only
 * query returns every matching chunk with score 0, ordered by the
 * tie-breakers. No error is raised for "no results".
 */

import { INDEX_SCHEMA, INDEX_SCHEMA_VERSION } from "./index-builder.js";
import type { IndexTerm, InvertedIndex } from "./index-builder.js";
import { parseQuery } from "./query.js";
import type { ParsedQuery } from "./query.js";
import { TOKENIZER_LIMITS } from "./tokenizer.js";

/* ------------------------------------------------------------------ */
/* Version, parameters and limits                                      */
/* ------------------------------------------------------------------ */

/** Version of the ranking algorithm: BM25 plus the documented ordering. */
export const RANKING_VERSION = "bm25-v1" as const;

/** BM25 term-frequency saturation. */
export const BM25_K1 = 1.2 as const;

/** BM25 length-normalization strength. */
export const BM25_B = 0.75 as const;

/** Limits applied to ranking options. */
export const RANKING_LIMITS = Object.freeze({
  /** Hits returned when `limit` is not given (CLI default). */
  defaultLimit: 10,
  /** Maximum hits per query (API limit). */
  maxLimit: 50,
  /** Decimal places kept by score rounding. */
  scoreDecimals: 6,
});

/** Every ranking error code understood by this build. */
export const RANKING_ERROR_CODES = Object.freeze([
  "RANKING_INPUT_INVALID",
  "RANKING_INDEX_INVALID",
  "RANKING_DOCUMENT_INVALID",
  "RANKING_DOCUMENT_DUPLICATE",
  "RANKING_NOT_TOTAL_ORDER",
] as const);

/** Union of the stable ranking error codes. */
export type RankingErrorCode = (typeof RANKING_ERROR_CODES)[number];

/** Primitive values allowed in error details. */
export type RankingErrorDetailValue = string | number;

/** Machine-readable error details. */
export type RankingErrorDetails = Readonly<Record<string, RankingErrorDetailValue>>;

/** Optional location and details attached to a ranking error. */
export interface RankingErrorContext {
  readonly path?: string | null;
  readonly field?: string | null;
  readonly details?: RankingErrorDetails;
}

/**
 * Typed error raised for rejected ranking input or a malformed index.
 *
 * Consumers match on `code`, never on the message.
 */
export class RankingError extends Error {
  readonly code: RankingErrorCode;
  readonly path: string | null;
  readonly field: string | null;
  readonly details: RankingErrorDetails;

  constructor(code: RankingErrorCode, message: string, context: RankingErrorContext = {}) {
    const location = context.path === undefined || context.path === null ? "" : ` at ${context.path}`;
    super(`${code}${location}: ${message}`);
    this.name = "RankingError";
    this.code = code;
    this.path = context.path ?? null;
    this.field = context.field ?? null;
    this.details = Object.freeze({ ...(context.details ?? {}) });
  }
}

/** Narrow an unknown value to a `RankingError`. */
export function isRankingError(value: unknown): value is RankingError {
  return value instanceof RankingError;
}

/* ------------------------------------------------------------------ */
/* Public types                                                        */
/* ------------------------------------------------------------------ */

/**
 * Optional per-document provenance used by filters and tie-breakers.
 *
 * Only `documentId` is required. Unknown documents in the index default to
 * `skill: null`, `source: null` and `sourcePriority: 0`.
 */
export interface RankingDocument {
  readonly documentId: string;
  /** Owning skill name, matched by the `skill:` filter. */
  readonly skill?: string | null;
  /** Source ID, matched by the `source:` filter. */
  readonly source?: string | null;
  /** Caller-assigned priority; higher sorts first. Default 0. */
  readonly sourcePriority?: number;
}

/** Options for `rankIndex`. */
export interface RankOptions {
  /** Per-document provenance metadata; duplicate document IDs are rejected. */
  readonly documents?: readonly RankingDocument[];
  /** Additional skill filter, ANDed with the query's `skill:` filter. */
  readonly skill?: string | null;
  /** Additional source filter, ANDed with the query's `source:` filter. */
  readonly source?: string | null;
  /** Maximum hits to return, 1-50; defaults to 10. */
  readonly limit?: number;
}

/** One ranked chunk. */
export interface QueryHit {
  readonly chunkId: string;
  readonly documentId: string;
  readonly ordinal: number;
  /** BM25 score of the chunk's document, rounded to six decimals. */
  readonly score: number;
  readonly skill: string | null;
  readonly source: string | null;
  readonly sourcePriority: number;
}

/** Ranked result for one query. */
export interface QueryResult {
  /** Original query text. */
  readonly query: string;
  readonly rankingVersion: typeof RANKING_VERSION;
  /** Hits before `limit` is applied. */
  readonly totalHits: number;
  readonly hits: readonly QueryHit[];
}

/* ------------------------------------------------------------------ */
/* Validation helpers                                                  */
/* ------------------------------------------------------------------ */

const DOCUMENT_FIELDS: ReadonlySet<string> = new Set([
  "documentId",
  "skill",
  "source",
  "sourcePriority",
]);
const OPTION_FIELDS: ReadonlySet<string> = new Set(["documents", "skill", "source", "limit"]);
const PARSED_QUERY_FIELDS: ReadonlySet<string> = new Set(["text", "terms", "filters"]);
const FILTER_FIELDS: ReadonlySet<string> = new Set(["skill", "source"]);
const CONTROL = /\p{Cc}/u;

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function compareNumbers(left: number, right: number): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function codePointLength(value: string): number {
  let length = 0;
  let index = 0;
  while (index < value.length) {
    const code = value.codePointAt(index) ?? 0;
    index += code > 0xffff ? 2 : 1;
    length += 1;
  }
  return length;
}

function hasControlCharacter(value: string): boolean {
  return CONTROL.test(value);
}

function requireLabel(value: unknown, path: string, field: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) {
    throw new RankingError(
      "RANKING_DOCUMENT_INVALID",
      `field ${JSON.stringify(field)} must be a string of 1-512 characters`,
      { path, field },
    );
  }
  if (value !== value.trim() || hasControlCharacter(value)) {
    throw new RankingError(
      "RANKING_DOCUMENT_INVALID",
      `field ${JSON.stringify(field)} must not have surrounding whitespace or control characters`,
      { path, field },
    );
  }
  return value;
}

function requireFilter(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length === 0 || value.length > 512) {
    throw new RankingError(
      "RANKING_INPUT_INVALID",
      `option ${JSON.stringify(field)} must be a non-empty string or null`,
      { field },
    );
  }
  if (value !== value.trim() || hasControlCharacter(value)) {
    throw new RankingError(
      "RANKING_INPUT_INVALID",
      `option ${JSON.stringify(field)} must not have surrounding whitespace or control characters`,
      { field },
    );
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* Index validation                                                    */
/* ------------------------------------------------------------------ */

interface ChunkLocation {
  readonly documentId: string;
  readonly ordinal: number;
  readonly tokenCount: number;
}

interface ValidatedIndex {
  readonly chunks: ReadonlyMap<string, ChunkLocation>;
  readonly documentLengths: ReadonlyMap<string, number>;
  readonly terms: ReadonlyMap<string, IndexTerm>;
  readonly documentCount: number;
  readonly averageDocumentLength: number;
}

function invalidIndex(message: string, path?: string): never {
  throw new RankingError("RANKING_INDEX_INVALID", message, { path: path ?? null });
}

/**
 * Validate the parts of an index that ranking relies on: document/chunk
 * identity and lengths, aggregate stats and the sorted term table. Full
 * structural validation stays in `parseIndex` / `verifyIndex`.
 */
function validateIndex(index: InvertedIndex): ValidatedIndex {
  if (!isPlainObject(index)) invalidIndex("index must be an object");
  if (index.schema !== INDEX_SCHEMA || index.schemaVersion !== INDEX_SCHEMA_VERSION) {
    invalidIndex("index schema is not supported");
  }
  const documents = index.documents;
  if (!Array.isArray(documents)) invalidIndex("documents must be an array", "$.index.documents");

  const chunks = new Map<string, ChunkLocation>();
  const documentLengths = new Map<string, number>();
  let tokenCount = 0;
  for (let position = 0; position < documents.length; position += 1) {
    const path = `$.index.documents[${position}]`;
    const document = documents[position];
    if (!isPlainObject(document)) invalidIndex("document must be an object", path);
    const documentId = document["documentId"];
    if (typeof documentId !== "string" || documentId.length === 0) {
      invalidIndex("documentId must be a non-empty string", path);
    }
    if (documentLengths.has(documentId)) invalidIndex("document appears twice", path);
    const indexedChunks = document["chunks"];
    if (!Array.isArray(indexedChunks)) invalidIndex("chunks must be an array", `${path}.chunks`);
    let documentTokens = 0;
    for (let chunkPosition = 0; chunkPosition < indexedChunks.length; chunkPosition += 1) {
      const chunkPath = `${path}.chunks[${chunkPosition}]`;
      const chunk = indexedChunks[chunkPosition];
      if (!isPlainObject(chunk)) invalidIndex("chunk must be an object", chunkPath);
      const chunkId = chunk["chunkId"];
      const ordinal = chunk["ordinal"];
      const chunkTokens = chunk["tokenCount"];
      if (typeof chunkId !== "string" || chunkId.length === 0) {
        invalidIndex("chunkId must be a non-empty string", chunkPath);
      }
      if (typeof ordinal !== "number" || !Number.isSafeInteger(ordinal) || ordinal < 0) {
        invalidIndex("ordinal must be a non-negative safe integer", chunkPath);
      }
      if (typeof chunkTokens !== "number" || !Number.isSafeInteger(chunkTokens) || chunkTokens < 0) {
        invalidIndex("tokenCount must be a non-negative safe integer", chunkPath);
      }
      if (chunks.has(chunkId)) invalidIndex("chunk appears twice", chunkPath);
      chunks.set(chunkId, { documentId, ordinal, tokenCount: chunkTokens });
      documentTokens += chunkTokens;
    }
    if (document["tokenCount"] !== documentTokens) {
      invalidIndex("document tokenCount does not match its chunks", `${path}.tokenCount`);
    }
    if (document["chunkCount"] !== indexedChunks.length) {
      invalidIndex("document chunkCount does not match its chunks", `${path}.chunkCount`);
    }
    documentLengths.set(documentId, documentTokens);
    tokenCount += documentTokens;
  }

  const stats = index.stats;
  if (!isPlainObject(stats)) invalidIndex("stats must be an object", "$.index.stats");
  if (stats.documentCount !== documents.length) {
    invalidIndex("stats.documentCount does not match documents", "$.index.stats.documentCount");
  }
  if (stats.chunkCount !== chunks.size) {
    invalidIndex("stats.chunkCount does not match documents", "$.index.stats.chunkCount");
  }
  if (stats.tokenCount !== tokenCount) {
    invalidIndex("stats.tokenCount does not match document lengths", "$.index.stats.tokenCount");
  }

  const termEntries = index.terms;
  if (!Array.isArray(termEntries)) invalidIndex("terms must be an array", "$.index.terms");
  const terms = new Map<string, IndexTerm>();
  let previous: string | null = null;
  for (let position = 0; position < termEntries.length; position += 1) {
    const path = `$.index.terms[${position}]`;
    const entry = termEntries[position];
    if (!isPlainObject(entry) || typeof entry["term"] !== "string" || entry["term"].length === 0) {
      invalidIndex("term entry must have a non-empty term", path);
    }
    const term = entry["term"];
    if (previous !== null && compareStrings(previous, term) >= 0) {
      invalidIndex("terms must be sorted and unique", path);
    }
    previous = term;
    if (!Array.isArray(entry["postings"])) invalidIndex("postings must be an array", `${path}.postings`);
    terms.set(term, entry as unknown as IndexTerm);
  }

  return Object.freeze({
    chunks,
    documentLengths,
    terms,
    documentCount: documents.length,
    averageDocumentLength: documents.length === 0 ? 0 : tokenCount / documents.length,
  });
}

/* ------------------------------------------------------------------ */
/* Query and options                                                   */
/* ------------------------------------------------------------------ */

function normalizeParsedQuery(query: ParsedQuery | string): ParsedQuery {
  if (typeof query === "string") return parseQuery(query);
  if (!isPlainObject(query)) {
    throw new RankingError("RANKING_INPUT_INVALID", "query must be a string or a parsed query");
  }
  for (const key of Object.keys(query).sort(compareStrings)) {
    if (!PARSED_QUERY_FIELDS.has(key)) {
      throw new RankingError("RANKING_INPUT_INVALID", `unknown query field ${JSON.stringify(key)}`, {
        field: key,
      });
    }
  }
  if (typeof query.text !== "string") {
    throw new RankingError("RANKING_INPUT_INVALID", "query.text must be a string", { field: "text" });
  }
  const rawTerms = query.terms;
  if (!Array.isArray(rawTerms)) {
    throw new RankingError("RANKING_INPUT_INVALID", "query.terms must be an array", { field: "terms" });
  }
  const terms: string[] = [];
  const seen = new Set<string>();
  for (let position = 0; position < rawTerms.length; position += 1) {
    const term = rawTerms[position];
    if (typeof term !== "string" || term.length === 0) {
      throw new RankingError("RANKING_INPUT_INVALID", "query terms must be non-empty strings", {
        field: "terms",
        details: { position },
      });
    }
    if (
      codePointLength(term) > TOKENIZER_LIMITS.maxTokenLength ||
      /\s/u.test(term) ||
      hasControlCharacter(term)
    ) {
      throw new RankingError("RANKING_INPUT_INVALID", "query term is not a normalized term", {
        field: "terms",
        details: { position },
      });
    }
    if (seen.has(term)) continue;
    seen.add(term);
    terms.push(term);
  }
  const rawFilters = query.filters;
  if (!isPlainObject(rawFilters)) {
    throw new RankingError("RANKING_INPUT_INVALID", "query.filters must be an object", {
      field: "filters",
    });
  }
  for (const key of Object.keys(rawFilters).sort(compareStrings)) {
    if (!FILTER_FIELDS.has(key)) {
      throw new RankingError("RANKING_INPUT_INVALID", `unknown filter ${JSON.stringify(key)}`, {
        field: key,
      });
    }
  }
  const skill = requireFilter(rawFilters["skill"], "filters.skill");
  const source = requireFilter(rawFilters["source"], "filters.source");
  return Object.freeze({
    text: query.text,
    terms: Object.freeze(terms),
    filters: Object.freeze({ skill, source }),
  });
}

interface NormalizedDocument {
  readonly documentId: string;
  readonly skill: string | null;
  readonly source: string | null;
  readonly sourcePriority: number;
}

function requireLabelOrNull(value: unknown, path: string, field: string): string | null {
  if (value === undefined || value === null) return null;
  return requireLabel(value, path, field);
}

function normalizeDocuments(value: unknown): ReadonlyMap<string, NormalizedDocument> {
  const documents = new Map<string, NormalizedDocument>();
  if (value === undefined) return documents;
  if (!Array.isArray(value)) {
    throw new RankingError("RANKING_INPUT_INVALID", "option documents must be an array", {
      field: "documents",
    });
  }
  for (let position = 0; position < value.length; position += 1) {
    const path = `documents[${position}]`;
    const record = value[position];
    if (!isPlainObject(record)) {
      throw new RankingError("RANKING_DOCUMENT_INVALID", "document metadata must be an object", {
        path,
      });
    }
    for (const key of Object.keys(record).sort(compareStrings)) {
      if (!DOCUMENT_FIELDS.has(key)) {
        throw new RankingError(
          "RANKING_DOCUMENT_INVALID",
          `unknown document field ${JSON.stringify(key)}`,
          { path, field: key },
        );
      }
    }
    if (!Object.hasOwn(record, "documentId")) {
      throw new RankingError("RANKING_DOCUMENT_INVALID", "documentId is required", {
        path,
        field: "documentId",
      });
    }
    const documentId = requireLabel(record["documentId"], path, "documentId");
    if (documents.has(documentId)) {
      throw new RankingError("RANKING_DOCUMENT_DUPLICATE", "document metadata appears twice", {
        path,
        field: "documentId",
        details: { documentId },
      });
    }
    const skill = requireLabelOrNull(record["skill"], path, "skill");
    const source = requireLabelOrNull(record["source"], path, "source");
    const priorityValue = record["sourcePriority"];
    let sourcePriority = 0;
    if (priorityValue !== undefined) {
      if (
        typeof priorityValue !== "number" ||
        !Number.isSafeInteger(priorityValue) ||
        priorityValue < 0
      ) {
        throw new RankingError(
          "RANKING_DOCUMENT_INVALID",
          "sourcePriority must be a non-negative safe integer",
          { path, field: "sourcePriority" },
        );
      }
      sourcePriority = priorityValue;
    }
    documents.set(documentId, Object.freeze({ documentId, skill, source, sourcePriority }));
  }
  return documents;
}

interface NormalizedOptions {
  readonly documents: ReadonlyMap<string, NormalizedDocument>;
  readonly skill: string | null;
  readonly source: string | null;
  readonly limit: number;
}

function normalizeOptions(options: unknown): NormalizedOptions {
  if (!isPlainObject(options)) {
    throw new RankingError("RANKING_INPUT_INVALID", "options must be a plain object");
  }
  for (const key of Object.keys(options).sort(compareStrings)) {
    if (!OPTION_FIELDS.has(key)) {
      throw new RankingError("RANKING_INPUT_INVALID", `unknown option ${JSON.stringify(key)}`, {
        field: key,
      });
    }
  }
  const documents = normalizeDocuments(options["documents"]);
  const skill = requireFilter(options["skill"], "skill");
  const source = requireFilter(options["source"], "source");
  const limitValue = options["limit"];
  let limit: number = RANKING_LIMITS.defaultLimit;
  if (limitValue !== undefined) {
    if (
      typeof limitValue !== "number" ||
      !Number.isSafeInteger(limitValue) ||
      limitValue < 1 ||
      limitValue > RANKING_LIMITS.maxLimit
    ) {
      throw new RankingError(
        "RANKING_INPUT_INVALID",
        `limit must be an integer between 1 and ${RANKING_LIMITS.maxLimit}`,
        { field: "limit" },
      );
    }
    limit = limitValue;
  }
  return Object.freeze({ documents, skill, source, limit });
}

/* ------------------------------------------------------------------ */
/* Ranking                                                             */
/* ------------------------------------------------------------------ */

/** Round to six decimals: `Math.round(score * 1e6) / 1e6`, no epsilon. */
export function roundScore(score: number): number {
  const rounded = Math.round(score * 1e6) / 1e6;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function compareHits(left: QueryHit, right: QueryHit): number {
  return (
    compareNumbers(right.score, left.score) ||
    compareNumbers(right.sourcePriority, left.sourcePriority) ||
    compareStrings(left.documentId, right.documentId) ||
    compareNumbers(left.ordinal, right.ordinal)
  );
}

interface EffectiveFilters {
  readonly skills: readonly string[];
  readonly sources: readonly string[];
}

function effectiveFilters(query: ParsedQuery, options: NormalizedOptions): EffectiveFilters {
  const skills: string[] = [];
  const sources: string[] = [];
  if (query.filters.skill !== null) skills.push(query.filters.skill);
  if (options.skill !== null && !skills.includes(options.skill)) skills.push(options.skill);
  if (query.filters.source !== null) sources.push(query.filters.source);
  if (options.source !== null && !sources.includes(options.source)) sources.push(options.source);
  return { skills, sources };
}

function matchesFilters(document: NormalizedDocument | undefined, filters: EffectiveFilters): boolean {
  const skill = document?.skill ?? null;
  const source = document?.source ?? null;
  for (const wanted of filters.skills) if (skill !== wanted) return false;
  for (const wanted of filters.sources) if (source !== wanted) return false;
  return true;
}

/**
 * Validate the postings of one term that a query actually uses and return
 * `[documentId, termFrequency]` pairs aggregated per document.
 */
function termFrequenciesByDocument(
  term: string,
  entry: IndexTerm,
  index: ValidatedIndex,
): readonly (readonly [string, number])[] {
  const byDocument = new Map<string, number>();
  const seenChunks = new Set<string>();
  const documentIds = new Set<string>();
  let collectionFrequency = 0;
  for (let position = 0; position < entry.postings.length; position += 1) {
    const posting = entry.postings[position];
    const path = `$.index.terms[${JSON.stringify(term)}].postings[${position}]`;
    if (!isPlainObject(posting)) invalidIndex("posting must be an object", path);
    if (typeof posting.chunkId !== "string") invalidIndex("posting chunkId must be a string", path);
    const chunk = index.chunks.get(posting.chunkId);
    if (chunk === undefined) invalidIndex("posting references an unknown chunk", path);
    if (posting.documentId !== chunk.documentId) {
      invalidIndex("posting documentId does not match its chunk", path);
    }
    if (posting.ordinal !== chunk.ordinal) {
      invalidIndex("posting ordinal does not match its chunk", path);
    }
    if (
      typeof posting.termFrequency !== "number" ||
      !Number.isSafeInteger(posting.termFrequency) ||
      posting.termFrequency < 1
    ) {
      invalidIndex("posting termFrequency must be a positive integer", path);
    }
    if (seenChunks.has(posting.chunkId)) invalidIndex("posting appears twice for one chunk", path);
    seenChunks.add(posting.chunkId);
    documentIds.add(chunk.documentId);
    collectionFrequency += posting.termFrequency;
    byDocument.set(chunk.documentId, (byDocument.get(chunk.documentId) ?? 0) + posting.termFrequency);
  }
  const path = `$.index.terms[${JSON.stringify(term)}]`;
  if (entry.postings.length === 0) invalidIndex("a term must have at least one posting", path);
  if (entry.documentFrequency !== documentIds.size) {
    invalidIndex("documentFrequency does not match postings", path);
  }
  if (entry.collectionFrequency !== collectionFrequency) {
    invalidIndex("collectionFrequency does not match postings", path);
  }
  if (documentIds.size > index.documentCount) {
    invalidIndex("documentFrequency exceeds the document count", path);
  }
  return [...byDocument];
}

/**
 * Rank the chunks of an index for one query.
 *
 * `query` may be the original string (parsed here, so `QueryError`
 * propagates unchanged) or an already parsed AST. Options carry per-document
 * provenance and optional additional filters.
 */
export function rankIndex(
  index: InvertedIndex,
  query: ParsedQuery | string,
  options: RankOptions = {},
): QueryResult {
  const parsed = normalizeParsedQuery(query);
  const settings = normalizeOptions(options);
  const validated = validateIndex(index);
  const filters = effectiveFilters(parsed, settings);

  const documentScores = new Map<string, number>();
  const candidateChunks = new Set<string>();

  if (parsed.terms.length === 0) {
    // Filter-only queries list every matching chunk with score 0. An empty
    // query (no terms, no filters) stays empty.
    if (filters.skills.length > 0 || filters.sources.length > 0) {
      for (const [chunkId, chunk] of validated.chunks) {
        if (!matchesFilters(settings.documents.get(chunk.documentId), filters)) continue;
        candidateChunks.add(chunkId);
      }
    }
  } else {
    const totalDocuments = validated.documentCount;
    const averageLength = validated.averageDocumentLength;
    for (const term of parsed.terms) {
      const entry = validated.terms.get(term);
      if (entry === undefined) continue;
      const documentFrequency = entry.documentFrequency;
      const idf = Math.log(
        1 + (totalDocuments - documentFrequency + 0.5) / (documentFrequency + 0.5),
      );
      for (const [documentId, termFrequency] of termFrequenciesByDocument(term, entry, validated)) {
        const documentLength = validated.documentLengths.get(documentId) ?? 0;
        const lengthRatio = averageLength === 0 ? 0 : documentLength / averageLength;
        const denominator = termFrequency + BM25_K1 * (1 - BM25_B + BM25_B * lengthRatio);
        const contribution = (idf * (termFrequency * (BM25_K1 + 1))) / denominator;
        documentScores.set(documentId, (documentScores.get(documentId) ?? 0) + contribution);
      }
    }
    // Candidates come from postings: a chunk is returned only when it
    // contains a query term, but it is scored with its document's score.
    for (const term of parsed.terms) {
      const entry = validated.terms.get(term);
      if (entry === undefined) continue;
      for (const posting of entry.postings) {
        const chunk = validated.chunks.get(posting.chunkId);
        if (chunk === undefined) continue;
        if (!matchesFilters(settings.documents.get(chunk.documentId), filters)) continue;
        candidateChunks.add(posting.chunkId);
      }
    }
  }

  const sorted: QueryHit[] = [];
  for (const chunkId of candidateChunks) {
    const chunk = validated.chunks.get(chunkId);
    if (chunk === undefined) continue;
    const document = settings.documents.get(chunk.documentId);
    sorted.push(
      Object.freeze({
        chunkId,
        documentId: chunk.documentId,
        ordinal: chunk.ordinal,
        score: roundScore(documentScores.get(chunk.documentId) ?? 0),
        skill: document?.skill ?? null,
        source: document?.source ?? null,
        sourcePriority: document?.sourcePriority ?? 0,
      }),
    );
  }
  sorted.sort(compareHits);
  for (let position = 1; position < sorted.length; position += 1) {
    const previous = sorted[position - 1];
    const current = sorted[position];
    if (previous === undefined || current === undefined) continue;
    if (compareHits(previous, current) === 0) {
      throw new RankingError(
        "RANKING_NOT_TOTAL_ORDER",
        "two hits compare equal; the index violates chunk identity invariants",
        { details: { chunkId: current.chunkId } },
      );
    }
  }

  const totalHits = sorted.length;
  const hits = sorted.slice(0, settings.limit);
  return Object.freeze({
    query: parsed.text,
    rankingVersion: RANKING_VERSION,
    totalHits,
    hits: Object.freeze(hits),
  });
}
