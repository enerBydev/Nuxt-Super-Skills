/**
 * Deterministic inverted index for the Nuxt Skills lexical retrieval.
 *
 * ## Input and identity
 *
 * `buildInvertedIndex` takes chunk records (`documentId`, `chunkId`,
 * `ordinal`, `text`) and tokenizes them with the versioned tokenizer. The
 * same chunks always produce the same index, regardless of input order,
 * `LANG`, `LC_ALL`, `TZ` or process: chunks, documents, terms and postings are
 * sorted by their own content, never by insertion order or locale.
 *
 * The index ID is content-derived:
 *
 * ```text
 * indexId = "sha256:" + SHA-256(canonicalJson(indexPayload))
 * ```
 *
 * `canonicalJson` sorts object keys and preserves explicit array order, so
 * the ID covers every term, posting, position and count in the index.
 *
 * ## Serialization
 *
 * `serializeIndex` writes exactly one canonical JSON document with no
 * trailing newline:
 *
 * ```json
 * {"index":{"documents":[],"schema":"nuxt-skills-index","schemaVersion":1,
 *  "stats":{},"terms":[],"tokenizerVersion":"1"},"indexId":"sha256:..."}
 * ```
 *
 * (Shown wrapped; the real output is one line with sorted keys.) `parseIndex`
 * enforces strict JSON, the exact schema, every cross-field invariant, the
 * content-derived ID and byte-for-byte canonical form. Rebuilding the same
 * input therefore yields byte-identical output.
 *
 * ## Postings
 *
 * One term entry per distinct normalized term, sorted by UTF-16 code unit.
 * Its postings are one entry per chunk that contains the term, sorted by
 * `documentId`, then `ordinal`, then `chunkId`. Each posting records the
 * chunk identity, the term frequency and the strictly ascending token
 * positions inside the chunk. `documentFrequency` counts distinct documents
 * (not postings); `collectionFrequency` is the sum of the term frequencies.
 * A document's term frequency for a term is the sum over its chunk postings.
 *
 * ## Limits
 *
 * Limits are constants, checked while building and while parsing. Exceeding
 * one fails with `INDEX_LIMIT_EXCEEDED`; input is never truncated.
 */

import { Buffer } from "node:buffer";
import { sha256 } from "./hash.js";
import { canonicalJson, JsonError, parseJsonStrict } from "./json.js";
import type { JsonValue } from "./json.js";
import { TOKENIZER_LIMITS, TOKENIZER_VERSION, tokenize } from "./tokenizer.js";
import type { TokenizeOptions } from "./tokenizer.js";

/* ------------------------------------------------------------------ */
/* Schema, limits and error taxonomy                                    */
/* ------------------------------------------------------------------ */

/** Stable name of the index document family. */
export const INDEX_SCHEMA = "nuxt-skills-index" as const;

/** Index document schema version understood by this build. */
export const INDEX_SCHEMA_VERSION = 1 as const;

/** Hard limits applied to index input, output and parsed documents. */
export const INDEX_LIMITS = Object.freeze({
  /** Maximum chunk records per index. */
  maxChunks: 4096,
  /** Maximum distinct documents per index. */
  maxDocuments: 2048,
  /** Maximum distinct terms per index. */
  maxTerms: 65536,
  /** Maximum posting entries (term × chunk) per index. */
  maxPostings: 131072,
  /** Maximum emitted tokens per index. */
  maxTokens: 1_000_000,
  /** Maximum chunk text length in UTF-16 code units. */
  maxChunkChars: 262144,
  /** Maximum document ID and chunk ID length in UTF-16 code units. */
  maxIdLength: 512,
  /** Maximum term length in Unicode code points. Always the tokenizer limit. */
  maxTermLength: TOKENIZER_LIMITS.maxTokenLength,
  /** Maximum serialized index size in UTF-8 bytes. */
  maxSerializedBytes: 64 * 1024 * 1024,
  /** Maximum JSON nesting accepted by the parser. */
  maxJsonDepth: 16,
});

/** Every index error code understood by this build. */
export const INDEX_ERROR_CODES = Object.freeze([
  "INDEX_INPUT_INVALID",
  "INDEX_CHUNK_INVALID",
  "INDEX_DUPLICATE_CHUNK",
  "INDEX_LIMIT_EXCEEDED",
  "INDEX_MALFORMED_JSON",
  "INDEX_NOT_CANONICAL",
  "INDEX_UNKNOWN_FIELD",
  "INDEX_MISSING_FIELD",
  "INDEX_INVALID_FIELD",
  "INDEX_DUPLICATE",
  "INDEX_UNSORTED",
  "INDEX_INCONSISTENT",
  "INDEX_ID_MISMATCH",
  "INDEX_REBUILD_MISMATCH",
] as const);

/** Union of the stable index error codes. */
export type IndexErrorCode = (typeof INDEX_ERROR_CODES)[number];

/** Primitive values allowed in error details. */
export type IndexErrorDetailValue = string | number | readonly string[];

/** Machine-readable error details. */
export type IndexErrorDetails = Readonly<Record<string, IndexErrorDetailValue>>;

/** Optional location and details attached to an index error. */
export interface IndexErrorContext {
  /** JSON-path style location (`$.index.terms[0]`) or input label. */
  readonly path?: string | null;
  /** Field involved, when applicable. */
  readonly field?: string | null;
  readonly details?: IndexErrorDetails;
}

/**
 * Typed error raised for rejected index input or a non-verifying index.
 *
 * Consumers match on `code`, never on the message. Messages are
 * deterministic and carry no host path.
 */
export class IndexError extends Error {
  readonly code: IndexErrorCode;
  readonly path: string | null;
  readonly field: string | null;
  readonly details: IndexErrorDetails;

  constructor(code: IndexErrorCode, message: string, context: IndexErrorContext = {}) {
    const location = context.path === undefined || context.path === null ? "" : ` at ${context.path}`;
    super(`${code}${location}: ${message}`);
    this.name = "IndexError";
    this.code = code;
    this.path = context.path ?? null;
    this.field = context.field ?? null;
    this.details = Object.freeze({ ...(context.details ?? {}) });
  }
}

/** Narrow an unknown value to an `IndexError`. */
export function isIndexError(value: unknown): value is IndexError {
  return value instanceof IndexError;
}

/* ------------------------------------------------------------------ */
/* Public types                                                        */
/* ------------------------------------------------------------------ */

/** One chunk to index. Unknown fields are rejected. */
export interface IndexChunkInput {
  /** Document identity, for example a corpus-relative POSIX path. */
  readonly documentId: string;
  /** Globally unique chunk identity. */
  readonly chunkId: string;
  /** Zero-based chunk position inside its document; unique per document. */
  readonly ordinal: number;
  /** Chunk text; tokenized, never stored in the index. */
  readonly text: string;
}

/** Options for `buildInvertedIndex`. */
export interface BuildIndexOptions {
  readonly chunks: readonly IndexChunkInput[];
}

/** One term occurrence list for a chunk. */
export interface IndexPosting {
  readonly documentId: string;
  readonly chunkId: string;
  readonly ordinal: number;
  /** Number of token emissions of the term in the chunk. */
  readonly termFrequency: number;
  /** Ascending token positions of the term inside the chunk. */
  readonly positions: readonly number[];
}

/** One distinct term and its postings. */
export interface IndexTerm {
  readonly term: string;
  /** Distinct documents containing the term. */
  readonly documentFrequency: number;
  /** Total occurrences across all postings. */
  readonly collectionFrequency: number;
  readonly postings: readonly IndexPosting[];
}

/** One chunk as recorded in a document entry. */
export interface IndexedChunk {
  readonly chunkId: string;
  readonly ordinal: number;
  readonly tokenCount: number;
}

/** One document and its chunks. */
export interface IndexedDocument {
  readonly documentId: string;
  readonly chunkCount: number;
  readonly tokenCount: number;
  readonly chunks: readonly IndexedChunk[];
}

/** Aggregate counts of an index. */
export interface IndexStats {
  readonly documentCount: number;
  readonly chunkCount: number;
  readonly termCount: number;
  readonly postingCount: number;
  readonly tokenCount: number;
}

/** The exact content that the index ID hashes. */
export interface IndexPayload {
  readonly schema: typeof INDEX_SCHEMA;
  readonly schemaVersion: typeof INDEX_SCHEMA_VERSION;
  readonly tokenizerVersion: string;
  readonly documents: readonly IndexedDocument[];
  readonly terms: readonly IndexTerm[];
  readonly stats: IndexStats;
}

/** A complete, frozen inverted index. */
export interface InvertedIndex extends IndexPayload {
  /** `sha256:` plus the SHA-256 of the canonical payload. */
  readonly id: string;
}

/** Summary returned by `verifyIndex`. */
export interface IndexVerification {
  readonly id: string;
  readonly documentCount: number;
  readonly chunkCount: number;
  readonly termCount: number;
  readonly postingCount: number;
  readonly tokenCount: number;
}

/** One term lookup result. */
export interface TermLookup {
  readonly term: string;
  readonly found: boolean;
  readonly postings: readonly IndexPosting[];
}

/* ------------------------------------------------------------------ */
/* Shared helpers                                                      */
/* ------------------------------------------------------------------ */

const INDEX_ID_PATTERN = /^sha256:[0-9a-f]{64}$/;
const CHUNK_INPUT_FIELDS: ReadonlySet<string> = new Set([
  "documentId",
  "chunkId",
  "ordinal",
  "text",
]);
const CHUNK_INPUT_REQUIRED = ["documentId", "chunkId", "ordinal", "text"] as const;
const PAYLOAD_FIELDS = ["schema", "schemaVersion", "tokenizerVersion", "documents", "terms", "stats"] as const;
const ENVELOPE_FIELDS = ["index", "indexId"] as const;
const DOCUMENT_FIELDS = ["documentId", "chunkCount", "tokenCount", "chunks"] as const;
const CHUNK_FIELDS = ["chunkId", "ordinal", "tokenCount"] as const;
const TERM_FIELDS = ["term", "documentFrequency", "collectionFrequency", "postings"] as const;
const POSTING_FIELDS = ["documentId", "chunkId", "ordinal", "termFrequency", "positions"] as const;
const STATS_FIELDS = ["documentCount", "chunkCount", "termCount", "postingCount", "tokenCount"] as const;
const EMPTY_POSTINGS: readonly IndexPosting[] = Object.freeze([]);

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

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Length in Unicode code points, the same unit the tokenizer truncates in.
 * UTF-16 length would count an astral character twice and reject a valid
 * 128-code-point term.
 */
function codePointLength(value: string): number {
  let length = value.length;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        length -= 1;
        index += 1;
      }
    }
  }
  return length;
}

function limitExceeded(limit: keyof typeof INDEX_LIMITS, value: number): never {
  throw new IndexError("INDEX_LIMIT_EXCEEDED", `limit ${limit} exceeded`, {
    details: { limit, value, max: INDEX_LIMITS[limit] },
  });
}

/* ------------------------------------------------------------------ */
/* Chunk validation                                                    */
/* ------------------------------------------------------------------ */

interface ValidatedChunk {
  readonly documentId: string;
  readonly chunkId: string;
  readonly ordinal: number;
  readonly text: string;
}

function chunkFieldError(path: string, field: string, message: string): never {
  throw new IndexError("INDEX_CHUNK_INVALID", message, { path, field });
}

function chunkLabel(value: unknown, field: string, path: string): string {
  if (typeof value !== "string") {
    chunkFieldError(path, field, `field ${JSON.stringify(field)} must be a string`);
  }
  if (value.length === 0 || value.length > INDEX_LIMITS.maxIdLength) {
    chunkFieldError(path, field, `field ${JSON.stringify(field)} must be 1-${INDEX_LIMITS.maxIdLength} characters`);
  }
  if (value !== value.trim()) {
    chunkFieldError(path, field, `field ${JSON.stringify(field)} must not have leading or trailing whitespace`);
  }
  if (hasControlCharacter(value)) {
    chunkFieldError(path, field, `field ${JSON.stringify(field)} must not contain control characters`);
  }
  return value;
}

function validateChunk(value: unknown, position: number): ValidatedChunk {
  const path = `chunks[${position}]`;
  if (!isPlainObject(value)) {
    chunkFieldError(path, "chunk", "chunk must be a plain object");
  }
  for (const key of Object.keys(value).sort(compareStrings)) {
    if (!CHUNK_INPUT_FIELDS.has(key)) {
      chunkFieldError(path, key, `field ${JSON.stringify(key)} is not supported`);
    }
  }
  for (const field of CHUNK_INPUT_REQUIRED) {
    if (!Object.hasOwn(value, field)) {
      chunkFieldError(path, field, `field ${JSON.stringify(field)} is required`);
    }
  }
  const documentId = chunkLabel(value["documentId"], "documentId", path);
  const chunkId = chunkLabel(value["chunkId"], "chunkId", path);
  const ordinalValue = value["ordinal"];
  if (typeof ordinalValue !== "number" || !Number.isSafeInteger(ordinalValue) || ordinalValue < 0) {
    chunkFieldError(path, "ordinal", 'field "ordinal" must be a non-negative safe integer');
  }
  const textValue = value["text"];
  if (typeof textValue !== "string") {
    chunkFieldError(path, "text", 'field "text" must be a string');
  }
  if (textValue.length > INDEX_LIMITS.maxChunkChars) {
    limitExceeded("maxChunkChars", textValue.length);
  }
  return { documentId, chunkId, ordinal: ordinalValue, text: textValue };
}

/* ------------------------------------------------------------------ */
/* Build                                                               */
/* ------------------------------------------------------------------ */

interface MutablePosting {
  readonly documentId: string;
  readonly chunkId: string;
  readonly ordinal: number;
  readonly positions: number[];
}

interface MutableDocument {
  readonly documentId: string;
  readonly chunks: { chunkId: string; ordinal: number; tokenCount: number }[];
}

function compareValidatedChunks(left: ValidatedChunk, right: ValidatedChunk): number {
  return (
    compareStrings(left.documentId, right.documentId) ||
    compareNumbers(left.ordinal, right.ordinal) ||
    compareStrings(left.chunkId, right.chunkId)
  );
}

function comparePostings(left: IndexPosting, right: IndexPosting): number {
  return (
    compareStrings(left.documentId, right.documentId) ||
    compareNumbers(left.ordinal, right.ordinal) ||
    compareStrings(left.chunkId, right.chunkId)
  );
}

/**
 * Build a deterministic inverted index from chunks.
 *
 * The input array is validated record by record (exact fields, types,
 * unique chunk IDs and ordinals) and sorted by content before tokenizing, so
 * file order cannot affect the result. Limits are checked while building.
 */
export function buildInvertedIndex(options: BuildIndexOptions): InvertedIndex {
  if (!isPlainObject(options)) {
    throw new IndexError("INDEX_INPUT_INVALID", "options must be a plain object");
  }
  for (const key of Object.keys(options).sort(compareStrings)) {
    if (key !== "chunks") {
      throw new IndexError("INDEX_INPUT_INVALID", `unknown option ${JSON.stringify(key)}`, { field: key });
    }
  }
  if (!Object.hasOwn(options, "chunks")) {
    throw new IndexError("INDEX_INPUT_INVALID", 'option "chunks" is required', { field: "chunks" });
  }
  const rawChunks = (options as { readonly chunks?: unknown }).chunks;
  if (!Array.isArray(rawChunks)) {
    throw new IndexError("INDEX_INPUT_INVALID", 'option "chunks" must be an array', { field: "chunks" });
  }
  if (rawChunks.length > INDEX_LIMITS.maxChunks) {
    limitExceeded("maxChunks", rawChunks.length);
  }

  const chunks: ValidatedChunk[] = [];
  const seenChunkIds = new Set<string>();
  const seenOrdinals = new Set<string>();
  for (let position = 0; position < rawChunks.length; position += 1) {
    const chunk = validateChunk(rawChunks[position], position);
    if (seenChunkIds.has(chunk.chunkId)) {
      throw new IndexError("INDEX_DUPLICATE_CHUNK", `chunk ${JSON.stringify(chunk.chunkId)} appears twice`, {
        path: `chunks[${position}]`,
        field: "chunkId",
        details: { chunkId: chunk.chunkId },
      });
    }
    seenChunkIds.add(chunk.chunkId);
    const ordinalKey = `${chunk.documentId}\u0000${chunk.ordinal}`;
    if (seenOrdinals.has(ordinalKey)) {
      throw new IndexError("INDEX_DUPLICATE_CHUNK", "chunk ordinals must be unique within a document", {
        path: `chunks[${position}]`,
        field: "ordinal",
        details: { documentId: chunk.documentId, ordinal: chunk.ordinal },
      });
    }
    seenOrdinals.add(ordinalKey);
    chunks.push(chunk);
  }
  chunks.sort(compareValidatedChunks);

  const documentsById = new Map<string, MutableDocument>();
  const postingsByTerm = new Map<string, Map<string, MutablePosting>>();
  let tokenCount = 0;
  let postingCount = 0;

  for (const chunk of chunks) {
    const tokens = tokenize(chunk.text);
    if (tokenCount + tokens.length > INDEX_LIMITS.maxTokens) {
      limitExceeded("maxTokens", tokenCount + tokens.length);
    }
    tokenCount += tokens.length;

    let document = documentsById.get(chunk.documentId);
    if (document === undefined) {
      if (documentsById.size >= INDEX_LIMITS.maxDocuments) {
        limitExceeded("maxDocuments", documentsById.size + 1);
      }
      document = { documentId: chunk.documentId, chunks: [] };
      documentsById.set(chunk.documentId, document);
    }
    document.chunks.push({ chunkId: chunk.chunkId, ordinal: chunk.ordinal, tokenCount: tokens.length });

    const perChunk = new Map<string, number[]>();
    for (let position = 0; position < tokens.length; position += 1) {
      const token = tokens[position];
      if (token === undefined) continue;
      const positions = perChunk.get(token.term);
      if (positions === undefined) perChunk.set(token.term, [position]);
      else positions.push(position);
    }

    for (const [term, positions] of perChunk) {
      let byChunk = postingsByTerm.get(term);
      if (byChunk === undefined) {
        if (postingsByTerm.size >= INDEX_LIMITS.maxTerms) {
          limitExceeded("maxTerms", postingsByTerm.size + 1);
        }
        byChunk = new Map();
        postingsByTerm.set(term, byChunk);
      }
      if (!byChunk.has(chunk.chunkId)) {
        if (postingCount >= INDEX_LIMITS.maxPostings) {
          limitExceeded("maxPostings", postingCount + 1);
        }
        byChunk.set(chunk.chunkId, {
          documentId: chunk.documentId,
          chunkId: chunk.chunkId,
          ordinal: chunk.ordinal,
          positions,
        });
        postingCount += 1;
      }
    }
  }

  const documents: IndexedDocument[] = [...documentsById.values()]
    .sort((left, right) => compareStrings(left.documentId, right.documentId))
    .map((document) => {
      const indexedChunks = document.chunks
        .map((chunk) => Object.freeze({ chunkId: chunk.chunkId, ordinal: chunk.ordinal, tokenCount: chunk.tokenCount }))
        .sort(
          (left, right) =>
            compareNumbers(left.ordinal, right.ordinal) || compareStrings(left.chunkId, right.chunkId),
        );
      const documentTokens = indexedChunks.reduce((sum, chunk) => sum + chunk.tokenCount, 0);
      return Object.freeze({
        documentId: document.documentId,
        chunkCount: indexedChunks.length,
        tokenCount: documentTokens,
        chunks: Object.freeze(indexedChunks),
      });
    });

  const terms: IndexTerm[] = [...postingsByTerm.entries()]
    .sort(([left], [right]) => compareStrings(left, right))
    .map(([term, byChunk]) => {
      const postings = [...byChunk.values()]
        .map((posting) =>
          Object.freeze({
            documentId: posting.documentId,
            chunkId: posting.chunkId,
            ordinal: posting.ordinal,
            termFrequency: posting.positions.length,
            positions: Object.freeze([...posting.positions]),
          }),
        )
        .sort(comparePostings);
      const documentIds = new Set(postings.map((posting) => posting.documentId));
      const collectionFrequency = postings.reduce((sum, posting) => sum + posting.termFrequency, 0);
      return Object.freeze({
        term,
        documentFrequency: documentIds.size,
        collectionFrequency,
        postings: Object.freeze(postings),
      });
    });

  const stats: IndexStats = Object.freeze({
    documentCount: documents.length,
    chunkCount: chunks.length,
    termCount: terms.length,
    postingCount,
    tokenCount,
  });

  const payload: IndexPayload = Object.freeze({
    schema: INDEX_SCHEMA,
    schemaVersion: INDEX_SCHEMA_VERSION,
    tokenizerVersion: TOKENIZER_VERSION,
    documents: Object.freeze(documents),
    terms: Object.freeze(terms),
    stats,
  });
  const payloadText = canonicalJson(payload);
  const id = `sha256:${sha256(payloadText)}`;
  // The parsed artifact is the envelope, so the envelope is what must fit.
  const serializedBytes = Buffer.byteLength(canonicalJson({ index: payload, indexId: id }), "utf8");
  if (serializedBytes > INDEX_LIMITS.maxSerializedBytes) {
    limitExceeded("maxSerializedBytes", serializedBytes);
  }
  return Object.freeze({ id, ...payload });
}

/* ------------------------------------------------------------------ */
/* Identity and serialization                                          */
/* ------------------------------------------------------------------ */

/** The exact payload covered by the index ID: every field except `id`. */
export function indexPayload(index: InvertedIndex): IndexPayload {
  if (!isPlainObject(index)) {
    throw new IndexError("INDEX_INPUT_INVALID", "index must be an object");
  }
  return {
    schema: index.schema,
    schemaVersion: index.schemaVersion,
    tokenizerVersion: index.tokenizerVersion,
    documents: index.documents,
    terms: index.terms,
    stats: index.stats,
  };
}

/**
 * Canonical JSON text of a payload, mapping malformed in-memory index
 * objects (for example a field set to `undefined`) to the documented
 * IndexError taxonomy instead of leaking a JsonError.
 */
function canonicalPayloadText(payload: IndexPayload): string {
  try {
    return canonicalJson(payload);
  } catch (error) {
    if (error instanceof JsonError) {
      throw new IndexError("INDEX_INPUT_INVALID", "index object is not a valid JSON payload", {
        details: { jsonCode: error.code },
      });
    }
    throw error;
  }
}

/** Recompute the content-derived ID of an index. */
export function indexId(index: InvertedIndex): string {
  return `sha256:${sha256(canonicalPayloadText(indexPayload(index)))}`;
}

/**
 * Serialize an index as the canonical envelope
 * `{"index": <payload>, "indexId": "<id>"}` without a trailing newline.
 *
 * The stored ID must equal the ID recomputed from the payload; a forged or
 * stale ID fails with `INDEX_ID_MISMATCH` instead of being written.
 */
export function serializeIndex(index: InvertedIndex): string {
  const payload = indexPayload(index);
  const payloadText = canonicalPayloadText(payload);
  const payloadBytes = Buffer.byteLength(payloadText, "utf8");
  if (payloadBytes > INDEX_LIMITS.maxSerializedBytes) {
    limitExceeded("maxSerializedBytes", payloadBytes);
  }
  const id = `sha256:${sha256(payloadText)}`;
  if (index.id !== id) {
    throw new IndexError("INDEX_ID_MISMATCH", "index id does not match its content", {
      details: { expected: id, actual: String(index.id) },
    });
  }
  const serialized = canonicalJson({ index: payload, indexId: id });
  const serializedBytes = Buffer.byteLength(serialized, "utf8");
  if (serializedBytes > INDEX_LIMITS.maxSerializedBytes) {
    limitExceeded("maxSerializedBytes", serializedBytes);
  }
  return serialized;
}

/* ------------------------------------------------------------------ */
/* Parsing and validation                                              */
/* ------------------------------------------------------------------ */

function requireRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new IndexError("INDEX_INVALID_FIELD", "expected an object", { path });
  }
  return value;
}

function assertExactFields(
  record: Record<string, unknown>,
  fields: readonly string[],
  path: string,
): void {
  const allowed = new Set(fields);
  for (const key of Object.keys(record).sort(compareStrings)) {
    if (!allowed.has(key)) {
      throw new IndexError("INDEX_UNKNOWN_FIELD", `field ${JSON.stringify(key)} is not supported`, {
        path,
        field: key,
      });
    }
  }
  for (const field of fields) {
    if (!Object.hasOwn(record, field)) {
      throw new IndexError("INDEX_MISSING_FIELD", `field ${JSON.stringify(field)} is required`, {
        path,
        field,
      });
    }
  }
}

function requireArray(value: unknown, path: string): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw new IndexError("INDEX_INVALID_FIELD", "expected an array", { path });
  }
  return value;
}

function requireCount(value: unknown, path: string, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new IndexError(
      "INDEX_INVALID_FIELD",
      `field ${JSON.stringify(field)} must be a non-negative safe integer`,
      { path, field },
    );
  }
  return value;
}

function requireLabel(value: unknown, path: string, field: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > INDEX_LIMITS.maxIdLength) {
    throw new IndexError(
      "INDEX_INVALID_FIELD",
      `field ${JSON.stringify(field)} must be a string of 1-${INDEX_LIMITS.maxIdLength} characters`,
      { path, field },
    );
  }
  if (value !== value.trim() || hasControlCharacter(value)) {
    throw new IndexError(
      "INDEX_INVALID_FIELD",
      `field ${JSON.stringify(field)} must not have surrounding whitespace or control characters`,
      { path, field },
    );
  }
  return value;
}

interface ParsedChunkLocation {
  readonly documentId: string;
  readonly ordinal: number;
  readonly tokenCount: number;
}

interface ParsedDocuments {
  readonly documents: readonly IndexedDocument[];
  readonly chunks: ReadonlyMap<string, ParsedChunkLocation>;
  readonly tokenCount: number;
}

function parseDocuments(value: unknown): ParsedDocuments {
  const array = requireArray(value, "$.index.documents");
  if (array.length > INDEX_LIMITS.maxDocuments) {
    limitExceeded("maxDocuments", array.length);
  }
  const documents: IndexedDocument[] = [];
  const chunks = new Map<string, ParsedChunkLocation>();
  let previousDocumentId: string | null = null;
  let tokenTotal = 0;

  for (let position = 0; position < array.length; position += 1) {
    const path = `$.index.documents[${position}]`;
    const record = requireRecord(array[position], path);
    assertExactFields(record, DOCUMENT_FIELDS, path);
    const documentId = requireLabel(record["documentId"], `${path}.documentId`, "documentId");
    if (previousDocumentId !== null) {
      const order = compareStrings(previousDocumentId, documentId);
      if (order === 0) {
        throw new IndexError("INDEX_DUPLICATE", `document ${JSON.stringify(documentId)} appears twice`, {
          path,
          field: "documentId",
        });
      }
      if (order > 0) {
        throw new IndexError("INDEX_UNSORTED", "documents must be sorted by id", {
          path,
          field: "documentId",
        });
      }
    }
    previousDocumentId = documentId;

    const chunksValue = requireArray(record["chunks"], `${path}.chunks`);
    if (chunksValue.length === 0) {
      throw new IndexError("INDEX_INVALID_FIELD", "a document must have at least one chunk", {
        path: `${path}.chunks`,
        field: "chunks",
      });
    }
    if (chunksValue.length > INDEX_LIMITS.maxChunks) {
      limitExceeded("maxChunks", chunksValue.length);
    }
    const indexedChunks: IndexedChunk[] = [];
    let documentTokens = 0;
    let previousOrdinal = -1;
    for (let chunkPosition = 0; chunkPosition < chunksValue.length; chunkPosition += 1) {
      const chunkPath = `${path}.chunks[${chunkPosition}]`;
      const chunkRecord = requireRecord(chunksValue[chunkPosition], chunkPath);
      assertExactFields(chunkRecord, CHUNK_FIELDS, chunkPath);
      const chunkId = requireLabel(chunkRecord["chunkId"], `${chunkPath}.chunkId`, "chunkId");
      const ordinal = requireCount(chunkRecord["ordinal"], `${chunkPath}.ordinal`, "ordinal");
      const tokenCount = requireCount(chunkRecord["tokenCount"], `${chunkPath}.tokenCount`, "tokenCount");
      if (chunks.has(chunkId)) {
        throw new IndexError("INDEX_DUPLICATE", `chunk ${JSON.stringify(chunkId)} appears twice`, {
          path: chunkPath,
          field: "chunkId",
        });
      }
      if (chunkPosition > 0) {
        if (ordinal === previousOrdinal) {
          throw new IndexError("INDEX_DUPLICATE", "chunk ordinals must be unique within a document", {
            path: chunkPath,
            field: "ordinal",
          });
        }
        if (ordinal < previousOrdinal) {
          throw new IndexError("INDEX_UNSORTED", "chunks must be sorted by ordinal", {
            path: chunkPath,
            field: "ordinal",
          });
        }
      }
      previousOrdinal = ordinal;
      chunks.set(chunkId, { documentId, ordinal, tokenCount });
      indexedChunks.push(Object.freeze({ chunkId, ordinal, tokenCount }));
      documentTokens += tokenCount;
    }

    const chunkCount = requireCount(record["chunkCount"], `${path}.chunkCount`, "chunkCount");
    if (chunkCount !== indexedChunks.length) {
      throw new IndexError("INDEX_INCONSISTENT", "chunkCount does not match the chunk list", {
        path: `${path}.chunkCount`,
        field: "chunkCount",
      });
    }
    const tokenCount = requireCount(record["tokenCount"], `${path}.tokenCount`, "tokenCount");
    if (tokenCount !== documentTokens) {
      throw new IndexError("INDEX_INCONSISTENT", "tokenCount does not match the chunk token counts", {
        path: `${path}.tokenCount`,
        field: "tokenCount",
      });
    }
    tokenTotal += tokenCount;
    if (tokenTotal > INDEX_LIMITS.maxTokens) {
      limitExceeded("maxTokens", tokenTotal);
    }
    documents.push(
      Object.freeze({
        documentId,
        chunkCount,
        tokenCount,
        chunks: Object.freeze(indexedChunks),
      }),
    );
  }
  // The per-document check above cannot see the total: a crafted document can
  // stay under it in every document and still exceed the index-wide limit.
  if (chunks.size > INDEX_LIMITS.maxChunks) {
    limitExceeded("maxChunks", chunks.size);
  }
  return { documents: Object.freeze(documents), chunks, tokenCount: tokenTotal };
}

interface ParsedTerms {
  readonly terms: readonly IndexTerm[];
  readonly postingCount: number;
}

function parseTerms(
  value: unknown,
  chunks: ReadonlyMap<string, ParsedChunkLocation>,
): ParsedTerms {
  const array = requireArray(value, "$.index.terms");
  if (array.length > INDEX_LIMITS.maxTerms) {
    limitExceeded("maxTerms", array.length);
  }
  const terms: IndexTerm[] = [];
  const positionsByChunk = new Map<string, number[]>();
  let previousTerm: string | null = null;
  let postingTotal = 0;

  for (let position = 0; position < array.length; position += 1) {
    const path = `$.index.terms[${position}]`;
    const record = requireRecord(array[position], path);
    assertExactFields(record, TERM_FIELDS, path);
    const termValue = record["term"];
    if (
      typeof termValue !== "string" ||
      termValue.length === 0 ||
      codePointLength(termValue) > INDEX_LIMITS.maxTermLength
    ) {
      throw new IndexError(
        "INDEX_INVALID_FIELD",
        `field "term" must be a non-empty string of at most ${INDEX_LIMITS.maxTermLength} characters`,
        { path: `${path}.term`, field: "term" },
      );
    }
    if (hasControlCharacter(termValue) || /\s/.test(termValue)) {
      throw new IndexError("INDEX_INVALID_FIELD", 'field "term" must not contain whitespace or control characters', {
        path: `${path}.term`,
        field: "term",
      });
    }
    if (previousTerm !== null) {
      const order = compareStrings(previousTerm, termValue);
      if (order === 0) {
        throw new IndexError("INDEX_DUPLICATE", `term ${JSON.stringify(termValue)} appears twice`, {
          path,
          field: "term",
        });
      }
      if (order > 0) {
        throw new IndexError("INDEX_UNSORTED", "terms must be sorted by code unit", {
          path,
          field: "term",
        });
      }
    }
    previousTerm = termValue;

    const postingsValue = requireArray(record["postings"], `${path}.postings`);
    if (postingsValue.length === 0) {
      throw new IndexError("INDEX_INVALID_FIELD", "a term must have at least one posting", {
        path: `${path}.postings`,
        field: "postings",
      });
    }
    postingTotal += postingsValue.length;
    if (postingTotal > INDEX_LIMITS.maxPostings) {
      limitExceeded("maxPostings", postingTotal);
    }

    const postings: IndexPosting[] = [];
    const documentIds = new Set<string>();
    let collectionFrequency = 0;
    let previousPosting: IndexPosting | null = null;
    for (let postingPosition = 0; postingPosition < postingsValue.length; postingPosition += 1) {
      const postingPath = `${path}.postings[${postingPosition}]`;
      const postingRecord = requireRecord(postingsValue[postingPosition], postingPath);
      assertExactFields(postingRecord, POSTING_FIELDS, postingPath);
      const documentId = requireLabel(postingRecord["documentId"], `${postingPath}.documentId`, "documentId");
      const chunkId = requireLabel(postingRecord["chunkId"], `${postingPath}.chunkId`, "chunkId");
      const location = chunks.get(chunkId);
      if (location === undefined) {
        throw new IndexError("INDEX_INCONSISTENT", "posting references an unknown chunk", {
          path: postingPath,
          field: "chunkId",
        });
      }
      if (location.documentId !== documentId) {
        throw new IndexError("INDEX_INCONSISTENT", "posting documentId does not match its chunk", {
          path: postingPath,
          field: "documentId",
        });
      }
      const ordinal = requireCount(postingRecord["ordinal"], `${postingPath}.ordinal`, "ordinal");
      if (ordinal !== location.ordinal) {
        throw new IndexError("INDEX_INCONSISTENT", "posting ordinal does not match its chunk", {
          path: postingPath,
          field: "ordinal",
        });
      }
      const termFrequency = requireCount(
        postingRecord["termFrequency"],
        `${postingPath}.termFrequency`,
        "termFrequency",
      );
      if (termFrequency === 0) {
        throw new IndexError("INDEX_INVALID_FIELD", 'field "termFrequency" must be at least 1', {
          path: `${postingPath}.termFrequency`,
          field: "termFrequency",
        });
      }
      const positionsValue = requireArray(postingRecord["positions"], `${postingPath}.positions`);
      if (positionsValue.length !== termFrequency) {
        throw new IndexError("INDEX_INCONSISTENT", "termFrequency does not match the positions", {
          path: postingPath,
          field: "termFrequency",
        });
      }
      const positions: number[] = [];
      let previousPosition = -1;
      for (let index = 0; index < positionsValue.length; index += 1) {
        const tokenPosition = requireCount(
          positionsValue[index],
          `${postingPath}.positions[${index}]`,
          "positions",
        );
        if (tokenPosition <= previousPosition) {
          throw new IndexError("INDEX_INCONSISTENT", "positions must be strictly ascending", {
            path: `${postingPath}.positions`,
            field: "positions",
          });
        }
        if (tokenPosition >= location.tokenCount) {
          throw new IndexError("INDEX_INCONSISTENT", "position is outside the chunk token count", {
            path: `${postingPath}.positions`,
            field: "positions",
          });
        }
        previousPosition = tokenPosition;
        positions.push(tokenPosition);
      }

      const posting: IndexPosting = Object.freeze({
        documentId,
        chunkId,
        ordinal,
        termFrequency,
        positions: Object.freeze(positions),
      });
      if (previousPosting !== null) {
        const order = comparePostings(previousPosting, posting);
        if (order === 0) {
          throw new IndexError("INDEX_DUPLICATE", "posting appears twice", {
            path: postingPath,
          });
        }
        if (order > 0) {
          throw new IndexError("INDEX_UNSORTED", "postings must be sorted by document, ordinal and chunk", {
            path: postingPath,
          });
        }
      }
      previousPosting = posting;
      documentIds.add(documentId);
      collectionFrequency += termFrequency;
      const chunkPositions = positionsByChunk.get(chunkId);
      if (chunkPositions === undefined) positionsByChunk.set(chunkId, [...positions]);
      else chunkPositions.push(...positions);
      postings.push(posting);
    }

    const documentFrequency = requireCount(
      record["documentFrequency"],
      `${path}.documentFrequency`,
      "documentFrequency",
    );
    if (documentFrequency !== documentIds.size) {
      throw new IndexError("INDEX_INCONSISTENT", "documentFrequency does not match the postings", {
        path: `${path}.documentFrequency`,
        field: "documentFrequency",
      });
    }
    const collectionValue = requireCount(
      record["collectionFrequency"],
      `${path}.collectionFrequency`,
      "collectionFrequency",
    );
    if (collectionValue !== collectionFrequency) {
      throw new IndexError("INDEX_INCONSISTENT", "collectionFrequency does not match the postings", {
        path: `${path}.collectionFrequency`,
        field: "collectionFrequency",
      });
    }

    terms.push(
      Object.freeze({
        term: termValue,
        documentFrequency,
        collectionFrequency,
        postings: Object.freeze(postings),
      }),
    );
  }

  // Every token position of a chunk must be claimed by exactly one term:
  // the postings are a partition of the chunk token stream, not just a set
  // of counts.
  for (const [chunkId, location] of chunks) {
    const collected = positionsByChunk.get(chunkId) ?? [];
    if (collected.length !== location.tokenCount) {
      throw new IndexError("INDEX_INCONSISTENT", "postings do not cover the chunk token count", {
        path: "$.index.terms",
        details: { chunkId },
      });
    }
    collected.sort(compareNumbers);
    for (let position = 0; position < collected.length; position += 1) {
      if (collected[position] !== position) {
        throw new IndexError("INDEX_INCONSISTENT", "positions do not partition the chunk token stream", {
          path: "$.index.terms",
          details: { chunkId },
        });
      }
    }
  }

  return { terms: Object.freeze(terms), postingCount: postingTotal };
}

function parseStats(value: unknown): IndexStats {
  const path = "$.index.stats";
  const record = requireRecord(value, path);
  assertExactFields(record, STATS_FIELDS, path);
  return Object.freeze({
    documentCount: requireCount(record["documentCount"], `${path}.documentCount`, "documentCount"),
    chunkCount: requireCount(record["chunkCount"], `${path}.chunkCount`, "chunkCount"),
    termCount: requireCount(record["termCount"], `${path}.termCount`, "termCount"),
    postingCount: requireCount(record["postingCount"], `${path}.postingCount`, "postingCount"),
    tokenCount: requireCount(record["tokenCount"], `${path}.tokenCount`, "tokenCount"),
  });
}

function parseIndexPayload(value: unknown): IndexPayload {
  const path = "$.index";
  const record = requireRecord(value, path);
  assertExactFields(record, PAYLOAD_FIELDS, path);

  const schema = record["schema"];
  if (schema !== INDEX_SCHEMA) {
    throw new IndexError("INDEX_INVALID_FIELD", `field "schema" must be ${JSON.stringify(INDEX_SCHEMA)}`, {
      path: `${path}.schema`,
      field: "schema",
    });
  }
  const schemaVersion = record["schemaVersion"];
  if (schemaVersion !== INDEX_SCHEMA_VERSION) {
    throw new IndexError("INDEX_INVALID_FIELD", `unsupported schemaVersion ${String(schemaVersion)}`, {
      path: `${path}.schemaVersion`,
      field: "schemaVersion",
      details: { supported: INDEX_SCHEMA_VERSION },
    });
  }
  const tokenizerVersionValue = record["tokenizerVersion"];
  if (
    typeof tokenizerVersionValue !== "string" ||
    tokenizerVersionValue.length === 0 ||
    tokenizerVersionValue.length > 64 ||
    hasControlCharacter(tokenizerVersionValue)
  ) {
    throw new IndexError("INDEX_INVALID_FIELD", 'field "tokenizerVersion" must be a short printable string', {
      path: `${path}.tokenizerVersion`,
      field: "tokenizerVersion",
    });
  }

  const parsedDocuments = parseDocuments(record["documents"]);
  const parsedTerms = parseTerms(record["terms"], parsedDocuments.chunks);
  const stats = parseStats(record["stats"]);
  if (stats.documentCount !== parsedDocuments.documents.length) {
    throw new IndexError("INDEX_INCONSISTENT", "stats.documentCount does not match documents", {
      path: `${path}.stats.documentCount`,
      field: "documentCount",
    });
  }
  if (stats.chunkCount !== parsedDocuments.chunks.size) {
    throw new IndexError("INDEX_INCONSISTENT", "stats.chunkCount does not match documents", {
      path: `${path}.stats.chunkCount`,
      field: "chunkCount",
    });
  }
  if (stats.termCount !== parsedTerms.terms.length) {
    throw new IndexError("INDEX_INCONSISTENT", "stats.termCount does not match terms", {
      path: `${path}.stats.termCount`,
      field: "termCount",
    });
  }
  if (stats.postingCount !== parsedTerms.postingCount) {
    throw new IndexError("INDEX_INCONSISTENT", "stats.postingCount does not match terms", {
      path: `${path}.stats.postingCount`,
      field: "postingCount",
    });
  }
  if (stats.tokenCount !== parsedDocuments.tokenCount) {
    throw new IndexError("INDEX_INCONSISTENT", "stats.tokenCount does not match documents", {
      path: `${path}.stats.tokenCount`,
      field: "tokenCount",
    });
  }

  return Object.freeze({
    schema: INDEX_SCHEMA,
    schemaVersion: INDEX_SCHEMA_VERSION,
    tokenizerVersion: tokenizerVersionValue,
    documents: parsedDocuments.documents,
    terms: parsedTerms.terms,
    stats,
  });
}

/**
 * Parse and fully validate a serialized index.
 *
 * Strict JSON, exact schema, sorted and cross-checked postings, limits,
 * byte-for-byte canonical form and the content-derived ID are all enforced.
 * A structurally valid but non-canonical or mis-hashed document is rejected;
 * it is never silently re-serialized.
 */
export function parseIndex(text: unknown): InvertedIndex {
  if (typeof text !== "string") {
    throw new IndexError("INDEX_INPUT_INVALID", "index text must be a string");
  }
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > INDEX_LIMITS.maxSerializedBytes) {
    limitExceeded("maxSerializedBytes", bytes);
  }
  let parsed: JsonValue;
  try {
    parsed = parseJsonStrict(text, {
      maxBytes: INDEX_LIMITS.maxSerializedBytes,
      maxDepth: INDEX_LIMITS.maxJsonDepth,
    });
  } catch (error) {
    if (error instanceof JsonError) {
      if (error.code === "JSON_TOO_LARGE" || error.code === "JSON_TOO_DEEP") {
        throw new IndexError("INDEX_LIMIT_EXCEEDED", "index exceeds a parsing limit", {
          details: { limit: error.code === "JSON_TOO_LARGE" ? "maxSerializedBytes" : "maxJsonDepth" },
        });
      }
      throw new IndexError("INDEX_MALFORMED_JSON", "index is not strict JSON", {
        details: { jsonCode: error.code },
      });
    }
    throw error;
  }

  const envelope = requireRecord(parsed, "$");
  assertExactFields(envelope, ENVELOPE_FIELDS, "$");
  const idValue = envelope["indexId"];
  if (typeof idValue !== "string" || !INDEX_ID_PATTERN.test(idValue)) {
    throw new IndexError("INDEX_INVALID_FIELD", 'field "indexId" must be sha256:<64 lowercase hex>', {
      path: "$.indexId",
      field: "indexId",
    });
  }

  const payload = parseIndexPayload(envelope["index"]);
  if (canonicalJson(parsed) !== text) {
    throw new IndexError("INDEX_NOT_CANONICAL", "index text is not canonical JSON");
  }
  const computed = `sha256:${sha256(canonicalJson(payload))}`;
  if (computed !== idValue) {
    throw new IndexError("INDEX_ID_MISMATCH", "index id does not match its content", {
      details: { expected: computed, actual: idValue },
    });
  }
  return Object.freeze({ id: idValue, ...payload });
}

/* ------------------------------------------------------------------ */
/* Verification and lookup                                             */
/* ------------------------------------------------------------------ */

/**
 * Verify an in-memory index by recomputing its ID and revalidating every
 * invariant through the canonical parser. Throws on the first failure and
 * returns the verified summary.
 */
export function verifyIndex(index: InvertedIndex): IndexVerification {
  const reparsed = parseIndex(serializeIndex(index));
  return Object.freeze({
    id: reparsed.id,
    documentCount: reparsed.stats.documentCount,
    chunkCount: reparsed.stats.chunkCount,
    termCount: reparsed.stats.termCount,
    postingCount: reparsed.stats.postingCount,
    tokenCount: reparsed.stats.tokenCount,
  });
}

/**
 * Rebuild an index from its source chunks and require byte-identical output.
 *
 * This recomputes the postings, not just the ID: any missing, extra,
 * reordered or altered posting changes the serialized bytes and fails with
 * `INDEX_REBUILD_MISMATCH`. Returns the verified rebuilt index.
 */
export function reconstructIndex(
  index: InvertedIndex,
  chunks: readonly IndexChunkInput[],
): InvertedIndex {
  const rebuilt = buildInvertedIndex({ chunks });
  const expected = serializeIndex(index);
  const actual = serializeIndex(rebuilt);
  if (rebuilt.id !== index.id || actual !== expected) {
    throw new IndexError("INDEX_REBUILD_MISMATCH", "rebuilt index differs from the stored index", {
      details: { expected: index.id, actual: rebuilt.id },
    });
  }
  return rebuilt;
}

/** Exact lookup of one normalized term; returns `null` when absent. */
export function lookupTerm(index: InvertedIndex, term: string): IndexTerm | null {
  if (typeof term !== "string") {
    throw new IndexError("INDEX_INPUT_INVALID", "term must be a string", { field: "term" });
  }
  const terms = index.terms;
  let low = 0;
  let high = terms.length - 1;
  while (low <= high) {
    const middle = low + Math.floor((high - low) / 2);
    const entry = terms[middle];
    if (entry === undefined) break;
    const order = compareStrings(entry.term, term);
    if (order === 0) return entry;
    if (order < 0) low = middle + 1;
    else high = middle - 1;
  }
  return null;
}

/**
 * Tokenize text and look up each distinct term, preserving first-emission
 * order. Query mode is the default, so prose stopwords are skipped while
 * identifier parts are kept.
 */
export function lookupText(
  index: InvertedIndex,
  text: string,
  options: TokenizeOptions = {},
): readonly TermLookup[] {
  const tokens = tokenize(text, { mode: "query", ...options });
  const seen = new Set<string>();
  const lookups: TermLookup[] = [];
  for (const token of tokens) {
    if (seen.has(token.term)) continue;
    seen.add(token.term);
    const entry = lookupTerm(index, token.term);
    lookups.push(
      Object.freeze({
        term: token.term,
        found: entry !== null,
        postings: entry === null ? EMPTY_POSTINGS : entry.postings,
      }),
    );
  }
  return Object.freeze(lookups);
}