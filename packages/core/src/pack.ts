/**
 * Deterministic token-budget packing of ranked hits.
 *
 * ## Purpose
 *
 * `packHits` turns a ranked hit list (the output of `rankIndex`) into the
 * context an agent actually receives: a subset of whole chunks whose total
 * documented token cost fits a budget. It never reorders the ranking, never
 * truncates a chunk and never returns a packed chunk without its provenance.
 *
 * ## Token accounting
 *
 * The cost of one included chunk is **content tokens plus provenance
 * overhead**, counted with the versioned tokenizer in `index` mode (every
 * emitted token counts; `query` mode would drop stopwords and undercount):
 *
 * ```text
 * TOKEN(value)   = tokenize(value, { mode: "index" }).length
 *
 * content        = TOKEN(text)
 * chunkId        = TOKEN(chunkId)
 * licence        = TOKEN(licence)
 * sourceIds      = sum(TOKEN(sourceId) for sourceId in sorted unique sourceIds)
 * separators     = PACK_SEPARATOR_TOKENS * (sourceIds.length + 1)
 * overhead       = chunkId + licence + sourceIds + separators
 * total          = content + overhead
 * ```
 *
 * The separators are one token per source ID (the delimiter before it in the
 * provenance prefix) plus one token that separates this packed record from
 * the next. The other hit fields (document ID, ordinal, score, skill, source,
 * source priority) are metadata copied from the ranked hit and cost zero
 * under this formula; the packed record exposes the breakdown so nothing is
 * estimated silently. This is an accounting contract, not a measurement of a
 * concrete renderer: the future CLI/MCP formatter must fit in it or bump
 * `PACK_VERSION` with a new formula.
 *
 * ## Selection
 *
 * Hits are visited once, in the order given, which must be the strict total
 * order produced by `rankIndex` (score desc, source priority desc, document
 * ID asc by UTF-16 code unit, ordinal asc). A chunk is included only when its
 * total cost is less than or equal to the tokens still remaining; otherwise
 * it is skipped and the walk continues. The result is therefore a
 * subsequence of the ranking: no reordering and no look-ahead. Greedy is not
 * optimal (a skipped large chunk may leave room for several smaller, lower
 * ranked ones), and that is the documented policy.
 *
 * ## Budget invariant
 *
 * Let `remaining` start at `maxTokens >= 1` and `included` be empty. A
 * chunk is included only if `cost <= remaining`, and then
 * `remaining := remaining - cost`. By induction `remaining >= 0` after every
 * step and `remaining + sum(included) = maxTokens`, so
 * `sum(included) <= maxTokens` for every input. Because `remaining` never
 * exceeds `maxTokens`, a chunk whose cost is greater than the whole budget is
 * never included, whatever its position. No partial chunk is ever emitted.
 *
 * ## Determinism
 *
 * The packer reads no locale, environment, clock or global mutable state.
 * String comparison is UTF-16 code unit order (never `localeCompare`),
 * source IDs are sorted and deduplicated before costing and output, records
 * are built with a fixed field order, and the content array order does not
 * matter. The same logical input always produces the same bytes.
 *
 * ## Limits and errors
 *
 * Budgets are integers from `PACK_LIMITS.minTokens` to
 * `PACK_LIMITS.maxTokens`, hits at most `PACK_LIMITS.maxHits`, source IDs at
 * most `PACK_LIMITS.maxSourceIds`, and every identifier, licence or text
 * bounded by `PACK_LIMITS`. Invalid input fails with a stable `PackError`
 * code; the packer never silently repairs malformed records.
 *
 * ## Limitations
 *
 * Snippet extraction, citation formatting, CLI/MCP rendering, index loading
 * and provenance resolution from the registry are later issues. Packing
 * trusts the caller's hit metadata (it validates shape and order, not that
 * the hits came from a verified index), and the overhead formula covers the
 * documented provenance prefix, not an arbitrary renderer.
 */

import type { QueryHit } from "./ranking.js";
import { TOKENIZER_LIMITS, tokenize } from "./tokenizer.js";

/* ------------------------------------------------------------------ */
/* Version, policy and limits                                          */
/* ------------------------------------------------------------------ */

/** Version of the packing algorithm and its token accounting. */
export const PACK_VERSION = "pack-v1" as const;

/** Tokens charged per separator in the provenance prefix. */
export const PACK_SEPARATOR_TOKENS = 1 as const;

/** Frozen packing policy: what the packer does and does not do. */
export const PACK_POLICY = Object.freeze({
  /** Visit hits once in the given ranking order and include what fits. */
  selection: "greedy-ranking-order",
  /** Chunks are included whole or not at all. */
  truncation: "none",
  /** Tokenizer mode used for content and provenance accounting. */
  tokenMode: "index",
  /** Tokens charged per separator. */
  separatorTokens: PACK_SEPARATOR_TOKENS,
} as const);

/** Hard limits applied to packing input. */
export const PACK_LIMITS = Object.freeze({
  /** Smallest accepted budget. */
  minTokens: 1,
  /** Largest accepted budget (matches the CLI `--max-tokens` ceiling). */
  maxTokens: 32_000,
  /** Maximum hits in one call (matches `RANKING_LIMITS.maxLimit`). */
  maxHits: 50,
  /** Maximum source IDs attributed to one chunk. */
  maxSourceIds: 64,
  /** Maximum length of an identifier, licence or source ID. */
  maxFieldLength: 512,
  /** Maximum chunk text length in UTF-16 code units. */
  maxTextLength: TOKENIZER_LIMITS.maxInputLength,
} as const);

/** Every packing error code understood by this build. */
export const PACK_ERROR_CODES = Object.freeze([
  "PACK_INPUT_INVALID",
  "PACK_BUDGET_INVALID",
  "PACK_HIT_INVALID",
  "PACK_HIT_DUPLICATE",
  "PACK_HIT_ORDER_INVALID",
  "PACK_CONTENT_INVALID",
  "PACK_CONTENT_DUPLICATE",
  "PACK_CONTENT_MISSING",
] as const);

/** Union of the stable packing error codes. */
export type PackErrorCode = (typeof PACK_ERROR_CODES)[number];

/** Primitive values allowed in error details. */
export type PackErrorDetailValue = string | number;

/** Machine-readable error details. */
export type PackErrorDetails = Readonly<Record<string, PackErrorDetailValue>>;

/** Optional location and details attached to a packing error. */
export interface PackErrorContext {
  readonly path?: string | null;
  readonly field?: string | null;
  readonly details?: PackErrorDetails;
}

/**
 * Typed error raised for rejected packing input.
 *
 * Consumers match on `code`, never on the message. Messages are
 * deterministic and carry no host path or environment data.
 */
export class PackError extends Error {
  readonly code: PackErrorCode;
  readonly path: string | null;
  readonly field: string | null;
  readonly details: PackErrorDetails;

  constructor(code: PackErrorCode, message: string, context: PackErrorContext = {}) {
    const location = context.path === undefined || context.path === null ? "" : ` at ${context.path}`;
    super(`${code}${location}: ${message}`);
    this.name = "PackError";
    this.code = code;
    this.path = context.path ?? null;
    this.field = context.field ?? null;
    this.details = Object.freeze({ ...(context.details ?? {}) });
  }
}

/** Narrow an unknown value to a `PackError`. */
export function isPackError(value: unknown): value is PackError {
  return value instanceof PackError;
}

/* ------------------------------------------------------------------ */
/* Public types                                                        */
/* ------------------------------------------------------------------ */

/**
 * Content and provenance for one chunk.
 *
 * `sourceIds` may be empty for authored content with no upstream source; a
 * licence and the chunk ID are always required. Source IDs are sorted and
 * deduplicated in the output, so their input order does not matter.
 */
export interface PackContent {
  readonly chunkId: string;
  readonly text: string;
  readonly sourceIds: readonly string[];
  /** Licence of the redistributed content (for example `MIT`). */
  readonly licence: string;
}

/** Options for `packHits`. */
export interface PackOptions {
  /** Token budget, `PACK_LIMITS.minTokens` to `PACK_LIMITS.maxTokens`. */
  readonly maxTokens: number;
  /** Content records keyed by chunk ID; every hit needs one. */
  readonly contents: readonly PackContent[];
}

/** Per-field token breakdown of the provenance overhead. */
export interface PackOverhead {
  readonly chunkId: number;
  readonly licence: number;
  readonly sourceIds: number;
  readonly separators: number;
}

/** One included chunk with its complete provenance and token breakdown. */
export interface PackedChunk {
  readonly chunkId: string;
  readonly documentId: string;
  readonly ordinal: number;
  readonly score: number;
  readonly skill: string | null;
  readonly source: string | null;
  readonly sourcePriority: number;
  /** Sorted unique source IDs attributed to the content. */
  readonly sourceIds: readonly string[];
  readonly licence: string;
  /** Tokens of the chunk text. */
  readonly contentTokens: number;
  /** Tokens of the provenance prefix and separators. */
  readonly overheadTokens: number;
  /** `contentTokens + overheadTokens`. */
  readonly totalTokens: number;
  readonly overhead: PackOverhead;
  /** The complete chunk text; never truncated. */
  readonly text: string;
}

/** Why a hit was not packed. */
export type PackSkipReason = "CHUNK_TOO_LARGE" | "BUDGET_EXHAUSTED";

/** One excluded hit and the budget state when it was considered. */
export interface PackSkipped {
  readonly chunkId: string;
  readonly totalTokens: number;
  readonly remainingTokens: number;
  readonly reason: PackSkipReason;
}

/**
 * Outcome of one packing call.
 *
 * `NO_HITS` means there was nothing to pack, `BUDGET_INSUFFICIENT` means
 * there were hits but none fit (never partial content), and `PACKED` means
 * at least one chunk was included.
 */
export type PackReason = "PACKED" | "NO_HITS" | "BUDGET_INSUFFICIENT";

/** Deterministic packed result for one hit list and budget. */
export interface PackResult {
  readonly packVersion: typeof PACK_VERSION;
  readonly maxTokens: number;
  /** Sum of `totalTokens` over `packed`; equals `maxTokens - remainingTokens`. */
  readonly usedTokens: number;
  readonly remainingTokens: number;
  readonly totalHits: number;
  readonly packedCount: number;
  readonly reason: PackReason;
  readonly packed: readonly PackedChunk[];
  readonly skipped: readonly PackSkipped[];
}

/* ------------------------------------------------------------------ */
/* Validation helpers                                                  */
/* ------------------------------------------------------------------ */

const HIT_FIELDS: ReadonlySet<string> = new Set([
  "chunkId",
  "documentId",
  "ordinal",
  "score",
  "skill",
  "source",
  "sourcePriority",
]);
const OPTION_FIELDS: ReadonlySet<string> = new Set(["maxTokens", "contents"]);
const CONTENT_FIELDS: ReadonlySet<string> = new Set(["chunkId", "text", "sourceIds", "licence"]);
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

function hasControlCharacter(value: string): boolean {
  return CONTROL.test(value);
}

function requireLabel(
  value: unknown,
  code: "PACK_HIT_INVALID" | "PACK_CONTENT_INVALID",
  path: string,
  field: string,
): string {
  if (typeof value !== "string" || value.length === 0 || value.length > PACK_LIMITS.maxFieldLength) {
    throw new PackError(
      code,
      `field ${JSON.stringify(field)} must be a string of 1-${PACK_LIMITS.maxFieldLength} characters`,
      { path, field },
    );
  }
  if (value !== value.trim() || hasControlCharacter(value)) {
    throw new PackError(
      code,
      `field ${JSON.stringify(field)} must not have surrounding whitespace or control characters`,
      { path, field },
    );
  }
  return value;
}

function requireOptionalLabel(value: unknown, path: string, field: string): string | null {
  if (value === undefined || value === null) return null;
  return requireLabel(value, "PACK_HIT_INVALID", path, field);
}

function requireOrdinal(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new PackError("PACK_HIT_INVALID", "ordinal must be a non-negative safe integer", {
      path,
      field: "ordinal",
    });
  }
  return value;
}

function requireScore(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new PackError("PACK_HIT_INVALID", "score must be a finite number", {
      path,
      field: "score",
    });
  }
  return value;
}

function requirePriority(value: unknown, path: string): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new PackError(
      "PACK_HIT_INVALID",
      "sourcePriority must be a non-negative safe integer",
      { path, field: "sourcePriority" },
    );
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* Input normalization                                                 */
/* ------------------------------------------------------------------ */

/** The same total order as ranking, repeated here to validate the input. */
function compareHitOrder(left: QueryHit, right: QueryHit): number {
  return (
    compareNumbers(right.score, left.score) ||
    compareNumbers(right.sourcePriority, left.sourcePriority) ||
    compareStrings(left.documentId, right.documentId) ||
    compareNumbers(left.ordinal, right.ordinal)
  );
}

function normalizeHits(value: unknown): readonly QueryHit[] {
  if (!Array.isArray(value)) {
    throw new PackError("PACK_INPUT_INVALID", "hits must be an array", { field: "hits" });
  }
  if (value.length > PACK_LIMITS.maxHits) {
    throw new PackError("PACK_INPUT_INVALID", `hits must contain at most ${PACK_LIMITS.maxHits} entries`, {
      field: "hits",
      details: { count: value.length, max: PACK_LIMITS.maxHits },
    });
  }
  const hits: QueryHit[] = [];
  const seen = new Map<string, number>();
  for (let position = 0; position < value.length; position += 1) {
    const path = `hits[${position}]`;
    const record = value[position];
    if (!isPlainObject(record)) {
      throw new PackError("PACK_HIT_INVALID", "hit must be a plain object", { path });
    }
    for (const key of Object.keys(record).sort(compareStrings)) {
      if (!HIT_FIELDS.has(key)) {
        throw new PackError("PACK_HIT_INVALID", `unknown hit field ${JSON.stringify(key)}`, {
          path,
          field: key,
        });
      }
    }
    for (const field of ["chunkId", "documentId", "ordinal", "score"]) {
      if (!Object.hasOwn(record, field)) {
        throw new PackError("PACK_HIT_INVALID", `${field} is required`, { path, field });
      }
    }
    const chunkId = requireLabel(record["chunkId"], "PACK_HIT_INVALID", path, "chunkId");
    const first = seen.get(chunkId);
    if (first !== undefined) {
      throw new PackError("PACK_HIT_DUPLICATE", "chunk appears twice in hits", {
        path,
        field: "chunkId",
        details: { chunkId, first, second: position },
      });
    }
    seen.set(chunkId, position);
    const documentId = requireLabel(record["documentId"], "PACK_HIT_INVALID", path, "documentId");
    const ordinal = requireOrdinal(record["ordinal"], path);
    const score = requireScore(record["score"], path);
    const skill = requireOptionalLabel(record["skill"], path, "skill");
    const source = requireOptionalLabel(record["source"], path, "source");
    const sourcePriority = requirePriority(record["sourcePriority"], path);
    hits.push(Object.freeze({ chunkId, documentId, ordinal, score, skill, source, sourcePriority }));
  }
  for (let position = 1; position < hits.length; position += 1) {
    const previous = hits[position - 1];
    const current = hits[position];
    if (previous === undefined || current === undefined) continue;
    if (compareHitOrder(previous, current) >= 0) {
      throw new PackError(
        "PACK_HIT_ORDER_INVALID",
        "hits must be in strict ranking order (score desc, source priority desc, document ID asc, ordinal asc)",
        {
          path: `hits[${position}]`,
          details: { position, previous: previous.chunkId, next: current.chunkId },
        },
      );
    }
  }
  return Object.freeze(hits);
}

interface NormalizedContent {
  readonly chunkId: string;
  readonly text: string;
  readonly sourceIds: readonly string[];
  readonly licence: string;
}

function normalizeContents(value: unknown): ReadonlyMap<string, NormalizedContent> {
  if (!Array.isArray(value)) {
    throw new PackError("PACK_INPUT_INVALID", "contents must be an array", { field: "contents" });
  }
  const contents = new Map<string, NormalizedContent>();
  for (let position = 0; position < value.length; position += 1) {
    const path = `contents[${position}]`;
    const record = value[position];
    if (!isPlainObject(record)) {
      throw new PackError("PACK_CONTENT_INVALID", "content record must be a plain object", { path });
    }
    for (const key of Object.keys(record).sort(compareStrings)) {
      if (!CONTENT_FIELDS.has(key)) {
        throw new PackError("PACK_CONTENT_INVALID", `unknown content field ${JSON.stringify(key)}`, {
          path,
          field: key,
        });
      }
    }
    for (const field of ["chunkId", "text", "sourceIds", "licence"]) {
      if (!Object.hasOwn(record, field)) {
        throw new PackError("PACK_CONTENT_INVALID", `${field} is required`, { path, field });
      }
    }
    const chunkId = requireLabel(record["chunkId"], "PACK_CONTENT_INVALID", path, "chunkId");
    if (contents.has(chunkId)) {
      throw new PackError("PACK_CONTENT_DUPLICATE", "content appears twice for one chunk", {
        path,
        field: "chunkId",
        details: { chunkId },
      });
    }
    const text = record["text"];
    if (typeof text !== "string") {
      throw new PackError("PACK_CONTENT_INVALID", "text must be a string", { path, field: "text" });
    }
    if (text.length > PACK_LIMITS.maxTextLength) {
      throw new PackError("PACK_CONTENT_INVALID", "text exceeds the supported length", {
        path,
        field: "text",
        details: { length: text.length, max: PACK_LIMITS.maxTextLength },
      });
    }
    const rawSourceIds = record["sourceIds"];
    if (!Array.isArray(rawSourceIds)) {
      throw new PackError("PACK_CONTENT_INVALID", "sourceIds must be an array", {
        path,
        field: "sourceIds",
      });
    }
    if (rawSourceIds.length > PACK_LIMITS.maxSourceIds) {
      throw new PackError("PACK_CONTENT_INVALID", `sourceIds must contain at most ${PACK_LIMITS.maxSourceIds} entries`, {
        path,
        field: "sourceIds",
        details: { count: rawSourceIds.length, max: PACK_LIMITS.maxSourceIds },
      });
    }
    const sourceIds: string[] = [];
    const seenSources = new Set<string>();
    for (let sourcePosition = 0; sourcePosition < rawSourceIds.length; sourcePosition += 1) {
      const sourceId = requireLabel(
        rawSourceIds[sourcePosition],
        "PACK_CONTENT_INVALID",
        path,
        `sourceIds[${sourcePosition}]`,
      );
      if (seenSources.has(sourceId)) {
        throw new PackError("PACK_CONTENT_INVALID", "sourceIds must be unique", {
          path,
          field: "sourceIds",
          details: { sourceId },
        });
      }
      seenSources.add(sourceId);
      sourceIds.push(sourceId);
    }
    sourceIds.sort(compareStrings);
    const licence = requireLabel(record["licence"], "PACK_CONTENT_INVALID", path, "licence");
    contents.set(
      chunkId,
      Object.freeze({ chunkId, text, sourceIds: Object.freeze(sourceIds), licence }),
    );
  }
  return contents;
}

function requireBudget(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < PACK_LIMITS.minTokens ||
    value > PACK_LIMITS.maxTokens
  ) {
    throw new PackError(
      "PACK_BUDGET_INVALID",
      `maxTokens must be an integer between ${PACK_LIMITS.minTokens} and ${PACK_LIMITS.maxTokens}`,
      {
        field: "maxTokens",
        details: {
          received: typeof value === "number" ? String(value) : typeof value,
          min: PACK_LIMITS.minTokens,
          max: PACK_LIMITS.maxTokens,
        },
      },
    );
  }
  return value;
}

interface NormalizedOptions {
  readonly maxTokens: number;
  readonly contents: ReadonlyMap<string, NormalizedContent>;
}

function normalizeOptions(value: unknown): NormalizedOptions {
  if (!isPlainObject(value)) {
    throw new PackError("PACK_INPUT_INVALID", "options must be a plain object");
  }
  for (const key of Object.keys(value).sort(compareStrings)) {
    if (!OPTION_FIELDS.has(key)) {
      throw new PackError("PACK_INPUT_INVALID", `unknown option ${JSON.stringify(key)}`, {
        field: key,
      });
    }
  }
  if (!Object.hasOwn(value, "maxTokens")) {
    throw new PackError("PACK_BUDGET_INVALID", "maxTokens is required", { field: "maxTokens" });
  }
  const maxTokens = requireBudget(value["maxTokens"]);
  if (!Object.hasOwn(value, "contents")) {
    throw new PackError("PACK_INPUT_INVALID", "contents is required", { field: "contents" });
  }
  const contents = normalizeContents(value["contents"]);
  return Object.freeze({ maxTokens, contents });
}

/* ------------------------------------------------------------------ */
/* Cost and packing                                                    */
/* ------------------------------------------------------------------ */

interface Cost {
  readonly contentTokens: number;
  readonly overheadTokens: number;
  readonly totalTokens: number;
  readonly overhead: PackOverhead;
}

function tokenCount(value: string): number {
  return tokenize(value, { mode: PACK_POLICY.tokenMode }).length;
}

/**
 * The documented cost formula. Every term is exposed in the packed record so
 * a consumer can recompute it; no term is estimated.
 */
function computeCost(content: NormalizedContent): Cost {
  const contentTokens = tokenCount(content.text);
  const chunkId = tokenCount(content.chunkId);
  const licence = tokenCount(content.licence);
  let sourceIds = 0;
  for (const sourceId of content.sourceIds) sourceIds += tokenCount(sourceId);
  const separators = PACK_SEPARATOR_TOKENS * (content.sourceIds.length + 1);
  const overheadTokens = chunkId + licence + sourceIds + separators;
  return Object.freeze({
    contentTokens,
    overheadTokens,
    totalTokens: contentTokens + overheadTokens,
    overhead: Object.freeze({ chunkId, licence, sourceIds, separators }),
  });
}

/**
 * Pack ranked hits into a token budget.
 *
 * `hits` must be the strict total order produced by `rankIndex` and every
 * hit needs one content record with the same chunk ID. The result is a
 * subsequence of `hits`: chunks are included whole or skipped, and the sum of
 * `totalTokens` over `packed` never exceeds `maxTokens`.
 */
export function packHits(hits: readonly QueryHit[], options: PackOptions): PackResult {
  const ranked = normalizeHits(hits);
  const settings = normalizeOptions(options);
  for (const hit of ranked) {
    if (!settings.contents.has(hit.chunkId)) {
      throw new PackError("PACK_CONTENT_MISSING", "every hit needs a content record", {
        field: "contents",
        details: { chunkId: hit.chunkId },
      });
    }
  }

  const packed: PackedChunk[] = [];
  const skipped: PackSkipped[] = [];
  let remainingTokens = settings.maxTokens;
  for (const hit of ranked) {
    const content = settings.contents.get(hit.chunkId);
    if (content === undefined) continue;
    const cost = computeCost(content);
    if (cost.totalTokens <= remainingTokens) {
      packed.push(
        Object.freeze({
          chunkId: hit.chunkId,
          documentId: hit.documentId,
          ordinal: hit.ordinal,
          score: hit.score,
          skill: hit.skill,
          source: hit.source,
          sourcePriority: hit.sourcePriority,
          sourceIds: content.sourceIds,
          licence: content.licence,
          contentTokens: cost.contentTokens,
          overheadTokens: cost.overheadTokens,
          totalTokens: cost.totalTokens,
          overhead: cost.overhead,
          text: content.text,
        }),
      );
      remainingTokens -= cost.totalTokens;
    } else {
      skipped.push(
        Object.freeze({
          chunkId: hit.chunkId,
          totalTokens: cost.totalTokens,
          remainingTokens,
          reason: cost.totalTokens > settings.maxTokens ? "CHUNK_TOO_LARGE" : "BUDGET_EXHAUSTED",
        }),
      );
    }
  }

  const usedTokens = settings.maxTokens - remainingTokens;
  const reason: PackReason =
    ranked.length === 0 ? "NO_HITS" : packed.length === 0 ? "BUDGET_INSUFFICIENT" : "PACKED";
  return Object.freeze({
    packVersion: PACK_VERSION,
    maxTokens: settings.maxTokens,
    usedTokens,
    remainingTokens,
    totalHits: ranked.length,
    packedCount: packed.length,
    reason,
    packed: Object.freeze(packed),
    skipped: Object.freeze(skipped),
  });
}
