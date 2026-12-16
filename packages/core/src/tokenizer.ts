/**
 * Deterministic, locale-independent tokenizer for code-aware lexical search.
 *
 * ## Contract
 *
 * `tokenize` is pure: it reads no environment variable, no locale, no clock
 * and no global mutable state. The same input always produces the same token
 * records on any process, host and locale.
 *
 * ## Normalization
 *
 * Every segment is normalized with **NFKC** (compatibility decomposition
 * followed by canonical composition), then lowercased, then NFKC again.
 *
 * NFKC is the documented choice because it folds the compatibility variants
 * that appear when documentation is copied: full-width forms (`Ａ` → `A`,
 * `ｕｓｅ` → `use`), ligatures (`ﬁ` → `fi`), circled or superscript digits
 * (`①` → `1`, `²` → `2`) and half-width CJK punctuation. NFC would leave
 * those distinct, so the same API name pasted from rich text would not match
 * its ASCII spelling. NFKC is lossy by design: it is a retrieval
 * normalization, not an identity, and it never changes case. NFD is
 * rejected because it introduces combining marks and splits words. The
 * second NFKC pass recomposes sequences produced by case mapping.
 *
 * ## Case mapping
 *
 * Only `String.prototype.toLowerCase` is used, never `toLocaleLowerCase`:
 * the Unicode default (root) mapping cannot be changed by `LANG`, `LC_ALL`
 * or a Turkish locale. U+0049 `I` becomes `i`; U+0130 `İ` becomes
 * `i` + U+0307 (there is no locale-specific dotless mapping); U+0131 `ı`
 * stays `ı`. Diacritics and combining marks are preserved: there is no
 * accent folding and no stemming.
 *
 * ## Segmentation and identifier splitting
 *
 * Text is split into maximal letter/digit/mark segments. Two segments form
 * one compound only when exactly one `_` or `-` separates them; every other
 * character (whitespace, `/`, `.`, `:`, `@`, `$`, quotes, ...) ends a
 * compound. Each segment is split on case and digit boundaries:
 *
 * - lower or letter → Upper (`useFetch` → `use` + `fetch`);
 * - acronym followed by a capitalized word (`XMLHttpRequest` →
 *   `XML` + `Http` + `Request`);
 * - letter ↔ digit (`Node22` → `Node` + `22`).
 *
 * Every part is emitted as a token and, for a split or compound unit, the
 * concatenation of the parts is emitted too. So `useFetch`, `use-fetch` and
 * `use_fetch` share the terms `use`, `fetch` and `usefetch`. The original
 * surface form is never lost: each token records it in `original` together
 * with the `start`/`end` UTF-16 offsets into the input. It is not emitted as
 * an extra term unless it is itself a single normalized word.
 *
 * Scripts without case or spaces (for example Han) are not word-segmented:
 * a run becomes one term, truncated at the limit. This is a documented
 * limitation, not locale behavior.
 *
 * ## Stopwords
 *
 * `ENGLISH_STOPWORDS` is a fixed, sorted, ASCII-only English list, versioned
 * with `TOKENIZER_VERSION`. It is applied only when `mode` is `query`, and
 * only to `word` tokens: a standalone prose term. Identifier parts,
 * compounds and single words inside a compound are never filtered, so
 * `the-fetch` keeps `the`. Indexing keeps every token so the postings stay
 * complete; ranking decides what to ignore.
 */

/** Version of the tokenization algorithm, stopword list included. */
export const TOKENIZER_VERSION = "1" as const;

/** Hard limits applied to tokenizer input and output. */
export const TOKENIZER_LIMITS = Object.freeze({
  /** Maximum term length in Unicode code points. Longer terms are truncated. */
  maxTokenLength: 128,
  /** Maximum input length in UTF-16 code units. */
  maxInputLength: 1_048_576,
});

/** Every tokenizer error code understood by this build. */
export const TOKENIZER_ERROR_CODES = Object.freeze([
  "TOKENIZER_INPUT_INVALID",
  "TOKENIZER_INPUT_TOO_LARGE",
] as const);

/** Union of the stable tokenizer error codes. */
export type TokenizerErrorCode = (typeof TOKENIZER_ERROR_CODES)[number];

/** Machine-readable error details. */
export type TokenizerErrorDetails = Readonly<Record<string, string | number>>;

/**
 * Typed error raised for rejected tokenizer input.
 *
 * Consumers match on `code`, never on the message. Messages are deterministic
 * and contain no host path or environment data.
 */
export class TokenizerError extends Error {
  readonly code: TokenizerErrorCode;
  readonly details: TokenizerErrorDetails;

  constructor(code: TokenizerErrorCode, message: string, details: TokenizerErrorDetails = {}) {
    super(`${code}: ${message}`);
    this.name = "TokenizerError";
    this.code = code;
    this.details = Object.freeze({ ...details });
  }
}

/** Narrow an unknown value to a `TokenizerError`. */
export function isTokenizerError(value: unknown): value is TokenizerError {
  return value instanceof TokenizerError;
}

/** How a term was produced. */
export type TokenKind = "word" | "part" | "compound";

/**
 * One emitted term.
 *
 * Several tokens can share one source unit: the parts of an identifier and
 * its joined form all carry the same `original` and offsets. `start` and
 * `end` are UTF-16 offsets into the input string, so `original` is exactly
 * `input.slice(start, end)`.
 */
export interface Token {
  /** Normalized, lowercase searchable term. */
  readonly term: string;
  readonly kind: TokenKind;
  /** Exact input substring the term derives from, before normalization. */
  readonly original: string;
  /** UTF-16 start offset of `original` in the input. */
  readonly start: number;
  /** UTF-16 end offset (exclusive) of `original` in the input. */
  readonly end: number;
}

/** Tokenization mode. */
export type TokenizeMode = "index" | "query";

/** Options for `tokenize`. */
export interface TokenizeOptions {
  /**
   * `index` (default) keeps every token. `query` additionally drops
   * standalone prose stopwords; identifier parts are never dropped.
   */
  readonly mode?: TokenizeMode;
}

/**
 * Fixed English stopword list, sorted by UTF-16 code unit.
 *
 * It is ASCII-only and lowercase, so it has no locale or normalization
 * dependency. It is English on purpose: the corpus is English, and a
 * language-specific stemmer or analyzer is out of scope (DEC-007). Being
 * frozen and versioned with `TOKENIZER_VERSION`, it can only change with a
 * documented tokenizer version bump.
 */
const STOPWORD_SOURCE: readonly string[] = [
  "a", "about", "above", "after", "again", "against", "all", "also", "am",
  "an", "and", "any", "are", "as", "at", "be", "because", "been", "before",
  "being", "below", "between", "both", "but", "by", "can", "could", "did",
  "do", "does", "doing", "down", "during", "each", "few", "for", "from",
  "further", "had", "has", "have", "having", "he", "her", "here", "hers",
  "him", "his", "how", "i", "if", "in", "into", "is", "it", "its", "just",
  "me", "more", "most", "my", "no", "nor", "not", "now", "of", "off", "on",
  "once", "only", "or", "other", "our", "out", "over", "own", "same", "she",
  "should", "so", "some", "such", "than", "that", "the", "their", "them",
  "then", "there", "these", "they", "this", "those", "through", "to", "too",
  "under", "until", "up", "very", "was", "we", "were", "what", "when",
  "where", "which", "while", "who", "whom", "why", "will", "with", "would",
  "you", "your",
];

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** The frozen stopword list used by `query` mode. */
export const ENGLISH_STOPWORDS: readonly string[] = Object.freeze(
  [...STOPWORD_SOURCE].sort(compareStrings),
);

/**
 * True when a normalized term belongs to the fixed English stopword list.
 *
 * Binary search over the frozen sorted array: the module keeps no mutable
 * lookup state.
 */
export function isStopword(term: string): boolean {
  let low = 0;
  let high = ENGLISH_STOPWORDS.length - 1;
  while (low <= high) {
    const middle = low + Math.floor((high - low) / 2);
    const word = ENGLISH_STOPWORDS[middle];
    if (word === undefined) return false;
    if (word === term) return true;
    if (word < term) low = middle + 1;
    else high = middle - 1;
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* Character classification and segmentation                           */
/* ------------------------------------------------------------------ */

const ALNUM = /[\p{L}\p{N}\p{M}]/u;
const UPPER = /[\p{Lu}\p{Lt}]/u;
const LOWER = /[\p{Ll}]/u;
const MARK = /[\p{M}]/u;
const NUMBER = /[\p{N}]/u;
const JOINER_CODES: ReadonlySet<number> = new Set([0x5f, 0x2d]); // _ -

type CharClass = "upper" | "lower" | "number" | "mark" | "other";

/** ASCII letters and digits: the common case, checked without a regex. */
function isAsciiAlnum(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a)
  );
}

function classify(character: string): CharClass {
  const code = character.codePointAt(0) ?? 0;
  if (code < 128) {
    if (code >= 0x41 && code <= 0x5a) return "upper";
    if (code >= 0x61 && code <= 0x7a) return "lower";
    if (code >= 0x30 && code <= 0x39) return "number";
    return "other";
  }
  if (MARK.test(character)) return "mark";
  if (UPPER.test(character)) return "upper";
  if (LOWER.test(character)) return "lower";
  if (NUMBER.test(character)) return "number";
  return "other";
}

interface Span {
  readonly start: number;
  readonly end: number;
}

interface Cluster {
  readonly span: Span;
  readonly cls: CharClass;
}

/** Maximal letter/digit/mark runs, with UTF-16 offsets. */
function collectSegments(text: string): Span[] {
  const segments: Span[] = [];
  let start = -1;
  let end = -1;
  let index = 0;
  while (index < text.length) {
    const code = text.codePointAt(index) ?? 0;
    const width = code > 0xffff ? 2 : 1;
    const alnum = code < 128 ? isAsciiAlnum(code) : ALNUM.test(String.fromCodePoint(code));
    if (alnum) {
      if (start === -1) start = index;
      end = index + width;
    } else if (start !== -1) {
      segments.push({ start, end });
      start = -1;
      end = -1;
    }
    index += width;
  }
  if (start !== -1) segments.push({ start, end });
  return segments;
}

/**
 * Group segments into compounds. Consecutive segments join only when exactly
 * one `_` or `-` separates them; a repeated joiner, another character or a
 * larger gap starts a new compound.
 */
function groupCompounds(text: string, segments: readonly Span[]): Span[][] {
  const compounds: Span[][] = [];
  let current: Span[] = [];
  for (const segment of segments) {
    const previous = current[current.length - 1];
    if (previous !== undefined) {
      const gap = segment.start - previous.end;
      const joiner = gap === 1 ? text.charCodeAt(previous.end) : -1;
      if (!JOINER_CODES.has(joiner)) {
        compounds.push(current);
        current = [];
      }
    }
    current.push(segment);
  }
  if (current.length > 0) compounds.push(current);
  return compounds;
}

function isBoundary(previous: CharClass, current: CharClass, next: CharClass | null): boolean {
  const previousLetter = previous === "upper" || previous === "lower" || previous === "other";
  const currentLetter = current === "upper" || current === "lower" || current === "other";
  if (previous === "lower" && current === "upper") return true;
  if (previous === "other" && current === "upper") return true;
  // The last capital of an acronym starts the following capitalized word:
  // XMLHttpRequest -> XML | Http | Request.
  if (previous === "upper" && current === "upper" && next === "lower") return true;
  if (previousLetter && current === "number") return true;
  if (previous === "number" && currentLetter) return true;
  return false;
}

/** Split one segment on case and digit boundaries. Marks stay attached. */
function splitSegment(text: string, span: Span): Span[] {
  const clusters: Cluster[] = [];
  let index = span.start;
  while (index < span.end) {
    const codePoint = text.codePointAt(index) ?? 0;
    const width = codePoint > 0xffff ? 2 : 1;
    const character = text.slice(index, index + width);
    const cls = classify(character);
    const end = index + width;
    const last = clusters[clusters.length - 1];
    if (cls === "mark" && last !== undefined) {
      clusters[clusters.length - 1] = { span: { start: last.span.start, end }, cls: last.cls };
    } else {
      clusters.push({ span: { start: index, end }, cls });
    }
    index = end;
  }

  const parts: Span[] = [];
  let partStart = span.start;
  for (let position = 1; position < clusters.length; position += 1) {
    const previous = clusters[position - 1];
    const current = clusters[position];
    const next = clusters[position + 1];
    if (previous === undefined || current === undefined) continue;
    if (isBoundary(previous.cls, current.cls, next?.cls ?? null)) {
      parts.push({ start: partStart, end: current.span.start });
      partStart = current.span.start;
    }
  }
  parts.push({ start: partStart, end: span.end });
  return parts.filter((part) => part.end > part.start);
}

/* ------------------------------------------------------------------ */
/* Normalization and emission                                          */
/* ------------------------------------------------------------------ */

function truncateCodePoints(value: string, max: number): string {
  // UTF-16 length is never smaller than the code point count.
  if (value.length <= max) return value;
  return Array.from(value).slice(0, max).join("");
}

/**
 * NFKC → lowercase → NFKC, truncated to the term limit. The default Unicode
 * case mapping is locale-independent; `toLocaleLowerCase` is never used.
 */
function normalizePart(raw: string): string {
  const folded = raw.normalize("NFKC").toLowerCase().normalize("NFKC");
  return truncateCodePoints(folded, TOKENIZER_LIMITS.maxTokenLength);
}

function makeToken(
  term: string,
  kind: TokenKind,
  original: string,
  start: number,
  end: number,
): Token {
  return Object.freeze({ term, kind, original, start, end });
}

function emitCompound(tokens: Token[], text: string, compound: readonly Span[]): void {
  const first = compound[0];
  const last = compound[compound.length - 1];
  if (first === undefined || last === undefined) return;
  const original = text.slice(first.start, last.end);

  const parts: string[] = [];
  for (const segment of compound) {
    for (const part of splitSegment(text, segment)) {
      const term = normalizePart(text.slice(part.start, part.end));
      if (term.length > 0) parts.push(term);
    }
  }
  if (parts.length === 0) return;

  if (compound.length === 1 && parts.length === 1) {
    const term = parts[0];
    if (term === undefined) return;
    tokens.push(makeToken(term, "word", original, first.start, last.end));
    return;
  }
  for (const part of parts) {
    tokens.push(makeToken(part, "part", original, first.start, last.end));
  }
  // Marks can be split across parts ("a" + "\u0301b"); re-normalize so the
  // joined term composes exactly like the same text written contiguously.
  const joined = truncateCodePoints(
    parts.join("").normalize("NFKC"),
    TOKENIZER_LIMITS.maxTokenLength,
  );
  if (joined.length > 0) {
    tokens.push(makeToken(joined, "compound", original, first.start, last.end));
  }
}

function assertOptions(options: TokenizeOptions): TokenizeMode {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new TokenizerError("TOKENIZER_INPUT_INVALID", "options must be an object");
  }
  for (const key of Object.keys(options)) {
    if (key !== "mode") {
      throw new TokenizerError("TOKENIZER_INPUT_INVALID", `unknown option ${JSON.stringify(key)}`, {
        field: key,
      });
    }
  }
  const mode = options.mode ?? "index";
  if (mode !== "index" && mode !== "query") {
    throw new TokenizerError("TOKENIZER_INPUT_INVALID", 'mode must be "index" or "query"', {
      field: "mode",
    });
  }
  return mode;
}

/**
 * Tokenize text deterministically.
 *
 * Returns frozen token records in emission order: for each source unit, its
 * parts in text order and then the joined compound. Offsets index the
 * original input. In `query` mode, standalone prose stopwords are dropped;
 * identifier parts are always kept.
 */
export function tokenize(text: string, options: TokenizeOptions = {}): readonly Token[] {
  if (typeof text !== "string") {
    throw new TokenizerError("TOKENIZER_INPUT_INVALID", "text must be a string", {
      received: typeof text,
    });
  }
  if (text.length > TOKENIZER_LIMITS.maxInputLength) {
    throw new TokenizerError("TOKENIZER_INPUT_TOO_LARGE", "text exceeds the supported size limit", {
      length: text.length,
      max: TOKENIZER_LIMITS.maxInputLength,
    });
  }
  const mode = assertOptions(options);
  const tokens: Token[] = [];
  for (const compound of groupCompounds(text, collectSegments(text))) {
    emitCompound(tokens, text, compound);
  }
  const kept =
    mode === "query"
      ? tokens.filter((token) => token.kind !== "word" || !isStopword(token.term))
      : tokens;
  return Object.freeze(kept);
}