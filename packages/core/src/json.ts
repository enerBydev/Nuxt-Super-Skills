/**
 * Canonical JSON and strict JSON parsing.
 *
 * Canonical JSON is the byte form that snapshot identities are computed over:
 *
 * - object keys are sorted by UTF-16 code unit (the same order as
 *   `Array.prototype.sort` and RFC 8785), with no insignificant whitespace;
 * - arrays keep their order exactly: an array is an ordered sequence, so
 *   reordering it is a different value unless the caller sorts it first;
 * - strings use ECMAScript well-formed `JSON.stringify` escaping (lone
 *   surrogates are escaped, never emitted raw);
 * - numbers are finite IEEE-754 doubles serialized with the ECMAScript
 *   shortest round-trip form; `-0` serializes as `0` and NaN or either
 *   infinity is rejected;
 * - only `null`, booleans, strings, finite numbers, arrays and plain objects
 *   are accepted. `undefined`, functions, symbols, bigints, class instances,
 *   accessors, sparse arrays and array holes are rejected instead of being
 *   silently dropped or coerced.
 *
 * Objects may have `Object.prototype` or a null prototype. The keys
 * `__proto__`, `constructor` and `prototype` are rejected: a value that
 * later gets merged or assigned without an own-property check must not be
 * able to reach a prototype chain. This is the same hostile-key policy as the
 * content and registry parsers.
 *
 * Strict parsing rejects duplicate object keys before they can collapse into
 * one value, enforces a nesting limit before `JSON.parse` can recurse, and
 * validates the parsed value with the same rules. It does not require the
 * input to already be canonical; callers that need that compare
 * `canonicalJson(parsed)` with the original text.
 */
import { Buffer } from "node:buffer";

/** Hard defaults for canonical/parsed JSON. */
export const JSON_LIMITS = Object.freeze({
  maxDepth: 32,
  maxBytes: 8 * 1024 * 1024,
});

/** A JSON primitive. */
export type JsonPrimitive = null | boolean | number | string;

/** A JSON array; order is meaningful. */
export type JsonArray = readonly JsonValue[];

/** A JSON object with string keys. */
export interface JsonObject {
  readonly [key: string]: JsonValue;
}

/** Any JSON value this module can serialize and parse. */
export type JsonValue = JsonPrimitive | JsonArray | JsonObject;

/** Stable canonical JSON error codes. */
export const JSON_ERROR_CODES = Object.freeze([
  "JSON_INVALID",
  "JSON_TOO_DEEP",
  "JSON_TOO_LARGE",
  "JSON_DUPLICATE_KEY",
  "JSON_UNSAFE_KEY",
  "JSON_UNSUPPORTED_VALUE",
  "JSON_NON_FINITE_NUMBER",
] as const);

/** Union of the stable canonical JSON error codes. */
export type JsonErrorCode = (typeof JSON_ERROR_CODES)[number];

/** Typed error raised for a value or document that is not strict JSON. */
export class JsonError extends Error {
  readonly code: JsonErrorCode;
  /** JSON-path style location (`$`, `$.units[0].path`), never a host path. */
  readonly path: string | null;

  constructor(code: JsonErrorCode, message: string, path: string | null = null) {
    super(path === null ? `${code}: ${message}` : `${code} at ${path}: ${message}`);
    this.name = "JsonError";
    this.code = code;
    this.path = path;
  }
}

/** Narrow an unknown value to a `JsonError`. */
export function isJsonError(value: unknown): value is JsonError {
  return value instanceof JsonError;
}

/** Keys that could reach a prototype chain when a value is merged unsafely. */
const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/** UTF-16 code unit order, the canonical object key order. */
export function compareJsonKeys(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** Options shared by canonical serialization and strict parsing. */
export interface JsonOptions {
  /** Maximum number of nested containers. Defaults to `JSON_LIMITS.maxDepth`. */
  readonly maxDepth?: number;
}

/** Options for strict parsing. */
export interface ParseJsonOptions extends JsonOptions {
  /** Maximum UTF-8 size of the input text. Defaults to `JSON_LIMITS.maxBytes`. */
  readonly maxBytes?: number;
}

function assertMaxDepth(maxDepth: number): number {
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 0) {
    throw new TypeError(`maxDepth must be a non-negative safe integer, received ${String(maxDepth)}`);
  }
  return maxDepth;
}

function serializeValue(value: unknown, depth: number, path: string, maxDepth: number): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "string":
      return JSON.stringify(value);
    case "number": {
      if (!Number.isFinite(value)) {
        throw new JsonError("JSON_NON_FINITE_NUMBER", `${String(value)} is not a finite JSON number`, path);
      }
      // String(-0) is "0": canonical JSON has one representation of zero.
      return String(value);
    }
    case "object":
      break;
    default:
      throw new JsonError(
        "JSON_UNSUPPORTED_VALUE",
        `${typeof value} is not a JSON value`,
        path,
      );
  }

  if (depth >= maxDepth) {
    throw new JsonError("JSON_TOO_DEEP", `nesting exceeds the limit of ${maxDepth}`, path);
  }

  if (Array.isArray(value)) {
    const array = value as readonly unknown[];
    const length = array.length;
    const parts: string[] = [];
    for (let index = 0; index < length; index += 1) {
      if (!Object.hasOwn(array, index)) {
        throw new JsonError(
          "JSON_UNSUPPORTED_VALUE",
          "sparse arrays and holes are not JSON",
          `${path}[${index}]`,
        );
      }
      parts.push(serializeValue(array[index], depth + 1, `${path}[${index}]`, maxDepth));
    }
    for (const key of Object.keys(array)) {
      if (!/^(?:0|[1-9][0-9]*)$/.test(key) || Number(key) >= length) {
        throw new JsonError(
          "JSON_UNSUPPORTED_VALUE",
          `array property ${JSON.stringify(key)} is not an index`,
          path,
        );
      }
    }
    return `[${parts.join(",")}]`;
  }

  const object = value as Record<string, unknown>;
  const prototype = Object.getPrototypeOf(object) as unknown;
  if (prototype !== Object.prototype && prototype !== null) {
    throw new JsonError("JSON_UNSUPPORTED_VALUE", "only plain objects are JSON", path);
  }
  if (Object.getOwnPropertySymbols(object).length > 0) {
    throw new JsonError("JSON_UNSUPPORTED_VALUE", "symbol keys are not JSON", path);
  }
  const keys = Object.keys(object).sort(compareJsonKeys);
  const parts: string[] = [];
  for (const key of keys) {
    if (UNSAFE_OBJECT_KEYS.has(key)) {
      throw new JsonError("JSON_UNSAFE_KEY", `object key ${JSON.stringify(key)} is not allowed`, path);
    }
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (descriptor === undefined || !("value" in descriptor)) {
      throw new JsonError("JSON_UNSUPPORTED_VALUE", "accessor properties are not JSON", `${path}.${key}`);
    }
    if (descriptor.value === undefined) {
      throw new JsonError("JSON_UNSUPPORTED_VALUE", "undefined is not a JSON value", `${path}.${key}`);
    }
    parts.push(
      `${JSON.stringify(key)}:${serializeValue(descriptor.value, depth + 1, `${path}.${key}`, maxDepth)}`,
    );
  }
  return `{${parts.join(",")}}`;
}

/**
 * Serialize a value as canonical JSON: sorted object keys, array order
 * preserved, no whitespace. Throws `JsonError` for anything that is not a
 * strict JSON value.
 */
export function canonicalJson(value: unknown, options: JsonOptions = {}): string {
  const maxDepth = assertMaxDepth(options.maxDepth ?? JSON_LIMITS.maxDepth);
  return serializeValue(value, 0, "$", maxDepth);
}

function scanDepth(text: string, maxDepth: number): void {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (const character of text) {
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === '"') {
        inString = false;
      }
      continue;
    }
    if (character === '"') {
      inString = true;
    } else if (character === "{" || character === "[") {
      depth += 1;
      if (depth > maxDepth) {
        throw new JsonError("JSON_TOO_DEEP", `nesting exceeds the limit of ${maxDepth}`);
      }
    } else if (character === "}" || character === "]") {
      depth -= 1;
    }
  }
}

function assertNoDuplicateKeys(text: string): void {
  const stack: (Set<string> | null)[] = [];
  let index = 0;
  while (index < text.length) {
    const character = text[index];
    if (character === '"') {
      const start = index;
      index += 1;
      while (index < text.length) {
        const current = text[index];
        if (current === "\\") {
          index += 2;
          continue;
        }
        if (current === '"') {
          index += 1;
          break;
        }
        index += 1;
      }
      const token = text.slice(start, index);
      let next = index;
      while (next < text.length && /\s/.test(text[next] ?? "")) next += 1;
      if (text[next] === ":" && stack.length > 0) {
        const currentKeys = stack[stack.length - 1];
        if (currentKeys !== null && currentKeys !== undefined) {
          const key = JSON.parse(token) as string;
          if (currentKeys.has(key)) {
            throw new JsonError("JSON_DUPLICATE_KEY", `duplicate object key ${JSON.stringify(key)}`, `$.${key}`);
          }
          currentKeys.add(key);
        }
      }
      continue;
    }
    if (character === "{") stack.push(new Set<string>());
    else if (character === "[") stack.push(null);
    else if (character === "}" || character === "]") stack.pop();
    index += 1;
  }
}

function validateParsedValue(value: unknown, depth: number, path: string, maxDepth: number): void {
  if (value === null) return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new JsonError("JSON_NON_FINITE_NUMBER", "number overflows to a non-finite value", path);
    }
    return;
  }
  if (typeof value !== "object") return;
  if (depth >= maxDepth) {
    throw new JsonError("JSON_TOO_DEEP", `nesting exceeds the limit of ${maxDepth}`, path);
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => validateParsedValue(item, depth + 1, `${path}[${index}]`, maxDepth));
    return;
  }
  for (const key of Object.keys(value)) {
    if (UNSAFE_OBJECT_KEYS.has(key)) {
      throw new JsonError("JSON_UNSAFE_KEY", `object key ${JSON.stringify(key)} is not allowed`, path);
    }
    validateParsedValue((value as Record<string, unknown>)[key], depth + 1, `${path}.${key}`, maxDepth);
  }
}

/**
 * Parse strict JSON text.
 *
 * Duplicate object keys, non-finite numbers (for example `1e400`), unsafe
 * prototype keys and nesting beyond the limit are rejected. The input is not
 * required to be canonical; use `canonicalJson` on the result to compare.
 */
export function parseJsonStrict(text: string, options: ParseJsonOptions = {}): JsonValue {
  if (typeof text !== "string") {
    throw new JsonError("JSON_INVALID", "JSON input must be a string");
  }
  const maxDepth = assertMaxDepth(options.maxDepth ?? JSON_LIMITS.maxDepth);
  const maxBytes = options.maxBytes ?? JSON_LIMITS.maxBytes;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new TypeError(`maxBytes must be a non-negative safe integer, received ${String(maxBytes)}`);
  }
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new JsonError("JSON_TOO_LARGE", `input exceeds the limit of ${maxBytes} bytes`);
  }
  scanDepth(text, maxDepth);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new JsonError("JSON_INVALID", "input is not valid JSON");
  }
  assertNoDuplicateKeys(text);
  validateParsedValue(parsed, 0, "$", maxDepth);
  return parsed as JsonValue;
}