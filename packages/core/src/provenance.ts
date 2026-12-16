/**
 * Provenance resolution and stable source citations.
 *
 * ## Purpose
 *
 * Given a source ID, the validated source registry and the pinned entries of
 * a lockfile or snapshot manifest, this module produces the canonical
 * provenance record an answer must carry and a deterministic citation for
 * it. It never guesses: an ID that cannot be resolved fails closed instead of
 * falling back to another source or returning partial metadata.
 *
 * ## Record
 *
 * A record has exactly eight fields, always in this order:
 *
 * ```text
 * id · title · url · version · commit · licence · retrievedAt · contentSha256
 * ```
 *
 * `title`, `url` and `licence` come from the registry declaration;
 * `version`, `commit`, `retrievedAt` and `contentSha256` come from the
 * pinned entry (a `LockEntry` or a `SnapshotSourcePin`, both structurally
 * compatible with `ProvenancePin`). `commit` is `null` when the source has
 * no repository. Dates are ISO-8601 calendar dates and `contentSha256` is 64
 * lowercase hexadecimal characters. `serializeSourceProvenance` emits exactly
 * these fields as compact JSON in that order.
 *
 * ## Citation
 *
 * The citation is one line, versioned and self-describing:
 *
 * ```text
 * nuxt-skills-source-v1 | id=<id> | title=<title> | url=<url> | version=<version> | commit=<commit|none> | licence=<licence> | retrieved=<YYYY-MM-DD> | content=sha256:<contentSha256>
 * ```
 *
 * Field order is fixed. A literal backslash is escaped as `\\` and a literal
 * pipe as `\|`; every other character is emitted verbatim. The parser rejects
 * unknown escapes, reordered, missing, duplicate or extra fields and any text
 * that is not the canonical serialization of the record it parses, so
 * `parseSourceCitation(formatSourceCitation(record))` round-trips exactly.
 *
 * ## Determinism
 *
 * The module reads no clock, locale, environment variable, current directory
 * or home directory. String comparison is UTF-16 code-unit order (never
 * `localeCompare`), dates are validated with UTC calendar arithmetic, and the
 * output contains only validated registry/pin values. The same input always
 * produces the same bytes, in any process and under any `LANG`, `LC_ALL` or
 * `TZ`.
 *
 * ## Licence fail-closed
 *
 * `formatCitedContent` returns content only together with its citation and
 * licence. A missing or blank licence fails with `PROVENANCE_LICENCE_MISSING`;
 * a licence expression classified as blocked (unknown, proprietary or not
 * allowed) fails with `PROVENANCE_LICENCE_BLOCKED`. Content is never emitted
 * without a usable licence.
 *
 * ## Errors and exit codes
 *
 * Every rejection is a `ProvenanceError` with a stable `code`, an optional
 * `field`, an optional `sourceId` and machine-readable details. Messages
 * never include an absolute host path or environment data. The exit-code
 * mapping is documented in `PROVENANCE_ERROR_EXIT_CODES`: 2 for invalid
 * arguments/content, 4 for unresolved provenance or integrity failures, and 1
 * for anything unexpected.
 *
 * ## Limits
 *
 * `PROVENANCE_LIMITS` bounds IDs, titles, URLs, versions, licences, source
 * and pin counts, citations and content length. A value over a limit is
 * rejected whole, never truncated.
 *
 * ## Limitations
 *
 * This module does not read files, verify locked content, derive the units of
 * a source or render CLI/MCP output. Callers must pass a registry and pins
 * they already loaded; the later CLI/MCP formatter is a separate issue. The
 * hashes are unkeyed: provenance proves consistency, not authenticity.
 */

import { isIP } from "node:net";
import { classifyLicense } from "./registry.js";
import type { SourceRegistry } from "./registry.js";

/* ------------------------------------------------------------------ */
/* Version, limits and field order                                     */
/* ------------------------------------------------------------------ */

/** Version tag of the canonical source citation. */
export const PROVENANCE_CITATION_VERSION = "nuxt-skills-source-v1" as const;

/** Hard limits applied to provenance input and output. */
export const PROVENANCE_LIMITS = Object.freeze({
  /** Maximum source ID length. */
  maxIdLength: 64,
  /** Maximum title length (UTF-16 code units, matching the registry). */
  maxTitleLength: 200,
  /** Maximum URL length. */
  maxUrlLength: 512,
  /** Maximum version length. */
  maxVersionLength: 128,
  /** Maximum licence expression length. */
  maxLicenceLength: 128,
  /** Maximum registry sources in one resolution context. */
  maxSources: 128,
  /** Maximum pinned entries in one resolution context. */
  maxPins: 128,
  /** Maximum citation length. */
  maxCitationLength: 4096,
  /** Maximum content length in UTF-16 code units. */
  maxContentLength: 1_048_576,
});

/** Canonical record fields, in output order. */
export const PROVENANCE_RECORD_FIELDS = Object.freeze([
  "id",
  "title",
  "url",
  "version",
  "commit",
  "licence",
  "retrievedAt",
  "contentSha256",
] as const);

/** Citation fields after the version tag, in output order. */
export const PROVENANCE_CITATION_FIELDS = Object.freeze([
  "id",
  "title",
  "url",
  "version",
  "commit",
  "licence",
  "retrieved",
  "content",
] as const);

/* ------------------------------------------------------------------ */
/* Error taxonomy                                                      */
/* ------------------------------------------------------------------ */

/** Every provenance error code understood by this build. */
export const PROVENANCE_ERROR_CODES = Object.freeze([
  "PROVENANCE_INPUT_INVALID",
  "PROVENANCE_SOURCE_UNKNOWN",
  "PROVENANCE_REGISTRY_INVALID",
  "PROVENANCE_PIN_INVALID",
  "PROVENANCE_PIN_MISSING",
  "PROVENANCE_PIN_DUPLICATE",
  "PROVENANCE_RECORD_INVALID",
  "PROVENANCE_CITATION_INVALID",
  "PROVENANCE_LICENCE_MISSING",
  "PROVENANCE_LICENCE_BLOCKED",
  "PROVENANCE_CONTENT_INVALID",
  "PROVENANCE_CONTENT_TOO_LARGE",
] as const);

/** Union of the stable provenance error codes. */
export type ProvenanceErrorCode = (typeof PROVENANCE_ERROR_CODES)[number];

/** Primitive values allowed in error details. */
export type ProvenanceErrorDetailValue = string | number | readonly string[];

/** Machine-readable error details. */
export type ProvenanceErrorDetails = Readonly<Record<string, ProvenanceErrorDetailValue>>;

/** Optional location and details attached to a provenance error. */
export interface ProvenanceErrorContext {
  /** Field involved, when applicable. */
  readonly field?: string | null;
  /** Source ID involved, only ever a validated slug. */
  readonly sourceId?: string | null;
  readonly details?: ProvenanceErrorDetails;
}

/**
 * Typed error raised for every rejected provenance input, record or citation.
 *
 * Consumers match on `code`, never on the message. The message is
 * deterministic and carries no host path or environment data.
 */
export class ProvenanceError extends Error {
  readonly code: ProvenanceErrorCode;
  readonly field: string | null;
  readonly sourceId: string | null;
  readonly details: ProvenanceErrorDetails;

  constructor(code: ProvenanceErrorCode, message: string, context: ProvenanceErrorContext = {}) {
    super(`${code}: ${message}`);
    this.name = "ProvenanceError";
    this.code = code;
    this.field = context.field ?? null;
    this.sourceId = context.sourceId ?? null;
    this.details = Object.freeze({ ...(context.details ?? {}) });
  }
}

/** Narrow an unknown value to a `ProvenanceError`. */
export function isProvenanceError(value: unknown): value is ProvenanceError {
  return value instanceof ProvenanceError;
}

/** Documented exit codes this module can produce (API section 2). */
export const PROVENANCE_EXIT_CODES = Object.freeze({
  OK: 0,
  INTERNAL: 1,
  USAGE: 2,
  INTEGRITY: 4,
});

/** Exit code produced by a provenance failure. */
export type ProvenanceExitCode = 1 | 2 | 4;

/**
 * Stable error-to-exit-code mapping.
 *
 * - 2 USAGE: a malformed ID, registry, pin or content argument.
 * - 4 INTEGRITY: an unknown source, a missing/duplicate pin, an invalid
 *   record or citation, or content without a usable licence.
 * - 1 INTERNAL: an unexpected non-provenance error.
 */
export const PROVENANCE_ERROR_EXIT_CODES: Readonly<Record<ProvenanceErrorCode, ProvenanceExitCode>> =
  Object.freeze({
    PROVENANCE_INPUT_INVALID: 2,
    PROVENANCE_SOURCE_UNKNOWN: 4,
    PROVENANCE_REGISTRY_INVALID: 4,
    PROVENANCE_PIN_INVALID: 4,
    PROVENANCE_PIN_MISSING: 4,
    PROVENANCE_PIN_DUPLICATE: 4,
    PROVENANCE_RECORD_INVALID: 4,
    PROVENANCE_CITATION_INVALID: 4,
    PROVENANCE_LICENCE_MISSING: 4,
    PROVENANCE_LICENCE_BLOCKED: 4,
    PROVENANCE_CONTENT_INVALID: 2,
    PROVENANCE_CONTENT_TOO_LARGE: 2,
  });

/** Exit code for a known error: the table above, or the internal code 1. */
export function provenanceExitCode(error: unknown): number {
  if (error instanceof ProvenanceError) return PROVENANCE_ERROR_EXIT_CODES[error.code];
  return PROVENANCE_EXIT_CODES.INTERNAL;
}

/* ------------------------------------------------------------------ */
/* Validation helpers                                                  */
/* ------------------------------------------------------------------ */

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const COMMIT_HEX = /^[0-9a-f]{40}$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const LICENCE_SHAPE = /^[A-Za-z0-9().+\- ]+$/;
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * Echo a caller-supplied field name only when it is a short identifier.
 * Anything else is replaced so an error can never carry an absolute path or
 * arbitrary input text.
 */
function safeFieldName(value: string): string {
  return /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value) ? value : "<unsupported>";
}

function fail(
  code: ProvenanceErrorCode,
  message: string,
  context: ProvenanceErrorContext = {},
): never {
  throw new ProvenanceError(code, message, context);
}

/**
 * True for characters that break a single-line citation or a canonical text
 * field: C0 controls, DEL, C1 controls, and the Unicode line/paragraph
 * separators.
 */
function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) return true;
    if (code >= 0x80 && code <= 0x9f) return true;
    if (code === 0x2028 || code === 0x2029) return true;
  }
  return false;
}

/** True when the string contains an unpaired UTF-16 surrogate. */
function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function assertPlainObject(
  value: unknown,
  label: string,
  code: ProvenanceErrorCode,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(code, `${label} must be an object`, {});
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    fail(code, `${label} must be a plain object`, {});
  }
  return value as Record<string, unknown>;
}

function assertBoundedString(
  value: unknown,
  field: string,
  max: number,
  code: ProvenanceErrorCode,
): string {
  if (typeof value !== "string") {
    fail(code, `field ${JSON.stringify(field)} must be a string`, { field });
  }
  if (value.length === 0) {
    fail(code, `field ${JSON.stringify(field)} must not be empty`, { field });
  }
  if (value.length > max) {
    fail(code, `field ${JSON.stringify(field)} is longer than ${max} characters`, {
      field,
      details: { maxLength: max },
    });
  }
  if (value.trim().length === 0) {
    fail(code, `field ${JSON.stringify(field)} must not be blank`, { field });
  }
  if (value.trim() !== value) {
    fail(code, `field ${JSON.stringify(field)} must not have leading or trailing whitespace`, {
      field,
    });
  }
  if (hasControlCharacter(value)) {
    fail(code, `field ${JSON.stringify(field)} must not contain control characters`, { field });
  }
  if (hasLoneSurrogate(value)) {
    fail(code, `field ${JSON.stringify(field)} must be well-formed Unicode`, { field });
  }
  return value;
}

function assertId(value: unknown, field: string, code: ProvenanceErrorCode): string {
  const id = assertBoundedString(value, field, PROVENANCE_LIMITS.maxIdLength, code);
  if (!SLUG_PATTERN.test(id)) {
    fail(code, `field ${JSON.stringify(field)} must be a lowercase slug`, { field });
  }
  return id;
}

function assertCommit(value: unknown, field: string, code: ProvenanceErrorCode): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || !COMMIT_HEX.test(value)) {
    fail(code, `field ${JSON.stringify(field)} must be null or 40 lowercase hexadecimal characters`, {
      field,
    });
  }
  return value;
}

function assertContentHash(value: unknown, field: string, code: ProvenanceErrorCode): string {
  if (typeof value !== "string" || !SHA256_HEX.test(value)) {
    fail(code, `field ${JSON.stringify(field)} must be 64 lowercase hexadecimal characters`, {
      field,
    });
  }
  return value;
}

function assertCalendarDate(value: unknown, field: string, code: ProvenanceErrorCode): string {
  if (typeof value !== "string") {
    fail(code, `field ${JSON.stringify(field)} must be an ISO-8601 date`, { field });
  }
  const match = DATE_PATTERN.exec(value);
  if (match === null) {
    fail(code, `field ${JSON.stringify(field)} must be an ISO-8601 date (YYYY-MM-DD)`, { field });
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 2000 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) {
    fail(code, `field ${JSON.stringify(field)} must be a real calendar date between 2000-01-01 and 9999-12-31`, {
      field,
    });
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    fail(code, `field ${JSON.stringify(field)} must be a real calendar date`, { field });
  }
  return value;
}

function assertLicenceShape(value: unknown, field: string, code: ProvenanceErrorCode): string {
  const licence = assertBoundedString(value, field, PROVENANCE_LIMITS.maxLicenceLength, code);
  if (!LICENCE_SHAPE.test(licence) || !/[A-Za-z0-9]/.test(licence)) {
    fail(code, `field ${JSON.stringify(field)} must be an SPDX-shaped licence expression`, {
      field,
    });
  }
  return licence;
}

/* ------------------------------------------------------------------ */
/* URL validation                                                      */
/* ------------------------------------------------------------------ */

function ipv4IsPublic(address: string): boolean {
  const parts = address.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }
  const [a = 0, b = 0, c = 0] = parts;
  if (a === 0 || a === 10 || a === 127) return false; // unspecified/private/loopback
  if (a === 100 && b >= 64 && b <= 127) return false; // carrier-grade NAT
  if (a === 169 && b === 254) return false; // link-local
  if (a === 172 && b >= 16 && b <= 31) return false; // private
  if (a === 192 && b === 0 && c === 0) return false; // IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return false; // documentation
  if (a === 192 && b === 168) return false; // private
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // documentation
  if (a === 203 && b === 0 && c === 113) return false; // documentation
  if (a >= 224) return false; // multicast, reserved, broadcast
  return true;
}

function ipv6IsPublic(address: string): boolean {
  const host = address.toLowerCase();
  if (host === "::" || host === "::1") return false; // unspecified and loopback
  if (host.startsWith("::ffff:")) {
    const tail = host.slice("::ffff:".length).split(":").filter((part) => part.length > 0);
    if (tail.length !== 2) return false;
    const high = Number.parseInt(tail[0] ?? "", 16);
    const low = Number.parseInt(tail[1] ?? "", 16);
    if (!Number.isSafeInteger(high) || !Number.isSafeInteger(low)) return false;
    return ipv4IsPublic(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`);
  }
  const first = Number.parseInt(host.split(":")[0] || "0", 16);
  if (!Number.isSafeInteger(first)) return false;
  if ((first & 0xfe00) === 0xfc00) return false; // unique local fc00::/7
  if ((first & 0xffc0) === 0xfe80) return false; // link-local fe80::/10
  if ((first & 0xff00) === 0xff00) return false; // multicast ff00::/8
  if (first === 0x2001 && host.startsWith("2001:db8")) return false; // documentation
  return true;
}

function isPublicHostname(hostname: string): boolean {
  const host =
    hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  if (host.length === 0) return false;
  if (host === "localhost" || host.endsWith(".localhost")) return false;
  const family = isIP(host);
  if (family === 4) return ipv4IsPublic(host);
  if (family === 6) return ipv6IsPublic(host);
  return host.includes(".");
}

function assertSourceUrl(value: unknown, field: string, code: ProvenanceErrorCode): string {
  const text = assertBoundedString(value, field, PROVENANCE_LIMITS.maxUrlLength, code);
  if (text.includes("\\")) {
    fail(code, `field ${JSON.stringify(field)} must be a plain HTTPS URL without backslashes`, {
      field,
    });
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    fail(code, `field ${JSON.stringify(field)} must be an absolute HTTPS URL`, { field });
  }
  if (url.protocol !== "https:") {
    fail(code, `field ${JSON.stringify(field)} must use https`, { field });
  }
  if (url.username !== "" || url.password !== "") {
    fail(code, `field ${JSON.stringify(field)} must not contain credentials`, { field });
  }
  if (url.port !== "") {
    fail(code, `field ${JSON.stringify(field)} must not declare a non-default port`, { field });
  }
  if (text !== url.href) {
    fail(code, `field ${JSON.stringify(field)} must be in canonical serialized form`, {
      field,
      details: { canonical: url.href },
    });
  }
  if (!isPublicHostname(url.hostname)) {
    fail(code, `field ${JSON.stringify(field)} must name a public host`, { field });
  }
  return text;
}

/* ------------------------------------------------------------------ */
/* Registry and pin validation                                         */
/* ------------------------------------------------------------------ */

/**
 * Minimal pin shape shared by `LockEntry` and `SnapshotSourcePin`.
 *
 * Only the fields provenance consumes are part of this contract; extra
 * fields of a lock entry or snapshot pin are ignored.
 */
export interface ProvenancePin {
  readonly id: string;
  readonly version: string;
  readonly commit: string | null;
  readonly retrievedAt: string;
  readonly contentSha256: string;
}

/** Registry plus pinned entries used to resolve a source. */
export interface ProvenanceInput {
  readonly registry: SourceRegistry;
  /** `lock.sources` or `snapshot.sources`; both satisfy `ProvenancePin`. */
  readonly pins: readonly ProvenancePin[];
}

interface RegistrySourceView {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly licence: string;
}

interface PinView {
  readonly id: string;
  readonly version: string;
  readonly commit: string | null;
  readonly retrievedAt: string;
  readonly contentSha256: string;
}

function validateRegistry(value: unknown): ReadonlyMap<string, RegistrySourceView> {
  const code: ProvenanceErrorCode = "PROVENANCE_REGISTRY_INVALID";
  const record = assertPlainObject(value, "source registry", code);
  const sourcesValue = record["sources"];
  if (!Array.isArray(sourcesValue)) {
    fail(code, 'field "sources" must be an array', { field: "sources" });
  }
  if (sourcesValue.length === 0) {
    fail(code, 'field "sources" must list at least one source', { field: "sources" });
  }
  if (sourcesValue.length > PROVENANCE_LIMITS.maxSources) {
    fail(code, `field "sources" is limited to ${PROVENANCE_LIMITS.maxSources} entries`, {
      field: "sources",
      details: { maxSources: PROVENANCE_LIMITS.maxSources },
    });
  }
  const byId = new Map<string, RegistrySourceView>();
  const ids: string[] = [];
  for (const entry of sourcesValue) {
    const source = assertPlainObject(entry, "registry source", code);
    const id = assertId(source["id"], "id", code);
    if (FORBIDDEN_KEYS.has(id)) {
      fail(code, `source id ${JSON.stringify(id)} is not allowed`, { field: "id" });
    }
    if (byId.has(id)) {
      fail(code, `source id ${JSON.stringify(id)} is declared more than once`, {
        field: "id",
        sourceId: id,
        details: { id },
      });
    }
    const title = assertBoundedString(
      source["title"],
      "title",
      PROVENANCE_LIMITS.maxTitleLength,
      code,
    );
    const url = assertSourceUrl(source["url"], "url", code);
    const licence = assertLicenceShape(source["license"], "license", code);
    if (classifyLicense(licence) === "blocked") {
      fail(code, `source ${JSON.stringify(id)} declares a licence outside the allowed policy`, {
        field: "license",
        sourceId: id,
        details: { classification: "blocked" },
      });
    }
    byId.set(id, Object.freeze({ id, title, url, licence }));
    ids.push(id);
  }
  for (let index = 1; index < ids.length; index += 1) {
    const previous = ids[index - 1] ?? "";
    const current = ids[index] ?? "";
    if (compareStrings(previous, current) >= 0) {
      fail(code, "registry sources must be sorted by ID and unique", { field: "sources" });
    }
  }
  const sourceIdsValue = record["sourceIds"];
  if (!Array.isArray(sourceIdsValue) || sourceIdsValue.length !== ids.length) {
    fail(code, 'field "sourceIds" must match the declared sources', { field: "sourceIds" });
  }
  for (let index = 0; index < ids.length; index += 1) {
    if (sourceIdsValue[index] !== ids[index]) {
      fail(code, 'field "sourceIds" must match the declared sources in order', {
        field: "sourceIds",
      });
    }
  }
  return byId;
}

function validatePins(value: unknown): ReadonlyMap<string, PinView> {
  const code: ProvenanceErrorCode = "PROVENANCE_PIN_INVALID";
  if (!Array.isArray(value)) {
    fail(code, "pins must be an array", { field: "pins" });
  }
  if (value.length > PROVENANCE_LIMITS.maxPins) {
    fail(code, `pins are limited to ${PROVENANCE_LIMITS.maxPins} entries`, {
      field: "pins",
      details: { maxPins: PROVENANCE_LIMITS.maxPins },
    });
  }
  const byId = new Map<string, PinView>();
  for (const entry of value) {
    const pin = assertPlainObject(entry, "pin", code);
    const id = assertId(pin["id"], "id", code);
    if (FORBIDDEN_KEYS.has(id)) {
      fail(code, `pin id ${JSON.stringify(id)} is not allowed`, { field: "id" });
    }
    if (byId.has(id)) {
      fail("PROVENANCE_PIN_DUPLICATE", `pin ${JSON.stringify(id)} is declared more than once`, {
        field: "id",
        sourceId: id,
        details: { id },
      });
    }
    const version = assertBoundedString(
      pin["version"],
      "version",
      PROVENANCE_LIMITS.maxVersionLength,
      code,
    );
    const commit = assertCommit(pin["commit"], "commit", code);
    const retrievedAt = assertCalendarDate(pin["retrievedAt"], "retrievedAt", code);
    const contentSha256 = assertContentHash(pin["contentSha256"], "contentSha256", code);
    byId.set(id, Object.freeze({ id, version, commit, retrievedAt, contentSha256 }));
  }
  return byId;
}

/* ------------------------------------------------------------------ */
/* Resolution                                                          */
/* ------------------------------------------------------------------ */

/** Canonical provenance record for one source. */
export interface SourceProvenance {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly version: string;
  /** Full 40-hex commit, or null when the source has no repository. */
  readonly commit: string | null;
  readonly licence: string;
  /** ISO-8601 calendar date of retrieval. */
  readonly retrievedAt: string;
  /** Aggregate SHA-256 of the locked file list (64 lowercase hex). */
  readonly contentSha256: string;
}

/**
 * Resolve one source ID against a registry and pinned entries.
 *
 * The registry is authoritative for `title`, `url` and `licence`; the pin
 * is authoritative for `version`, `commit`, `retrievedAt` and
 * `contentSha256`. Every registry entry and pin is validated, even when only
 * one source is requested. An ID that is not declared fails with
 * `PROVENANCE_SOURCE_UNKNOWN` (exit 4) naming the offending ID; a declared
 * source without a pin fails with `PROVENANCE_PIN_MISSING` instead of
 * returning partial metadata.
 */
export function resolveSource(id: string, input: ProvenanceInput): SourceProvenance {
  const sourceId = assertId(id, "id", "PROVENANCE_INPUT_INVALID");
  const context = assertPlainObject(input, "provenance input", "PROVENANCE_INPUT_INVALID");
  if (!Object.hasOwn(context, "registry") || !Object.hasOwn(context, "pins")) {
    fail("PROVENANCE_INPUT_INVALID", 'provenance input requires "registry" and "pins"', {});
  }
  const registry = validateRegistry(context["registry"]);
  const pins = validatePins(context["pins"]);

  for (const pinId of pins.keys()) {
    if (!registry.has(pinId)) {
      fail("PROVENANCE_PIN_INVALID", `pin ${JSON.stringify(pinId)} has no registry source`, {
        field: "pins",
        sourceId: pinId,
        details: { id: pinId },
      });
    }
  }

  const declaration = registry.get(sourceId);
  if (declaration === undefined) {
    fail("PROVENANCE_SOURCE_UNKNOWN", `source ${JSON.stringify(sourceId)} is not declared in the registry`, {
      field: "id",
      sourceId,
      details: { id: sourceId },
    });
  }
  const pin = pins.get(sourceId);
  if (pin === undefined) {
    fail("PROVENANCE_PIN_MISSING", `source ${JSON.stringify(sourceId)} has no pinned entry`, {
      field: "pins",
      sourceId,
      details: { id: sourceId },
    });
  }
  return Object.freeze({
    id: declaration.id,
    title: declaration.title,
    url: declaration.url,
    version: pin.version,
    commit: pin.commit,
    licence: declaration.licence,
    retrievedAt: pin.retrievedAt,
    contentSha256: pin.contentSha256,
  });
}

/* ------------------------------------------------------------------ */
/* Record validation and serialization                                 */
/* ------------------------------------------------------------------ */

function assertExactFields(
  record: Record<string, unknown>,
  required: readonly string[],
  label: string,
  code: ProvenanceErrorCode,
): void {
  const allowed = new Set(required);
  for (const key of Object.getOwnPropertyNames(record)) {
    if (!allowed.has(key)) {
      fail(code, `${label} has unsupported field ${JSON.stringify(safeFieldName(key))}`, {
        field: safeFieldName(key),
      });
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(record, key)) {
      fail(code, `${label} is missing field ${JSON.stringify(key)}`, { field: key });
    }
  }
  if (Object.getOwnPropertySymbols(record).length > 0) {
    fail(code, `${label} must not have symbol keys`, {});
  }
}

function assertSourceProvenance(value: unknown): SourceProvenance {
  const code: ProvenanceErrorCode = "PROVENANCE_RECORD_INVALID";
  const record = assertPlainObject(value, "provenance record", code);
  assertExactFields(record, PROVENANCE_RECORD_FIELDS, "provenance record", code);
  const id = assertId(record["id"], "id", code);
  if (FORBIDDEN_KEYS.has(id)) {
    fail(code, `source id ${JSON.stringify(id)} is not allowed`, { field: "id" });
  }
  const title = assertBoundedString(record["title"], "title", PROVENANCE_LIMITS.maxTitleLength, code);
  const url = assertSourceUrl(record["url"], "url", code);
  const version = assertBoundedString(
    record["version"],
    "version",
    PROVENANCE_LIMITS.maxVersionLength,
    code,
  );
  const commit = assertCommit(record["commit"], "commit", code);
  const licence = assertLicenceShape(record["licence"], "licence", code);
  const retrievedAt = assertCalendarDate(record["retrievedAt"], "retrievedAt", code);
  const contentSha256 = assertContentHash(record["contentSha256"], "contentSha256", code);
  return Object.freeze({
    id,
    title,
    url,
    version,
    commit,
    licence,
    retrievedAt,
    contentSha256,
  });
}

/**
 * Canonical JSON of a provenance record: fixed field order, no whitespace and
 * no trailing newline. This is the machine-readable record; the citation is
 * the one-line text form.
 */
export function serializeSourceProvenance(record: SourceProvenance): string {
  const valid = assertSourceProvenance(record);
  return JSON.stringify({
    id: valid.id,
    title: valid.title,
    url: valid.url,
    version: valid.version,
    commit: valid.commit,
    licence: valid.licence,
    retrievedAt: valid.retrievedAt,
    contentSha256: valid.contentSha256,
  });
}

/* ------------------------------------------------------------------ */
/* Citation format and parser                                          */
/* ------------------------------------------------------------------ */

function escapeCitationValue(value: string): string {
  let escaped = "";
  for (const character of value) {
    if (character === "\\" || character === "|") escaped += "\\";
    escaped += character;
  }
  return escaped;
}

function unescapeCitationValue(value: string, field: string): string {
  let result = "";
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (character !== "\\") {
      result += character;
      continue;
    }
    const next = value[index + 1];
    if (next !== "\\" && next !== "|") {
      fail("PROVENANCE_CITATION_INVALID", `citation field ${JSON.stringify(field)} has an invalid escape`, {
        field,
      });
    }
    result += next;
    index += 1;
  }
  return result;
}

function splitCitation(text: string): readonly string[] {
  const parts: string[] = [];
  let current = "";
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === "\\") {
      current += character;
      const next = text[index + 1];
      if (next !== undefined) {
        current += next;
        index += 1;
      }
      continue;
    }
    if (character === "|") {
      parts.push(current);
      current = "";
      continue;
    }
    current += character;
  }
  parts.push(current);
  return parts;
}

/**
 * Format the canonical one-line citation of a provenance record.
 *
 * The record is fully revalidated first; an invalid record is never
 * formatted. The output is deterministic and contains only record values.
 */
export function formatSourceCitation(record: SourceProvenance): string {
  const valid = assertSourceProvenance(record);
  const segments = [
    PROVENANCE_CITATION_VERSION,
    `id=${escapeCitationValue(valid.id)}`,
    `title=${escapeCitationValue(valid.title)}`,
    `url=${escapeCitationValue(valid.url)}`,
    `version=${escapeCitationValue(valid.version)}`,
    `commit=${valid.commit === null ? "none" : escapeCitationValue(valid.commit)}`,
    `licence=${escapeCitationValue(valid.licence)}`,
    `retrieved=${escapeCitationValue(valid.retrievedAt)}`,
    `content=sha256:${escapeCitationValue(valid.contentSha256)}`,
  ];
  return segments.join(" | ");
}

/**
 * Parse one canonical citation back into a provenance record.
 *
 * Only the exact canonical form is accepted: the version tag, field order,
 * separators, escaping and values must all match what
 * `formatSourceCitation` would emit for the parsed record.
 */
export function parseSourceCitation(text: string): SourceProvenance {
  const code: ProvenanceErrorCode = "PROVENANCE_CITATION_INVALID";
  if (typeof text !== "string") {
    fail(code, "citation must be a string", {});
  }
  if (text.length === 0) {
    fail(code, "citation must not be empty", {});
  }
  if (text.length > PROVENANCE_LIMITS.maxCitationLength) {
    fail(code, `citation is longer than ${PROVENANCE_LIMITS.maxCitationLength} characters`, {
      details: { maxLength: PROVENANCE_LIMITS.maxCitationLength },
    });
  }
  if (text.includes("\0")) {
    fail(code, "citation must not contain a NUL byte", {});
  }
  const parts = splitCitation(text);
  if (parts.length !== PROVENANCE_CITATION_FIELDS.length + 1) {
    fail(code, `citation must have ${PROVENANCE_CITATION_FIELDS.length} fields`, {});
  }
  if (parts[0] !== `${PROVENANCE_CITATION_VERSION} `) {
    fail(code, `citation must start with ${PROVENANCE_CITATION_VERSION}`, {});
  }
  const values = new Map<string, string>();
  for (let index = 1; index < parts.length; index += 1) {
    const part = parts[index] ?? "";
    const expected = PROVENANCE_CITATION_FIELDS[index - 1] ?? "";
    const isLast = index === parts.length - 1;
    if (!part.startsWith(" ")) {
      fail(code, "citation fields must be separated by one space around the pipe", {
        field: expected,
      });
    }
    let body = part.slice(1);
    if (!isLast) {
      if (!body.endsWith(" ")) {
        fail(code, "citation fields must be separated by one space around the pipe", {
          field: expected,
        });
      }
      body = body.slice(0, -1);
    }
    if (body.length === 0 || body.startsWith(" ") || body.endsWith(" ")) {
      fail(code, `citation field ${JSON.stringify(expected)} is not canonical`, { field: expected });
    }
    const equals = body.indexOf("=");
    if (equals <= 0) {
      fail(code, `citation field ${JSON.stringify(expected)} must be key=value`, { field: expected });
    }
    const key = body.slice(0, equals);
    if (key !== expected) {
      fail(code, `citation field ${JSON.stringify(safeFieldName(key))} is out of order`, {
        field: safeFieldName(key),
      });
    }
    values.set(key, unescapeCitationValue(body.slice(equals + 1), key));
  }

  const content = values.get("content") ?? "";
  if (!content.startsWith("sha256:")) {
    fail(code, 'citation field "content" must start with sha256:', { field: "content" });
  }
  const commitValue = values.get("commit") ?? "";
  const candidate: Record<string, unknown> = {
    id: values.get("id"),
    title: values.get("title"),
    url: values.get("url"),
    version: values.get("version"),
    commit: commitValue === "none" ? null : commitValue,
    licence: values.get("licence"),
    retrievedAt: values.get("retrieved"),
    contentSha256: content.slice("sha256:".length),
  };
  let record: SourceProvenance;
  try {
    record = assertSourceProvenance(candidate);
  } catch (error) {
    if (error instanceof ProvenanceError) {
      fail(code, `citation has an invalid ${JSON.stringify(error.field ?? "field")}`, {
        field: error.field,
        details: { reason: error.code },
      });
    }
    throw error;
  }
  if (formatSourceCitation(record) !== text) {
    fail(code, "citation is not in canonical form", {});
  }
  return record;
}

/* ------------------------------------------------------------------ */
/* Content with mandatory citation and licence                        */
/* ------------------------------------------------------------------ */

/** Content together with its citation and licence. */
export interface CitedContent {
  readonly citation: string;
  readonly licence: string;
  readonly content: string;
  /** `citation` + LF + `content`; content is never modified. */
  readonly text: string;
}

/**
 * Format content together with the citation of its source.
 *
 * Fails closed: content is never returned without a usable licence. A
 * missing or blank licence is `PROVENANCE_LICENCE_MISSING`; a licence the
 * policy classifies as blocked is `PROVENANCE_LICENCE_BLOCKED` (both exit
 * 4). The content must be a string without NUL, within
 * `PROVENANCE_LIMITS.maxContentLength`.
 */
export function formatCitedContent(record: SourceProvenance, content: string): CitedContent {
  const rawLicence = (record as { readonly licence?: unknown } | null | undefined)?.licence;
  if (typeof rawLicence !== "string" || rawLicence.trim().length === 0) {
    fail("PROVENANCE_LICENCE_MISSING", "content cannot be returned without a licence", {
      field: "licence",
    });
  }
  const valid = assertSourceProvenance(record);
  if (classifyLicense(valid.licence) === "blocked") {
    fail("PROVENANCE_LICENCE_BLOCKED", "content cannot be returned under a blocked licence", {
      field: "licence",
      details: { classification: "blocked" },
    });
  }
  if (typeof content !== "string") {
    fail("PROVENANCE_CONTENT_INVALID", "content must be a string", { field: "content" });
  }
  if (content.length > PROVENANCE_LIMITS.maxContentLength) {
    fail(
      "PROVENANCE_CONTENT_TOO_LARGE",
      `content is longer than ${PROVENANCE_LIMITS.maxContentLength} code units`,
      { field: "content", details: { maxLength: PROVENANCE_LIMITS.maxContentLength } },
    );
  }
  if (content.includes("\0")) {
    fail("PROVENANCE_CONTENT_INVALID", "content must not contain a NUL byte", {
      field: "content",
    });
  }
  const citation = formatSourceCitation(valid);
  return Object.freeze({
    citation,
    licence: valid.licence,
    content,
    text: `${citation}\n${content}`,
  });
}
