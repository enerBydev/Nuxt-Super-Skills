/**
 * Strict, pure parser for the MVP search query grammar.
 *
 * ## Grammar (MVP)
 *
 * ```text
 * query       := piece*
 * piece       := field-filter | free-text
 * field-filter:= ("skill" | "source") ":" value
 * value       := 1..N non-whitespace characters
 * ```
 *
 * Free text is tokenized with the versioned tokenizer in `query` mode, so
 * stopwords are dropped and `useFetch`, `use-fetch` and `use_fetch` all
 * produce the same terms. Terms are deduplicated keeping the first
 * occurrence; the grammar is a bag of terms, not a boolean expression.
 *
 * `skill:` and `source:` are the only field filters. They mirror the
 * `--skill` / `--source` CLI flags and the `skill` / `source` MCP tool
 * inputs. Each may appear at most once; a repeated field is an error rather
 * than an implicit union or intersection.
 *
 * Not in the MVP grammar, and rejected instead of silently degraded:
 * quoted phrases (`"`), negation or required prefixes (`-`, `+`, `!`)
 * and unknown `name:` operators. A URL scheme (`https://...`) and a
 * Windows drive path (`C:\...`) are recognized as free text so ordinary
 * pasted text still parses. Parentheses, commas and other punctuation are
 * ordinary separators.
 *
 * ## Purity and determinism
 *
 * `parseQuery` reads no environment variable, locale, clock or global
 * mutable state. It never lowercases with a locale-sensitive function: field
 * names are matched exactly as written in lowercase, and terms are
 * normalized by the tokenizer's Unicode-default mapping.
 *
 * ## Limits
 *
 * The query is limited to 512 Unicode code points (the documented API
 * limit). The limit is measured in code points, not UTF-16 code units, so an
 * astral query of 512 code points is accepted even though it is 1024 code
 * units long.
 */

import { tokenize } from "./tokenizer.js";

/** Hard limits applied to query text. */
export const QUERY_LIMITS = Object.freeze({
  /** Maximum query length in Unicode code points (API section 5.4). */
  maxCodePoints: 512,
});

/** Every query error code understood by this build. */
export const QUERY_ERROR_CODES = Object.freeze([
  "QUERY_INPUT_INVALID",
  "QUERY_TOO_LONG",
  "QUERY_SYNTAX",
  "QUERY_UNKNOWN_FIELD",
  "QUERY_DUPLICATE_FILTER",
  "QUERY_FORBIDDEN_KEY",
  "QUERY_UNSUPPORTED_OPERATOR",
] as const);

/** Union of the stable query error codes. */
export type QueryErrorCode = (typeof QUERY_ERROR_CODES)[number];

/** Primitive values allowed in error details. */
export type QueryErrorDetailValue = string | number;

/** Machine-readable error details. */
export type QueryErrorDetails = Readonly<Record<string, QueryErrorDetailValue>>;

/** Optional location and details attached to a query error. */
export interface QueryErrorContext {
  readonly field?: string | null;
  readonly details?: QueryErrorDetails;
}

/**
 * Typed error raised for rejected query input.
 *
 * Consumers match on `code`, never on the message. Messages are
 * deterministic and carry no host path or environment data.
 */
export class QueryError extends Error {
  readonly code: QueryErrorCode;
  readonly field: string | null;
  readonly details: QueryErrorDetails;

  constructor(code: QueryErrorCode, message: string, context: QueryErrorContext = {}) {
    const location = context.field === undefined || context.field === null ? "" : ` (${context.field})`;
    super(`${code}${location}: ${message}`);
    this.name = "QueryError";
    this.code = code;
    this.field = context.field ?? null;
    this.details = Object.freeze({ ...(context.details ?? {}) });
  }
}

/** Narrow an unknown value to a `QueryError`. */
export function isQueryError(value: unknown): value is QueryError {
  return value instanceof QueryError;
}

/**
 * Documented exit code for each query error (API section 2).
 *
 * Every query failure is a usage error: exit code 2. The table is explicit
 * and frozen so the CLI never guesses.
 */
export const QUERY_ERROR_EXIT_CODES: Readonly<Record<QueryErrorCode, 2>> = Object.freeze({
  QUERY_INPUT_INVALID: 2,
  QUERY_TOO_LONG: 2,
  QUERY_SYNTAX: 2,
  QUERY_UNKNOWN_FIELD: 2,
  QUERY_DUPLICATE_FILTER: 2,
  QUERY_FORBIDDEN_KEY: 2,
  QUERY_UNSUPPORTED_OPERATOR: 2,
});

/** Exit code for a query failure: the mapped code, or 1 for an unknown error. */
export function queryExitCode(error: unknown): number {
  if (error instanceof QueryError) return QUERY_ERROR_EXIT_CODES[error.code];
  return 1;
}

/** Structured filters extracted from a query. */
export interface QueryFilters {
  readonly skill: string | null;
  readonly source: string | null;
}

/** Parsed query: original text, normalized terms and filters. */
export interface ParsedQuery {
  readonly text: string;
  /** Deduplicated normalized terms, in first-emission order. */
  readonly terms: readonly string[];
  readonly filters: QueryFilters;
}

const FIELD_NAMES: ReadonlySet<string> = new Set(["skill", "source"]);
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "prototype", "constructor"]);
const OPERATOR_PREFIX = /^([A-Za-z][A-Za-z0-9_-]*):(.*)$/s;
const WHITESPACE = /\s/u;
const CONTROL = /\p{Cc}/u;

/**
 * Length in Unicode code points. UTF-16 length would count an astral
 * character twice and reject a valid query below the documented limit.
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

function isForbiddenKey(value: string): boolean {
  return FORBIDDEN_KEYS.has(value);
}

/** Split on Unicode whitespace, keeping each piece's UTF-16 offset. */
function splitPieces(text: string): { readonly value: string; readonly start: number }[] {
  const pieces: { value: string; start: number }[] = [];
  let start = -1;
  let index = 0;
  while (index < text.length) {
    const code = text.codePointAt(index) ?? 0;
    const width = code > 0xffff ? 2 : 1;
    const character = text.slice(index, index + width);
    const space = WHITESPACE.test(character);
    if (!space && start === -1) start = index;
    if (space && start !== -1) {
      pieces.push({ value: text.slice(start, index), start });
      start = -1;
    }
    index += width;
  }
  if (start !== -1) pieces.push({ value: text.slice(start), start });
  return pieces;
}

function validateFilterValue(field: string, value: string): string {
  if (value.length === 0) {
    throw new QueryError("QUERY_SYNTAX", "a field filter needs a value", { field });
  }
  if (isForbiddenKey(value)) {
    throw new QueryError("QUERY_FORBIDDEN_KEY", `${JSON.stringify(value)} is a reserved key`, {
      field,
      details: { key: value },
    });
  }
  if (value.includes(":")) {
    throw new QueryError("QUERY_SYNTAX", "a field value must not contain ':'", { field });
  }
  for (const character of value) {
    if (CONTROL.test(character)) {
      throw new QueryError("QUERY_SYNTAX", "a field value must not contain control characters", {
        field,
      });
    }
  }
  return value;
}

/**
 * Parse a query string into terms and filters.
 *
 * An empty or whitespace-only query is valid and parses to no terms and no
 * filters; ranking turns it into an empty result. Malformed operators,
 * forbidden keys, duplicates and over-long input throw `QueryError`.
 */
export function parseQuery(text: string): ParsedQuery {
  if (typeof text !== "string") {
    throw new QueryError("QUERY_INPUT_INVALID", "query must be a string", {
      details: { received: typeof text },
    });
  }
  const length = codePointLength(text);
  if (length > QUERY_LIMITS.maxCodePoints) {
    throw new QueryError("QUERY_TOO_LONG", "query exceeds the supported length", {
      details: { length, max: QUERY_LIMITS.maxCodePoints },
    });
  }
  for (const character of text) {
    if (CONTROL.test(character) && character !== "\t" && character !== "\n" && character !== "\r") {
      throw new QueryError("QUERY_SYNTAX", "query must not contain control characters");
    }
  }

  const terms: string[] = [];
  const seen = new Set<string>();
  const filters: { skill: string | null; source: string | null } = { skill: null, source: null };

  for (const piece of splitPieces(text)) {
    const value = piece.value;
    if (value.includes('"')) {
      throw new QueryError("QUERY_UNSUPPORTED_OPERATOR", "quoted phrases are not supported", {
        details: { operator: '"' },
      });
    }
    const first = value.codePointAt(0) ?? 0;
    if (first === 0x2d || first === 0x2b || first === 0x21) {
      throw new QueryError(
        "QUERY_UNSUPPORTED_OPERATOR",
        "negation and required-term prefixes are not supported",
        { details: { operator: String.fromCodePoint(first) } },
      );
    }

    const colon = value.indexOf(":");
    if (colon > 0 && isForbiddenKey(value.slice(0, colon))) {
      const key = value.slice(0, colon);
      throw new QueryError("QUERY_FORBIDDEN_KEY", `${JSON.stringify(key)} is a reserved key`, {
        field: key,
        details: { key },
      });
    }
    const match = OPERATOR_PREFIX.exec(value);
    if (match !== null) {
      const name = match[1] ?? "";
      const rest = match[2] ?? "";
      // A URL scheme (https://) and a Windows drive path (C:\) are free
      // text, not field operators.
      const drivePath = name.length === 1 && (rest.startsWith("\\") || rest.startsWith("/"));
      const urlScheme = rest.startsWith("//");
      if (!drivePath && !urlScheme) {
        if (isForbiddenKey(name)) {
          throw new QueryError("QUERY_FORBIDDEN_KEY", `${JSON.stringify(name)} is a reserved key`, {
            field: name,
            details: { key: name },
          });
        }
        if (!FIELD_NAMES.has(name)) {
          throw new QueryError("QUERY_UNKNOWN_FIELD", `unknown field operator ${JSON.stringify(name)}`, {
            field: name,
            details: { field: name },
          });
        }
        const filterValue = validateFilterValue(name, rest);
        if (name === "skill") {
          if (filters.skill !== null) {
            throw new QueryError("QUERY_DUPLICATE_FILTER", "the skill filter appears twice", {
              field: name,
              details: { field: name, previous: filters.skill, next: filterValue },
            });
          }
          filters.skill = filterValue;
        } else {
          if (filters.source !== null) {
            throw new QueryError("QUERY_DUPLICATE_FILTER", "the source filter appears twice", {
              field: name,
              details: { field: name, previous: filters.source, next: filterValue },
            });
          }
          filters.source = filterValue;
        }
        continue;
      }
    }

    for (const token of tokenize(value, { mode: "query" })) {
      if (seen.has(token.term)) continue;
      seen.add(token.term);
      terms.push(token.term);
    }
  }

  return Object.freeze({
    text,
    terms: Object.freeze(terms),
    filters: Object.freeze({ skill: filters.skill, source: filters.source }),
  });
}
