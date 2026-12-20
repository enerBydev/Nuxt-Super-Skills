/**
 * Source registry and lockfile for the Nuxt Skills knowledge pack.
 *
 * The registry (`sources/registry.toml`) declares where knowledge comes from;
 * the lockfile (`sources/registry.lock.json`) pins exactly what was read. Both
 * are untrusted input: they are parsed into frozen typed values, never
 * evaluated, and every field is validated before use.
 *
 * ## Deliberately small TOML subset
 *
 * The registry parser supports exactly:
 *
 * - full-line and trailing `#` comments outside strings;
 * - blank lines;
 * - `[[source]]` array-of-table headers (no other table form);
 * - `key = "basic string"` with no escapes;
 * - `key = ["a", "b"]` single-line arrays of basic strings.
 *
 * Numbers, booleans, dates, literal strings, multi-line strings, dotted keys,
 * inline tables and nested arrays are rejected with
 * `UNSUPPORTED_TOML_SYNTAX`. This is not a TOML implementation and makes no
 * claim to be one.
 *
 * ## Lockfile hash contract
 *
 * Each locked file records the raw byte size, a SHA-256 digest and whether
 * the content is text. Text content is hashed after the normalization
 * documented in `hash.ts` (one leading BOM removed, CRLF and lone CR become
 * LF, nothing else); binary content is hashed byte for byte. A source entry
 * additionally records `content_sha256 = SHA-256(UTF-8(concat(path + NUL +
 * mode + NUL + bytes + NUL + file_sha256 + LF)))` over its files sorted by
 * POSIX path, where `mode` is `text` or `binary`. Verification recomputes
 * every layer and fails closed.
 */
import { Buffer } from "node:buffer";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import type { Stats } from "node:fs";
import { join, sep } from "node:path";
import { TextDecoder } from "node:util";
import { isFsSafeError, readFileNoFollow } from "./fs-safe.js";
import { decodeTextBytes, normalizeText, sha256 } from "./hash.js";
import type { Corpus } from "./types.js";

/* ------------------------------------------------------------------ */
/* Limits                                                              */
/* ------------------------------------------------------------------ */

/** Hard limits applied to registry and lockfile input. */
export interface RegistryLimits {
  readonly maxRegistryBytes: number;
  readonly maxLockBytes: number;
  readonly maxSources: number;
  readonly maxPathsPerSource: number;
  readonly maxFilesPerSource: number;
  readonly maxStringLength: number;
  readonly maxTitleLength: number;
  readonly maxVersionLength: number;
  readonly maxPathLength: number;
  readonly maxFileBytes: number;
  readonly maxJsonDepth: number;
}

/** Frozen limit constants; a document over a limit is rejected, never cut. */
export const REGISTRY_LIMITS: RegistryLimits = Object.freeze({
  maxRegistryBytes: 256 * 1024,
  maxLockBytes: 1024 * 1024,
  maxSources: 128,
  maxPathsPerSource: 32,
  maxFilesPerSource: 256,
  maxStringLength: 512,
  maxTitleLength: 200,
  maxVersionLength: 128,
  maxPathLength: 512,
  maxFileBytes: 16 * 1024 * 1024,
  maxJsonDepth: 16,
});

/* ------------------------------------------------------------------ */
/* Error taxonomy                                                      */
/* ------------------------------------------------------------------ */

/** Every registry/lockfile error code understood by this build. */
export const REGISTRY_ERROR_CODES = Object.freeze([
  "REGISTRY_NOT_FOUND",
  "REGISTRY_READ_FAILED",
  "REGISTRY_TOO_LARGE",
  "REGISTRY_INVALID_ENCODING",
  "REGISTRY_SYNTAX",
  "UNSUPPORTED_TOML_SYNTAX",
  "FORBIDDEN_KEY",
  "DUPLICATE_KEY",
  "UNKNOWN_FIELD",
  "MISSING_FIELD",
  "INVALID_FIELD",
  "DUPLICATE_SOURCE_ID",
  "UNKNOWN_SOURCE_KIND",
  "UNKNOWN_REF_POLICY",
  "UNKNOWN_TRUST_LEVEL",
  "UNKNOWN_INGEST_MODE",
  "LICENSE_NOT_ALLOWED",
  "INSECURE_URL",
  "INVALID_PATH",
  "LOCK_NOT_FOUND",
  "LOCK_READ_FAILED",
  "LOCK_TOO_LARGE",
  "LOCK_INVALID_ENCODING",
  "LOCK_MALFORMED_JSON",
  "LOCK_UNKNOWN_FIELD",
  "LOCK_MISSING_FIELD",
  "LOCK_INVALID_FIELD",
  "LOCK_DUPLICATE_SOURCE_ID",
  "LOCK_SOURCE_UNKNOWN",
  "LOCK_SOURCE_MISSING",
  "LOCK_SNAPSHOT_MISSING",
  "SYMLINK_NOT_ALLOWED",
  "UNEXPECTED_ENTRY",
  "CONTENT_MISSING",
  "CONTENT_TOO_LARGE",
  "CONTENT_INVALID_ENCODING",
  "INTEGRITY_MISMATCH",
  "UNKNOWN_SOURCE",
] as const);

/** Union of the stable registry error codes. */
export type RegistryErrorCode = (typeof REGISTRY_ERROR_CODES)[number];

/** Primitive values allowed in error details. */
export type RegistryErrorDetailValue = string | number | readonly string[];

/** Machine-readable error details. */
export type RegistryErrorDetails = Readonly<Record<string, RegistryErrorDetailValue>>;

/** Optional location and details attached to a registry error. */
export interface RegistryErrorContext {
  /** Corpus-relative POSIX path, never an absolute filesystem path. */
  readonly path?: string | null;
  /** Registry/lockfile field involved, when applicable. */
  readonly field?: string | null;
  /** One-based source line for TOML input, when applicable. */
  readonly line?: number | null;
  readonly details?: RegistryErrorDetails;
}

function formatMessage(
  code: RegistryErrorCode,
  message: string,
  context: RegistryErrorContext,
): string {
  const path = context.path ?? null;
  const line = context.line ?? null;
  const location = path === null ? "" : ` at ${path}${line === null ? "" : `:${line}`}`;
  return `${code}${location}: ${message}`;
}

/**
 * Typed error raised for every rejected registry, lockfile or locked content.
 *
 * The message never includes an absolute path, a stack trace or upstream
 * content; `details` carries the specific values a caller needs. Consumers
 * match on `code`, never on the message.
 */
export class RegistryError extends Error {
  readonly code: RegistryErrorCode;
  readonly path: string | null;
  readonly field: string | null;
  readonly line: number | null;
  readonly details: RegistryErrorDetails;

  constructor(code: RegistryErrorCode, message: string, context: RegistryErrorContext = {}) {
    super(formatMessage(code, message, context));
    this.name = "RegistryError";
    this.code = code;
    this.path = context.path ?? null;
    this.field = context.field ?? null;
    this.line = context.line ?? null;
    this.details = Object.freeze({ ...(context.details ?? {}) });
  }
}

/** Narrow an unknown value to a `RegistryError`. */
export function isRegistryError(value: unknown): value is RegistryError {
  return value instanceof RegistryError;
}

/* ------------------------------------------------------------------ */
/* Domain model                                                        */
/* ------------------------------------------------------------------ */

/** Source taxonomy from the public provenance contract. */
export type SourceKind =
  | "official-docs"
  | "specification"
  | "source-code"
  | "article"
  | "internal";

/** All source kinds, in the documented order. */
export const SOURCE_KINDS: readonly SourceKind[] = Object.freeze([
  "official-docs",
  "specification",
  "source-code",
  "article",
  "internal",
]);

/** How the locked ref was chosen upstream. Declarative only. */
export type RefPolicy = "release-tag" | "pinned-commit" | "default-branch";

/** All ref policies. */
export const REF_POLICIES: readonly RefPolicy[] = Object.freeze([
  "release-tag",
  "pinned-commit",
  "default-branch",
]);

/** How much the upstream source is trusted. */
export type TrustLevel = "official" | "maintainer" | "community";

/** All trust levels. */
export const TRUST_LEVELS: readonly TrustLevel[] = Object.freeze([
  "official",
  "maintainer",
  "community",
]);

/** How content from the source may enter the pack. */
export type IngestMode = "reviewed" | "automated";

/** All ingest modes. */
export const INGEST_MODES: readonly IngestMode[] = Object.freeze([
  "reviewed",
  "automated",
]);

/** One validated source declaration from `registry.toml`. */
export interface SourceDeclaration {
  /** Stable lowercase slug, unique forever. */
  readonly id: string;
  readonly title: string;
  /** Upstream product or package family, e.g. `nuxt` or `vue`. */
  readonly package: string;
  readonly kind: SourceKind;
  /** Canonical public HTTPS URL. */
  readonly url: string;
  /** Upstream repository HTTPS URL, or `null` when not declared. */
  readonly repo: string | null;
  /** SPDX-shaped licence expression. */
  readonly license: string;
  /** Allowed POSIX path prefixes inside the fetched source. */
  readonly paths: readonly string[];
  readonly refPolicy: RefPolicy;
  readonly trust: TrustLevel;
  readonly ingest: IngestMode;
}

/** A validated registry: declarations sorted by stable ID. */
export interface SourceRegistry {
  readonly sources: readonly SourceDeclaration[];
  readonly sourceIds: readonly string[];
}

/** One file pinned by the lockfile. */
export interface LockedFile {
  /** POSIX path relative to the source snapshot path. */
  readonly path: string;
  /** Lowercase hexadecimal SHA-256 of the normalized text or exact bytes. */
  readonly sha256: string;
  /** Size in bytes of the hashed representation (normalized text or exact binary). */
  readonly bytes: number;
  /** True when `sha256` is over normalized text, false for binary bytes. */
  readonly text: boolean;
}

/** One locked source entry. */
export interface LockEntry {
  readonly id: string;
  readonly version: string;
  /** Full 40-hex commit, required when the source declares a repository. */
  readonly commit: string | null;
  /** ISO-8601 calendar date of retrieval. */
  readonly retrievedAt: string;
  /** Aggregate hash over the sorted file list; see the module docs. */
  readonly contentSha256: string;
  /** POSIX path of the source snapshot, relative to the snapshot root. */
  readonly snapshotPath: string;
  /** Locked files sorted by POSIX path. */
  readonly files: readonly LockedFile[];
}

/** A validated lockfile. */
export interface SourceLock {
  readonly schemaVersion: 1;
  readonly sources: readonly LockEntry[];
}

/** Registry and lockfile loaded together. */
export interface SourceRegistryBundle {
  readonly registry: SourceRegistry;
  readonly lock: SourceLock;
}

/** Per-source result of verifying locked content. */
export interface VerifiedSource {
  readonly id: string;
  readonly files: number;
  readonly bytes: number;
}

/** Result of verifying a lockfile against a snapshot root. */
export interface LockVerification {
  readonly sources: readonly VerifiedSource[];
  readonly fileCount: number;
  /**
   * Sum of raw on-disk bytes read for every verified file. This is not the
   * sum of `LockedFile.bytes`, which is the size of the normalized hashed
   * representation: a CRLF checkout is larger on disk than its normalized
   * text.
   */
  readonly byteCount: number;
}

/** Licence policy classification from the public provenance contract. */
export type LicenseClassification = "allowed" | "review" | "blocked";

const ALLOWED_LICENSES: ReadonlySet<string> = new Set([
  "MIT",
  "ISC",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "Apache-2.0",
  "CC0-1.0",
  "CC-BY-4.0",
]);

const REVIEW_LICENSES: ReadonlySet<string> = new Set([
  "CC-BY-SA-4.0",
  "GPL-2.0",
  "GPL-2.0-only",
  "GPL-2.0-or-later",
  "GPL-3.0",
  "GPL-3.0-only",
  "GPL-3.0-or-later",
  "AGPL-3.0",
  "AGPL-3.0-only",
  "AGPL-3.0-or-later",
  "LGPL-2.1",
  "LGPL-2.1-only",
  "LGPL-2.1-or-later",
  "LGPL-3.0",
  "LGPL-3.0-only",
  "LGPL-3.0-or-later",
]);

/**
 * Classify an SPDX-shaped licence expression against the documented policy.
 *
 * Operators (`AND`, `OR`, `WITH`) are ignored. Any unknown token blocks the
 * expression: an unrecognized licence is never assumed to be permissive.
 */
export function classifyLicense(license: string): LicenseClassification {
  const tokens = license
    .split(/[\s()]+/)
    .filter((token) => token.length > 0 && token !== "AND" && token !== "OR" && token !== "WITH");
  if (tokens.length === 0) return "blocked";
  let review = false;
  for (const token of tokens) {
    if (ALLOWED_LICENSES.has(token)) continue;
    if (REVIEW_LICENSES.has(token)) {
      review = true;
      continue;
    }
    return "blocked";
  }
  return review ? "review" : "allowed";
}

/* ------------------------------------------------------------------ */
/* Shared validation helpers                                           */
/* ------------------------------------------------------------------ */

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const COMMIT_HEX = /^[0-9a-f]{40}$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const LICENSE_PATTERN = /^[A-Za-z0-9().+\- ]+$/;
const SAFE_PATH_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function renderValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  try {
    return String(value);
  } catch {
    try {
      return Object.prototype.toString.call(value);
    } catch {
      return `<unprintable ${typeof value}>`;
    }
  }
}

/**
 * Keep an offending path in the error only when it is already a plain
 * relative POSIX path. Absolute paths and control characters are omitted so
 * no host path can leak into an error or log.
 */
function displayPath(path: unknown): string | null {
  if (typeof path !== "string" || path.length === 0 || path.length > 512) return null;
  if (
    path.includes("\0") ||
    path.includes("\\") ||
    path.startsWith("/") ||
    /^[A-Za-z]:/.test(path) ||
    hasControlCharacter(path)
  ) {
    return null;
  }
  return path;
}

function invalidPath(message: string, value: unknown, context: RegistryErrorContext = {}): never {
  throw new RegistryError("INVALID_PATH", message, {
    ...context,
    details: { value: renderValue(value) },
  });
}

/**
 * Validate a POSIX path relative to a root: no empty/current/parent segment,
 * no absolute path, no Windows separator, no NUL, no control characters.
 */
function assertSafeRelativePath(
  value: string,
  label: string,
  context: RegistryErrorContext,
): string {
  if (value.length === 0 || value.length > REGISTRY_LIMITS.maxPathLength) {
    invalidPath(`${label} must be a non-empty path of at most ${REGISTRY_LIMITS.maxPathLength} characters`, value, context);
  }
  if (value.includes("\0")) invalidPath(`${label} must not contain a NUL byte`, value, context);
  if (value.includes("\\")) invalidPath(`${label} must use POSIX separators`, value, context);
  if (value.startsWith("/") || /^[A-Za-z]:/.test(value)) {
    invalidPath(`${label} must be relative`, value, context);
  }
  if (hasControlCharacter(value)) invalidPath(`${label} must not contain control characters`, value, context);
  if (value.endsWith("/")) invalidPath(`${label} must not end with a separator`, value, context);
  for (const segment of value.split("/")) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      invalidPath(`${label} must not contain empty, current or parent segments`, value, context);
    }
    if (!SAFE_PATH_SEGMENT.test(segment)) {
      invalidPath(`${label} segments must be ASCII names without control characters`, value, context);
    }
  }
  return value;
}

/** Validate an allowed-path prefix: like a safe path but a trailing slash is allowed. */
function assertAllowedPathPrefix(
  value: string,
  label: string,
  context: RegistryErrorContext,
): string {
  if (value.length === 0 || value.length > REGISTRY_LIMITS.maxPathLength) {
    invalidPath(`${label} must be a non-empty path of at most ${REGISTRY_LIMITS.maxPathLength} characters`, value, context);
  }
  if (value.includes("\0") || value.includes("\\") || value.startsWith("/") || /^[A-Za-z]:/.test(value)) {
    invalidPath(`${label} must be a relative POSIX path`, value, context);
  }
  if (hasControlCharacter(value)) invalidPath(`${label} must not contain control characters`, value, context);
  const trimmed = value.endsWith("/") ? value.slice(0, -1) : value;
  if (trimmed.length === 0) invalidPath(`${label} must not be the root`, value, context);
  for (const segment of trimmed.split("/")) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      invalidPath(`${label} must not contain empty, current or parent segments`, value, context);
    }
    if (!SAFE_PATH_SEGMENT.test(segment)) {
      invalidPath(`${label} segments must be ASCII names without control characters`, value, context);
    }
  }
  return value;
}

function isAllowedPath(path: string, allowed: readonly string[]): boolean {
  for (const prefix of allowed) {
    if (prefix.endsWith("/")) {
      if (path.startsWith(prefix)) return true;
    } else if (path === prefix || path.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

const IPV4_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** True for every IPv4 range that is not globally routable public space. */
function isNonPublicIpv4(address: string): boolean {
  const parts = address.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return true;
  }
  const [a = 0, b = 0, c = 0] = parts;
  if (a === 0) return true; // unspecified / this network
  if (a === 10) return true; // private
  if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments
  if (a === 192 && b === 168) return true; // private
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a >= 224) return true; // multicast, reserved and broadcast
  return false;
}

/** True for IPv6 ranges that are not globally routable public space. */
function isNonPublicIpv6(address: string): boolean {
  const host = address.toLowerCase();
  if (host === "::" || host === "::1") return true; // unspecified and loopback
  if (host.startsWith("::ffff:")) {
    const tail = host.slice("::ffff:".length).split(":").filter((part) => part.length > 0);
    if (tail.length !== 2) return true;
    const high = Number.parseInt(tail[0] ?? "", 16);
    const low = Number.parseInt(tail[1] ?? "", 16);
    if (!Number.isSafeInteger(high) || !Number.isSafeInteger(low)) return true;
    return isNonPublicIpv4(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`);
  }
  const first = Number.parseInt(host.split(":")[0] || "0", 16);
  if (!Number.isSafeInteger(first)) return true;
  if ((first & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((first & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((first & 0xff00) === 0xff00) return true; // multicast ff00::/8
  return false;
}

/**
 * A public host is a multi-label DNS name or a globally routable IP literal.
 * Single-label names, `localhost`, and private, loopback, link-local,
 * unspecified, multicast or reserved IP ranges are rejected. DNS resolution,
 * rebinding and reachability are deliberately not checked here: they need the
 * network and belong to the future updater, never to offline validation.
 */
function isPublicHostname(hostname: string): boolean {
  const host =
    hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  if (host.length === 0) return false;
  if (host === "localhost" || host.endsWith(".localhost")) return false;
  if (IPV4_PATTERN.test(host)) return !isNonPublicIpv4(host);
  if (host.includes(":")) return !isNonPublicIpv6(host);
  return host.includes(".");
}

function validateHttpsUrl(value: string, field: string, line: number | null): string {
  if (value.length === 0 || value.length > REGISTRY_LIMITS.maxStringLength) {
    throw new RegistryError("INSECURE_URL", `${field} must be a non-empty HTTPS URL`, { field, line });
  }
  if (value !== value.trim() || hasControlCharacter(value) || value.includes("\\")) {
    throw new RegistryError("INSECURE_URL", `${field} must be a plain HTTPS URL without whitespace or control characters`, { field, line });
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new RegistryError("INSECURE_URL", `${field} must be an absolute HTTPS URL`, { field, line });
  }
  if (url.protocol !== "https:") {
    throw new RegistryError("INSECURE_URL", `${field} must use https`, { field, line, details: { protocol: url.protocol } });
  }
  if (url.hostname.length === 0) {
    throw new RegistryError("INSECURE_URL", `${field} must have a host`, { field, line });
  }
  if (url.username !== "" || url.password !== "") {
    throw new RegistryError("INSECURE_URL", `${field} must not contain credentials`, { field, line });
  }
  if (url.port !== "") {
    throw new RegistryError("INSECURE_URL", `${field} must not declare a non-default port`, { field, line, details: { port: url.port } });
  }
  if (value !== url.href) {
    throw new RegistryError("INSECURE_URL", `${field} must be in canonical serialized form`, {
      field,
      line,
      details: { canonical: url.href },
    });
  }
  if (!isPublicHostname(url.hostname)) {
    throw new RegistryError("INSECURE_URL", `${field} must name a public host`, {
      field,
      line,
      details: { hostname: url.hostname },
    });
  }
  return value;
}

function validateLicenseValue(value: string, field: string, line: number | null): string {
  if (
    value.length === 0 ||
    value.length > 128 ||
    value !== value.trim() ||
    !LICENSE_PATTERN.test(value) ||
    !/[A-Za-z0-9]/.test(value)
  ) {
    throw new RegistryError("INVALID_FIELD", `${field} must be a non-empty SPDX-shaped licence expression`, { field, line });
  }
  const classification = classifyLicense(value);
  if (classification === "blocked") {
    throw new RegistryError("LICENSE_NOT_ALLOWED", `${field} ${JSON.stringify(value)} is outside the allowed licence policy`, {
      field,
      line,
      details: { license: value, classification },
    });
  }
  return value;
}

function validateDateValue(
  value: string,
  field: string,
  code: RegistryErrorCode,
  path: string | null,
): string {
  const match = DATE_PATTERN.exec(value);
  if (match === null) {
    throw new RegistryError(code, `${field} must be an ISO-8601 date (YYYY-MM-DD)`, { path, field });
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 2000 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) {
    throw new RegistryError(code, `${field} must be a real calendar date between 2000-01-01 and 9999-12-31`, { path, field });
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new RegistryError(code, `${field} must be a real calendar date`, { path, field });
  }
  return value;
}

function assertPlainString(
  value: string,
  field: string,
  line: number | null,
  maxLength: number,
  code: RegistryErrorCode = "INVALID_FIELD",
): string {
  if (value.length === 0 || value.trim().length === 0) {
    throw new RegistryError(code, `${field} must not be empty`, { field, line });
  }
  if (value !== value.trim()) {
    throw new RegistryError(code, `${field} must not have leading or trailing whitespace`, { field, line });
  }
  if (value.length > maxLength) {
    throw new RegistryError(code, `${field} is longer than ${maxLength} characters`, { field, line, details: { maxLength } });
  }
  if (hasControlCharacter(value)) {
    throw new RegistryError(code, `${field} must not contain control characters`, { field, line });
  }
  return value;
}

function assertSlug(value: string, field: string, line: number | null, maxLength = 64): string {
  assertPlainString(value, field, line, maxLength);
  if (!SLUG_PATTERN.test(value)) {
    throw new RegistryError("INVALID_FIELD", `${field} must be a lowercase slug`, { field, line });
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* TOML subset parser                                                  */
/* ------------------------------------------------------------------ */

type TomlValue = string | readonly string[];

interface TomlEntry {
  readonly value: TomlValue;
  readonly line: number;
}

interface TomlTable {
  readonly line: number;
  readonly entries: ReadonlyMap<string, TomlEntry>;
}

const SOURCE_FIELDS = [
  "id",
  "title",
  "package",
  "kind",
  "url",
  "repo",
  "license",
  "paths",
  "ref_policy",
  "trust",
  "ingest",
] as const;

const REQUIRED_SOURCE_FIELDS = [
  "id",
  "title",
  "package",
  "kind",
  "url",
  "license",
  "paths",
  "ref_policy",
  "trust",
  "ingest",
] as const;

const SOURCE_FIELD_SET: ReadonlySet<string> = new Set(SOURCE_FIELDS);
const SOURCE_KIND_SET: ReadonlySet<string> = new Set(SOURCE_KINDS);
const REF_POLICY_SET: ReadonlySet<string> = new Set(REF_POLICIES);
const TRUST_LEVEL_SET: ReadonlySet<string> = new Set(TRUST_LEVELS);
const INGEST_MODE_SET: ReadonlySet<string> = new Set(INGEST_MODES);

function stripTomlComment(line: string): string {
  let inString = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (inString) {
      if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      continue;
    }
    if (character === "#") return line.slice(0, index);
  }
  return line;
}

function parseTomlString(raw: string, line: number, field: string): string {
  const value = raw.trim();
  if (value.startsWith('"""') || value.startsWith("'''")) {
    throw new RegistryError("UNSUPPORTED_TOML_SYNTAX", "multi-line strings are not supported in the registry subset", { field, line });
  }
  if (!value.startsWith('"')) {
    if (value.startsWith("'")) {
      throw new RegistryError("UNSUPPORTED_TOML_SYNTAX", "literal strings are not supported; use basic double-quoted strings", { field, line });
    }
    if (value.startsWith("{")) {
      throw new RegistryError("UNSUPPORTED_TOML_SYNTAX", "inline tables are not supported", { field, line });
    }
    if (value === "true" || value === "false") {
      throw new RegistryError("UNSUPPORTED_TOML_SYNTAX", "booleans are not supported in the registry subset", { field, line });
    }
    if (/^[+-]?\d/.test(value)) {
      throw new RegistryError("UNSUPPORTED_TOML_SYNTAX", "numbers are not supported in the registry subset", { field, line });
    }
    throw new RegistryError("REGISTRY_SYNTAX", "values must be double-quoted strings or arrays of strings", { field, line });
  }
  if (value.length < 2 || !value.endsWith('"')) {
    throw new RegistryError("REGISTRY_SYNTAX", "quoted value is not terminated", { field, line });
  }
  const inner = value.slice(1, -1);
  if (inner.includes('"')) {
    throw new RegistryError("REGISTRY_SYNTAX", "embedded quotes are not supported", { field, line });
  }
  if (inner.includes("\\")) {
    throw new RegistryError("UNSUPPORTED_TOML_SYNTAX", "escapes are not supported in the registry subset", { field, line });
  }
  if (inner.includes("\0") || hasControlCharacter(inner)) {
    throw new RegistryError("REGISTRY_SYNTAX", "string values must not contain control characters", { field, line });
  }
  return inner;
}

function splitTomlArray(inner: string, line: number, field: string): readonly string[] {
  if (inner.trim().length === 0) return Object.freeze([]);
  const items: string[] = [];
  let current = "";
  let inString = false;
  for (const character of inner) {
    if (inString) {
      current += character;
      if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      current += character;
      continue;
    }
    if (character === ",") {
      items.push(current);
      current = "";
      continue;
    }
    current += character;
  }
  items.push(current);
  if (inString) {
    throw new RegistryError("REGISTRY_SYNTAX", "array string is not terminated", { field, line });
  }
  const values: string[] = [];
  for (const item of items) {
    if (item.trim().length === 0) {
      throw new RegistryError("REGISTRY_SYNTAX", "array items must not be empty (trailing comma?)", { field, line });
    }
    values.push(parseTomlString(item, line, field));
  }
  return Object.freeze(values);
}

function parseTomlValue(raw: string, line: number, field: string): TomlValue {
  const value = raw.trim();
  if (value.startsWith("[")) {
    if (!value.endsWith("]")) {
      throw new RegistryError("REGISTRY_SYNTAX", "array value is not terminated", { field, line });
    }
    const inner = value.slice(1, -1);
    if (inner.includes("[") || inner.includes("]")) {
      throw new RegistryError("UNSUPPORTED_TOML_SYNTAX", "nested arrays are not supported", { field, line });
    }
    return splitTomlArray(inner, line, field);
  }
  return parseTomlString(value, line, field);
}

function parseTomlTables(text: string): readonly TomlTable[] {
  const lines = text.split("\n");
  const tables: { line: number; entries: Map<string, TomlEntry> }[] = [];
  let current: { line: number; entries: Map<string, TomlEntry> } | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? "";
    const lineNumber = index + 1;
    const line = stripTomlComment(rawLine).trim();
    if (line.length === 0) continue;

    if (line === "[[source]]") {
      current = { line: lineNumber, entries: new Map() };
      tables.push(current);
      continue;
    }
    if (line.startsWith("[[")) {
      throw new RegistryError("REGISTRY_SYNTAX", "only [[source]] tables are supported", { line: lineNumber });
    }
    if (line.startsWith("[")) {
      throw new RegistryError("UNSUPPORTED_TOML_SYNTAX", "standard tables are not supported; use [[source]]", { line: lineNumber });
    }
    if (current === null) {
      throw new RegistryError("REGISTRY_SYNTAX", "entries must appear inside a [[source]] table", { line: lineNumber });
    }
    const equals = line.indexOf("=");
    if (equals <= 0) {
      throw new RegistryError("REGISTRY_SYNTAX", "line is not a key = value entry", { line: lineNumber });
    }
    const key = line.slice(0, equals).trim();
    const rawValue = line.slice(equals + 1);
    if (FORBIDDEN_KEYS.has(key)) {
      throw new RegistryError("FORBIDDEN_KEY", `field ${JSON.stringify(key)} is not allowed`, { field: key, line: lineNumber });
    }
    if (/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/.test(key)) {
      throw new RegistryError("UNSUPPORTED_TOML_SYNTAX", "dotted keys are not supported in the registry subset", { line: lineNumber });
    }
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(key)) {
      throw new RegistryError("REGISTRY_SYNTAX", "keys must match [A-Za-z][A-Za-z0-9_-]*", { line: lineNumber });
    }
    if (current.entries.has(key)) {
      throw new RegistryError("DUPLICATE_KEY", `field ${JSON.stringify(key)} is declared twice`, { field: key, line: lineNumber });
    }
    current.entries.set(key, { value: parseTomlValue(rawValue, lineNumber, key), line: lineNumber });
  }
  return tables;
}

/* ------------------------------------------------------------------ */
/* Registry validation                                                 */
/* ------------------------------------------------------------------ */

function tomlString(entries: ReadonlyMap<string, TomlEntry>, field: string, tableLine: number): string {
  const entry = entries.get(field);
  if (entry === undefined) {
    throw new RegistryError("MISSING_FIELD", `field ${JSON.stringify(field)} is required`, { field, line: tableLine });
  }
  if (typeof entry.value !== "string") {
    throw new RegistryError("INVALID_FIELD", `field ${JSON.stringify(field)} must be a single-line string`, { field, line: entry.line });
  }
  return entry.value;
}

function tomlStringArray(entries: ReadonlyMap<string, TomlEntry>, field: string, tableLine: number): readonly string[] {
  const entry = entries.get(field);
  if (entry === undefined) {
    throw new RegistryError("MISSING_FIELD", `field ${JSON.stringify(field)} is required`, { field, line: tableLine });
  }
  if (typeof entry.value === "string") {
    throw new RegistryError("INVALID_FIELD", `field ${JSON.stringify(field)} must be an array of strings`, { field, line: entry.line });
  }
  return entry.value;
}

function optionalTomlString(entries: ReadonlyMap<string, TomlEntry>, field: string): { value: string; line: number } | null {
  const entry = entries.get(field);
  if (entry === undefined) return null;
  if (typeof entry.value !== "string") {
    throw new RegistryError("INVALID_FIELD", `field ${JSON.stringify(field)} must be a single-line string`, { field, line: entry.line });
  }
  return { value: entry.value, line: entry.line };
}

function tomlEnum<T extends string>(
  entries: ReadonlyMap<string, TomlEntry>,
  field: string,
  tableLine: number,
  allowed: ReadonlySet<string>,
  code: RegistryErrorCode,
): T {
  const value = tomlString(entries, field, tableLine);
  const entry = entries.get(field);
  const line = entry?.line ?? tableLine;
  if (!allowed.has(value)) {
    throw new RegistryError(code, `unknown ${field} ${JSON.stringify(value)}`, {
      field,
      line,
      details: { allowed: Object.freeze([...allowed].sort(compareStrings)) },
    });
  }
  return value as T;
}

function validateSourceTable(table: TomlTable): SourceDeclaration {
  const entries = table.entries;
  for (const key of [...entries.keys()].sort(compareStrings)) {
    if (!SOURCE_FIELD_SET.has(key)) {
      throw new RegistryError("UNKNOWN_FIELD", `field ${JSON.stringify(key)} is not supported for a source`, {
        field: key,
        line: entries.get(key)?.line ?? table.line,
      });
    }
  }
  for (const field of REQUIRED_SOURCE_FIELDS) {
    if (!entries.has(field)) {
      throw new RegistryError("MISSING_FIELD", `field ${JSON.stringify(field)} is required`, { field, line: table.line });
    }
  }

  const id = assertSlug(tomlString(entries, "id", table.line), "id", entries.get("id")?.line ?? table.line);
  const title = assertPlainString(
    tomlString(entries, "title", table.line),
    "title",
    entries.get("title")?.line ?? table.line,
    REGISTRY_LIMITS.maxTitleLength,
  );
  const packageName = assertSlug(
    tomlString(entries, "package", table.line),
    "package",
    entries.get("package")?.line ?? table.line,
  );
  const kind = tomlEnum<SourceKind>(entries, "kind", table.line, SOURCE_KIND_SET, "UNKNOWN_SOURCE_KIND");
  const url = validateHttpsUrl(tomlString(entries, "url", table.line), "url", entries.get("url")?.line ?? table.line);
  const repoEntry = optionalTomlString(entries, "repo");
  const repo = repoEntry === null ? null : validateHttpsUrl(repoEntry.value, "repo", repoEntry.line);
  const license = validateLicenseValue(
    tomlString(entries, "license", table.line),
    "license",
    entries.get("license")?.line ?? table.line,
  );
  const pathValues = tomlStringArray(entries, "paths", table.line);
  const pathLine = entries.get("paths")?.line ?? table.line;
  if (pathValues.length === 0) {
    throw new RegistryError("INVALID_FIELD", "paths must declare at least one allowed path", { field: "paths", line: pathLine });
  }
  if (pathValues.length > REGISTRY_LIMITS.maxPathsPerSource) {
    throw new RegistryError("INVALID_FIELD", `paths is limited to ${REGISTRY_LIMITS.maxPathsPerSource} entries`, {
      field: "paths",
      line: pathLine,
      details: { maxPaths: REGISTRY_LIMITS.maxPathsPerSource },
    });
  }
  const seenPaths = new Set<string>();
  const paths: string[] = [];
  for (const value of pathValues) {
    assertAllowedPathPrefix(value, "paths", { field: "paths", line: pathLine });
    if (seenPaths.has(value)) {
      throw new RegistryError("INVALID_FIELD", `paths declares ${JSON.stringify(value)} twice`, { field: "paths", line: pathLine });
    }
    seenPaths.add(value);
    paths.push(value);
  }

  const refPolicy = tomlEnum<RefPolicy>(entries, "ref_policy", table.line, REF_POLICY_SET, "UNKNOWN_REF_POLICY");
  const trust = tomlEnum<TrustLevel>(entries, "trust", table.line, TRUST_LEVEL_SET, "UNKNOWN_TRUST_LEVEL");
  const ingest = tomlEnum<IngestMode>(entries, "ingest", table.line, INGEST_MODE_SET, "UNKNOWN_INGEST_MODE");

  if (refPolicy === "pinned-commit" && repo === null) {
    throw new RegistryError("INVALID_FIELD", "ref_policy pinned-commit requires a repo", {
      field: "ref_policy",
      line: entries.get("ref_policy")?.line ?? table.line,
    });
  }

  return Object.freeze({
    id,
    title,
    package: packageName,
    kind,
    url,
    repo,
    license,
    paths: Object.freeze([...paths].sort(compareStrings)),
    refPolicy,
    trust,
    ingest,
  });
}

/**
 * Parse and validate `registry.toml`.
 *
 * Every declaration is validated field by field; sources are returned sorted
 * by stable ID so document order never affects the result.
 */
export function parseRegistry(text: string): SourceRegistry {
  if (typeof text !== "string") {
    throw new RegistryError("REGISTRY_INVALID_ENCODING", "registry must be text", {});
  }
  if (text.includes("\0")) {
    throw new RegistryError("REGISTRY_INVALID_ENCODING", "registry contains a NUL byte", {});
  }
  if (Buffer.byteLength(text, "utf8") > REGISTRY_LIMITS.maxRegistryBytes) {
    throw new RegistryError("REGISTRY_TOO_LARGE", "registry exceeds the supported size limit", {
      details: { maxBytes: REGISTRY_LIMITS.maxRegistryBytes },
    });
  }
  const tables = parseTomlTables(text);
  if (tables.length === 0) {
    throw new RegistryError("REGISTRY_SYNTAX", "registry must declare at least one [[source]]", {});
  }
  if (tables.length > REGISTRY_LIMITS.maxSources) {
    throw new RegistryError("REGISTRY_TOO_LARGE", "registry declares too many sources", {
      details: { maxSources: REGISTRY_LIMITS.maxSources },
    });
  }

  const declarations: SourceDeclaration[] = [];
  const linesById = new Map<string, number[]>();
  for (const table of tables) {
    const declaration = validateSourceTable(table);
    declarations.push(declaration);
    const lines = linesById.get(declaration.id) ?? [];
    lines.push(table.line);
    linesById.set(declaration.id, lines);
  }
  for (const id of [...linesById.keys()].sort(compareStrings)) {
    const lines = linesById.get(id) ?? [];
    if (lines.length > 1) {
      throw new RegistryError("DUPLICATE_SOURCE_ID", `source id ${JSON.stringify(id)} is declared more than once`, {
        field: "id",
        details: { id, lines: Object.freeze(lines.map((line) => String(line))) },
      });
    }
  }

  declarations.sort((left, right) => compareStrings(left.id, right.id));
  const sources = Object.freeze(declarations);
  return Object.freeze({
    sources,
    sourceIds: Object.freeze(sources.map((source) => source.id)),
  });
}

/** Look up one source by ID, or `null` when it is not declared. */
export function getSource(registry: SourceRegistry, id: string): SourceDeclaration | null {
  for (const source of registry.sources) {
    if (source.id === id) return source;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Lockfile validation                                                 */
/* ------------------------------------------------------------------ */

const LOCK_ROOT_FIELDS: ReadonlySet<string> = new Set(["schema_version", "sources"]);
const LOCK_ENTRY_FIELDS: ReadonlySet<string> = new Set([
  "id",
  "version",
  "commit",
  "retrieved_at",
  "content_sha256",
  "snapshot_path",
  "files",
]);
const LOCK_ENTRY_REQUIRED = ["id", "version", "retrieved_at", "content_sha256", "snapshot_path", "files"] as const;
const LOCK_FILE_FIELDS: ReadonlySet<string> = new Set(["path", "sha256", "bytes", "text"]);
const LOCK_FILE_REQUIRED = ["path", "sha256", "bytes", "text"] as const;

function assertJsonDepth(text: string): void {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (const character of text) {
    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (character === "\\") {
        escaped = true;
        continue;
      }
      if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      continue;
    }
    if (character === "{" || character === "[") {
      depth += 1;
      if (depth > REGISTRY_LIMITS.maxJsonDepth) {
        throw new RegistryError("LOCK_MALFORMED_JSON", "lockfile nesting exceeds the supported depth", {
          details: { maxDepth: REGISTRY_LIMITS.maxJsonDepth },
        });
      }
    } else if (character === "}" || character === "]") {
      depth -= 1;
    }
  }
}

function assertNoDuplicateJsonKeys(text: string): void {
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
        const current = stack[stack.length - 1];
        if (current !== null && current !== undefined) {
          const key = JSON.parse(token) as string;
          if (current.has(key)) {
            throw new RegistryError("LOCK_MALFORMED_JSON", `duplicate object key ${JSON.stringify(key)}`, {
              details: { key },
            });
          }
          current.add(key);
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

type JsonRecord = Record<string, unknown>;

function asJsonRecord(value: unknown, message: string, path: string): JsonRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new RegistryError("LOCK_INVALID_FIELD", message, { path });
  }
  return value as JsonRecord;
}

function checkJsonFields(record: JsonRecord, allowed: ReadonlySet<string>, path: string): void {
  for (const key of Object.keys(record).sort(compareStrings)) {
    if (!allowed.has(key)) {
      throw new RegistryError("LOCK_UNKNOWN_FIELD", `field ${JSON.stringify(key)} is not supported`, { path, field: key });
    }
  }
}

function requireJsonField(record: JsonRecord, field: string, path: string): unknown {
  if (!Object.hasOwn(record, field)) {
    throw new RegistryError("LOCK_MISSING_FIELD", `field ${JSON.stringify(field)} is required`, { path, field });
  }
  return record[field];
}

function jsonString(record: JsonRecord, field: string, path: string): string {
  const value = record[field];
  if (typeof value !== "string") {
    throw new RegistryError("LOCK_INVALID_FIELD", `field ${JSON.stringify(field)} must be a string`, { path, field });
  }
  return value;
}

function jsonHex(record: JsonRecord, field: string, path: string, length: 40 | 64): string {
  const value = jsonString(record, field, path);
  const pattern = length === 64 ? SHA256_HEX : COMMIT_HEX;
  if (!pattern.test(value)) {
    throw new RegistryError("LOCK_INVALID_FIELD", `field ${JSON.stringify(field)} must be ${length} lowercase hexadecimal characters`, {
      path,
      field,
    });
  }
  return value;
}

function validateLockedFile(value: unknown, source: SourceDeclaration, entryPath: string, index: number): LockedFile {
  const record = asJsonRecord(value, `files[${index}] must be an object`, entryPath);
  checkJsonFields(record, LOCK_FILE_FIELDS, entryPath);
  for (const field of LOCK_FILE_REQUIRED) requireJsonField(record, field, entryPath);

  const rawPath = jsonString(record, "path", entryPath);
  assertSafeRelativePath(rawPath, "path", { path: entryPath, field: "path" });
  if (!isAllowedPath(rawPath, source.paths)) {
    throw new RegistryError("INVALID_PATH", `file path ${JSON.stringify(rawPath)} is outside the allowed paths of source ${JSON.stringify(source.id)}`, {
      path: entryPath,
      field: "path",
      details: { source: source.id, allowed: Object.freeze([...source.paths]) },
    });
  }
  const digest = jsonHex(record, "sha256", entryPath, 64);
  const bytes = record["bytes"];
  if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > REGISTRY_LIMITS.maxFileBytes) {
    throw new RegistryError("LOCK_INVALID_FIELD", `field "bytes" must be an integer between 0 and ${REGISTRY_LIMITS.maxFileBytes}`, {
      path: entryPath,
      field: "bytes",
    });
  }
  const text = record["text"];
  if (typeof text !== "boolean") {
    throw new RegistryError("LOCK_INVALID_FIELD", 'field "text" must be a boolean', { path: entryPath, field: "text" });
  }
  return Object.freeze({ path: rawPath, sha256: digest, bytes, text });
}

function validateLockEntry(value: unknown, index: number, registryById: ReadonlyMap<string, SourceDeclaration>): LockEntry {
  const entryPath = "registry.lock.json";
  const record = asJsonRecord(value, `sources[${index}] must be an object`, entryPath);
  checkJsonFields(record, LOCK_ENTRY_FIELDS, entryPath);
  for (const field of LOCK_ENTRY_REQUIRED) requireJsonField(record, field, entryPath);

  const id = jsonString(record, "id", entryPath);
  if (id.length === 0 || id.length > 64 || !SLUG_PATTERN.test(id)) {
    throw new RegistryError("LOCK_INVALID_FIELD", 'field "id" must be a lowercase slug of at most 64 characters', {
      path: entryPath,
      field: "id",
    });
  }
  const source = registryById.get(id);
  if (source === undefined) {
    throw new RegistryError("LOCK_SOURCE_UNKNOWN", `lock entry ${JSON.stringify(id)} has no registry source`, {
      path: entryPath,
      field: "id",
      details: { id },
    });
  }

  const version = assertPlainString(jsonString(record, "version", entryPath), "version", null, REGISTRY_LIMITS.maxVersionLength, "LOCK_INVALID_FIELD");

  let commit: string | null = null;
  if (Object.hasOwn(record, "commit")) {
    commit = jsonHex(record, "commit", entryPath, 40);
  }
  if (commit === null && (source.repo !== null || source.refPolicy === "pinned-commit")) {
    throw new RegistryError("LOCK_MISSING_FIELD", 'field "commit" is required for a source with a repository or a pinned-commit policy', {
      path: entryPath,
      field: "commit",
      details: { id },
    });
  }

  const retrievedAt = validateDateValue(jsonString(record, "retrieved_at", entryPath), "retrieved_at", "LOCK_INVALID_FIELD", entryPath);
  const contentSha256 = jsonHex(record, "content_sha256", entryPath, 64);
  const snapshotPath = assertSafeRelativePath(jsonString(record, "snapshot_path", entryPath), "snapshot_path", {
    path: entryPath,
    field: "snapshot_path",
  });

  const filesValue = record["files"];
  if (!Array.isArray(filesValue)) {
    throw new RegistryError("LOCK_INVALID_FIELD", 'field "files" must be an array', { path: entryPath, field: "files" });
  }
  if (filesValue.length === 0) {
    throw new RegistryError("LOCK_INVALID_FIELD", 'field "files" must list at least one file', { path: entryPath, field: "files" });
  }
  if (filesValue.length > REGISTRY_LIMITS.maxFilesPerSource) {
    throw new RegistryError("LOCK_INVALID_FIELD", `field "files" is limited to ${REGISTRY_LIMITS.maxFilesPerSource} entries`, {
      path: entryPath,
      field: "files",
      details: { maxFiles: REGISTRY_LIMITS.maxFilesPerSource },
    });
  }
  const files: LockedFile[] = [];
  const seenPaths = new Set<string>();
  for (let fileIndex = 0; fileIndex < filesValue.length; fileIndex += 1) {
    const file = validateLockedFile(filesValue[fileIndex], source, entryPath, fileIndex);
    if (seenPaths.has(file.path)) {
      throw new RegistryError("LOCK_INVALID_FIELD", `field "files" declares ${JSON.stringify(file.path)} twice`, {
        path: entryPath,
        field: "files",
        details: { file: file.path },
      });
    }
    seenPaths.add(file.path);
    files.push(file);
  }
  files.sort((left, right) => compareStrings(left.path, right.path));
  const frozenFiles = Object.freeze(files);
  const aggregate = aggregateContentSha256(frozenFiles);
  if (aggregate !== contentSha256) {
    throw new RegistryError("LOCK_INVALID_FIELD", "content_sha256 does not match the locked file list", {
      path: entryPath,
      field: "content_sha256",
      details: { expected: aggregate, actual: contentSha256 },
    });
  }

  return Object.freeze({
    id,
    version,
    commit,
    retrievedAt,
    contentSha256,
    snapshotPath,
    files: frozenFiles,
  });
}

/**
 * Aggregate hash of a locked file list.
 *
 * Exactly `SHA-256(UTF-8(concat(path + U+0000 + mode + U+0000 + bytes +
 * U+0000 + sha256 + LF)))` over files sorted by POSIX path, where `mode` is
 * `text` or `binary` and `bytes` is the size of the hashed representation.
 * It binds every path, hash mode, size and digest into one value, so changing
 * the text flag or the byte count changes the aggregate.
 */
export function aggregateContentSha256(files: readonly LockedFile[]): string {
  const sorted = [...files].sort((left, right) => compareStrings(left.path, right.path));
  let payload = "";
  for (const file of sorted) {
    const mode = file.text ? "text" : "binary";
    payload += `${file.path}\u0000${mode}\u0000${file.bytes}\u0000${file.sha256}\n`;
  }
  return sha256(payload);
}

/**
 * Parse and validate `registry.lock.json` against a registry.
 *
 * The correspondence is exact in both directions: every registry source has
 * exactly one lock entry and no lock entry exists without a registry source.
 */
export function parseLockfile(text: string, registry: SourceRegistry): SourceLock {
  if (typeof text !== "string") {
    throw new RegistryError("LOCK_INVALID_ENCODING", "lockfile must be text", {});
  }
  if (text.includes("\0")) {
    throw new RegistryError("LOCK_INVALID_ENCODING", "lockfile contains a NUL byte", {});
  }
  if (Buffer.byteLength(text, "utf8") > REGISTRY_LIMITS.maxLockBytes) {
    throw new RegistryError("LOCK_TOO_LARGE", "lockfile exceeds the supported size limit", {
      details: { maxBytes: REGISTRY_LIMITS.maxLockBytes },
    });
  }
  assertJsonDepth(text);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new RegistryError("LOCK_MALFORMED_JSON", "lockfile is not valid JSON", { path: "registry.lock.json" });
  }
  assertNoDuplicateJsonKeys(text);

  const root = asJsonRecord(parsed, "lockfile root must be an object", "registry.lock.json");
  checkJsonFields(root, LOCK_ROOT_FIELDS, "registry.lock.json");
  requireJsonField(root, "schema_version", "registry.lock.json");
  requireJsonField(root, "sources", "registry.lock.json");
  if (root["schema_version"] !== 1) {
    throw new RegistryError("LOCK_INVALID_FIELD", 'field "schema_version" must be the integer 1', {
      path: "registry.lock.json",
      field: "schema_version",
    });
  }
  const sourcesValue = root["sources"];
  if (!Array.isArray(sourcesValue)) {
    throw new RegistryError("LOCK_INVALID_FIELD", 'field "sources" must be an array', {
      path: "registry.lock.json",
      field: "sources",
    });
  }
  if (sourcesValue.length === 0) {
    throw new RegistryError("LOCK_INVALID_FIELD", 'field "sources" must list at least one source', {
      path: "registry.lock.json",
      field: "sources",
    });
  }
  if (sourcesValue.length > REGISTRY_LIMITS.maxSources) {
    throw new RegistryError("LOCK_TOO_LARGE", "lockfile declares too many sources", {
      path: "registry.lock.json",
      details: { maxSources: REGISTRY_LIMITS.maxSources },
    });
  }

  const registryById = new Map(registry.sources.map((source) => [source.id, source]));
  const entries: LockEntry[] = [];
  const seenIds = new Set<string>();
  const seenSnapshotPaths = new Set<string>();
  for (let index = 0; index < sourcesValue.length; index += 1) {
    const entry = validateLockEntry(sourcesValue[index], index, registryById);
    if (seenIds.has(entry.id)) {
      throw new RegistryError("LOCK_DUPLICATE_SOURCE_ID", `lock entry ${JSON.stringify(entry.id)} is declared more than once`, {
        path: "registry.lock.json",
        field: "id",
        details: { id: entry.id },
      });
    }
    seenIds.add(entry.id);
    if (seenSnapshotPaths.has(entry.snapshotPath)) {
      throw new RegistryError("LOCK_INVALID_FIELD", `snapshot_path ${JSON.stringify(entry.snapshotPath)} is declared more than once`, {
        path: "registry.lock.json",
        field: "snapshot_path",
        details: { snapshotPath: entry.snapshotPath },
      });
    }
    seenSnapshotPaths.add(entry.snapshotPath);
    entries.push(entry);
  }
  for (const source of registry.sources) {
    if (!seenIds.has(source.id)) {
      throw new RegistryError("LOCK_SOURCE_MISSING", `registry source ${JSON.stringify(source.id)} has no lock entry`, {
        path: "registry.lock.json",
        field: "id",
        details: { id: source.id },
      });
    }
  }
  entries.sort((left, right) => compareStrings(left.id, right.id));
  return Object.freeze({ schemaVersion: 1, sources: Object.freeze(entries) });
}

/* ------------------------------------------------------------------ */
/* Canonical serialization                                             */
/* ------------------------------------------------------------------ */

/**
 * Canonical lockfile text: sources sorted by ID, files sorted by path, fixed
 * key order, two-space indentation, LF endings and a final newline.
 */
export function serializeLock(lock: SourceLock): string {
  const sources = [...lock.sources]
    .sort((left, right) => compareStrings(left.id, right.id))
    .map((entry) => {
      const files = [...entry.files]
        .sort((left, right) => compareStrings(left.path, right.path))
        .map((file) => ({
          path: file.path,
          sha256: file.sha256,
          bytes: file.bytes,
          text: file.text,
        }));
      const base = {
        id: entry.id,
        version: entry.version,
        ...(entry.commit === null ? {} : { commit: entry.commit }),
        retrieved_at: entry.retrievedAt,
        content_sha256: entry.contentSha256,
        snapshot_path: entry.snapshotPath,
        files,
      };
      return base;
    });
  const document = { schema_version: 1, sources };
  return `${JSON.stringify(document, null, 2)}\n`;
}

/* ------------------------------------------------------------------ */
/* File loading                                                        */
/* ------------------------------------------------------------------ */

function decodeUtf8File(bytes: Buffer, code: RegistryErrorCode, path: string | null): string {
  try {
    // Preserve a leading BOM in the decoder and remove exactly one here, so a
    // second BOM remains visible and is rejected instead of silently dropped.
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return text.startsWith("\uFEFF") ? text.slice(1) : text;
  } catch {
    throw new RegistryError(code, "file is not valid UTF-8", { path });
  }
}

function readInputFile(
  path: string,
  maxBytes: number,
  notFoundCode: RegistryErrorCode,
  readCode: RegistryErrorCode,
  tooLargeCode: RegistryErrorCode,
  encodingCode: RegistryErrorCode,
): string {
  const shown = displayPath(path);
  // One no-follow open plus fstat replaces lstat+read: a file swapped for a
  // symbolic link between the check and the read can never redirect it.
  let bytes: Uint8Array;
  try {
    bytes = readFileNoFollow(path, maxBytes);
  } catch (error) {
    if (isFsSafeError(error)) {
      if (error.code === "NOT_FOUND") {
        throw new RegistryError(notFoundCode, "file does not exist", { path: shown });
      }
      if (error.code === "SYMLINK_NOT_ALLOWED") {
        throw new RegistryError("SYMLINK_NOT_ALLOWED", "symbolic links are not allowed for registry input", { path: shown });
      }
      if (error.code === "TOO_LARGE") {
        throw new RegistryError(tooLargeCode, "file exceeds the supported size limit", { path: shown, details: { maxBytes } });
      }
      throw new RegistryError(readCode, "file cannot be read", { path: shown });
    }
    throw error;
  }
  return decodeUtf8File(Buffer.from(bytes), encodingCode, shown);
}

/** Load and validate `registry.toml` from disk. */
export function loadRegistryFile(path: string): SourceRegistry {
  return parseRegistry(
    readInputFile(
      path,
      REGISTRY_LIMITS.maxRegistryBytes,
      "REGISTRY_NOT_FOUND",
      "REGISTRY_READ_FAILED",
      "REGISTRY_TOO_LARGE",
      "REGISTRY_INVALID_ENCODING",
    ),
  );
}

/** Load and validate `registry.lock.json` from disk against a registry. */
export function loadLockfileFile(path: string, registry: SourceRegistry): SourceLock {
  return parseLockfile(
    readInputFile(
      path,
      REGISTRY_LIMITS.maxLockBytes,
      "LOCK_NOT_FOUND",
      "LOCK_READ_FAILED",
      "LOCK_TOO_LARGE",
      "LOCK_INVALID_ENCODING",
    ),
    registry,
  );
}

/** Load the canonical registry and lockfile pair. */
export function loadSourceRegistry(registryPath: string, lockPath: string): SourceRegistryBundle {
  const registry = loadRegistryFile(registryPath);
  const lock = loadLockfileFile(lockPath, registry);
  return Object.freeze({ registry, lock });
}

/* ------------------------------------------------------------------ */
/* Corpus source resolution                                            */
/* ------------------------------------------------------------------ */

/**
 * Resolve every source ID carried by the corpus against the registry.
 *
 * Returns the sorted unique resolved IDs. An unknown ID fails with
 * `UNKNOWN_SOURCE` naming the first document (sorted deterministically), so
 * no corpus source can be silently untracked.
 */
export function resolveCorpusSources(corpus: Corpus, registry: SourceRegistry): readonly string[] {
  const known = new Set(registry.sources.map((source) => source.id));
  const references: { source: string; path: string }[] = [];
  for (const skill of corpus.skills) {
    for (const source of skill.sources) references.push({ source, path: skill.path });
  }
  for (const reference of corpus.references) {
    for (const source of reference.sources) references.push({ source, path: reference.path });
  }
  references.sort(
    (left, right) => compareStrings(left.source, right.source) || compareStrings(left.path, right.path),
  );
  for (const reference of references) {
    if (!known.has(reference.source)) {
      throw new RegistryError("UNKNOWN_SOURCE", `source ${JSON.stringify(reference.source)} is not declared in the registry`, {
        path: reference.path,
        field: "sources",
        details: { source: reference.source },
      });
    }
  }
  return Object.freeze([...new Set(references.map((reference) => reference.source))].sort(compareStrings));
}

/* ------------------------------------------------------------------ */
/* Locked content verification                                         */
/* ------------------------------------------------------------------ */

function resolveSnapshotRoot(root: string): string {
  if (typeof root !== "string" || root.length === 0) {
    throw new RegistryError("LOCK_SNAPSHOT_MISSING", "snapshot root must be a non-empty path", {});
  }
  let real: string;
  try {
    real = realpathSync(root);
  } catch {
    throw new RegistryError("LOCK_SNAPSHOT_MISSING", "snapshot root does not exist", {});
  }
  let stats: Stats;
  try {
    stats = lstatSync(real);
  } catch {
    throw new RegistryError("LOCK_SNAPSHOT_MISSING", "snapshot root does not exist", {});
  }
  if (!stats.isDirectory()) {
    throw new RegistryError("LOCK_SNAPSHOT_MISSING", "snapshot root is not a directory", {});
  }
  return real;
}

function resolveSnapshotDirectory(root: string, relativePath: string): string {
  let current = root;
  const segments = relativePath.split("/");
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment === undefined) continue;
    current = join(current, segment);
    let stats: Stats;
    try {
      stats = lstatSync(current);
    } catch {
      throw new RegistryError("LOCK_SNAPSHOT_MISSING", "snapshot path does not exist", { path: relativePath });
    }
    if (stats.isSymbolicLink()) {
      throw new RegistryError("SYMLINK_NOT_ALLOWED", "symbolic links are not allowed in a snapshot", { path: relativePath });
    }
    if (index < segments.length - 1 && !stats.isDirectory()) {
      throw new RegistryError("LOCK_SNAPSHOT_MISSING", "snapshot path is not a directory", { path: relativePath });
    }
    if (index === segments.length - 1 && !stats.isDirectory()) {
      throw new RegistryError("LOCK_SNAPSHOT_MISSING", "snapshot path is not a directory", { path: relativePath });
    }
  }
  const real = realpathSync(current);
  if (real !== root && !real.startsWith(`${root}${sep}`)) {
    throw new RegistryError("INVALID_PATH", "snapshot path escapes the snapshot root", { path: relativePath });
  }
  return real;
}

function walkSnapshotFiles(root: string, relativeDirectory: string): readonly string[] {
  const absolute = join(root, ...relativeDirectory.split("/"));
  let entries;
  try {
    entries = [...readdirSync(absolute, { withFileTypes: true })].sort((left, right) =>
      compareStrings(left.name, right.name),
    );
  } catch {
    throw new RegistryError("UNEXPECTED_ENTRY", "snapshot directory cannot be read", { path: relativeDirectory });
  }
  const files: string[] = [];
  for (const entry of entries) {
    const relative = relativeDirectory === "" ? entry.name : `${relativeDirectory}/${entry.name}`;
    if (entry.isSymbolicLink()) {
      throw new RegistryError("SYMLINK_NOT_ALLOWED", "symbolic links are not allowed in a snapshot", { path: relative });
    }
    if (entry.isDirectory()) {
      files.push(...walkSnapshotFiles(root, relative));
      continue;
    }
    if (!entry.isFile()) {
      throw new RegistryError("UNEXPECTED_ENTRY", "expected a regular file", { path: relative });
    }
    files.push(relative);
  }
  return files.sort(compareStrings);
}

interface HashedFile {
  readonly sha256: string;
  readonly bytes: number;
}

function hashLockedFile(bytes: Buffer, text: boolean, relativePath: string): HashedFile {
  if (!text) return { sha256: sha256(bytes), bytes: bytes.byteLength };
  const decoded = decodeTextBytes(bytes);
  if (decoded === null) {
    throw new RegistryError("CONTENT_INVALID_ENCODING", "locked text content is not valid UTF-8 text", {
      path: relativePath,
    });
  }
  const normalized = normalizeText(decoded);
  return {
    sha256: sha256(normalized),
    bytes: Buffer.byteLength(normalized, "utf8"),
  };
}

/**
 * Verify locked content against a snapshot root.
 *
 * For every lock entry: the snapshot directory must exist, contain exactly
 * the locked files (no extras, no missing files), with no symbolic links, no
 * path escapes, the recorded raw size and the recorded SHA-256. Any changed
 * byte, missing file, extra file or extra lock entry fails closed.
 */
export function verifyLockedContent(
  root: string,
  registry: SourceRegistry,
  lock: SourceLock,
): LockVerification {
  const realRoot = resolveSnapshotRoot(root);
  const registryById = new Map(registry.sources.map((source) => [source.id, source]));
  const summary: VerifiedSource[] = [];
  const seenIds = new Set<string>();
  const seenSnapshotPaths = new Set<string>();
  let fileCount = 0;
  let byteCount = 0;

  for (const entry of [...lock.sources].sort((left, right) => compareStrings(left.id, right.id))) {
    if (!registryById.has(entry.id)) {
      throw new RegistryError("LOCK_SOURCE_UNKNOWN", `lock entry ${JSON.stringify(entry.id)} has no registry source`, {
        path: "registry.lock.json",
        field: "id",
        details: { id: entry.id },
      });
    }
    if (seenIds.has(entry.id)) {
      throw new RegistryError("LOCK_DUPLICATE_SOURCE_ID", `lock entry ${JSON.stringify(entry.id)} is declared more than once`, {
        path: "registry.lock.json",
        field: "id",
        details: { id: entry.id },
      });
    }
    seenIds.add(entry.id);
    if (seenSnapshotPaths.has(entry.snapshotPath)) {
      throw new RegistryError("LOCK_INVALID_FIELD", `snapshot_path ${JSON.stringify(entry.snapshotPath)} is declared more than once`, {
        path: "registry.lock.json",
        field: "snapshot_path",
        details: { snapshotPath: entry.snapshotPath },
      });
    }
    seenSnapshotPaths.add(entry.snapshotPath);
    const snapshotDirectory = resolveSnapshotDirectory(realRoot, entry.snapshotPath);
    const diskFiles = walkSnapshotFiles(snapshotDirectory, "");
    const diskSet = new Set(diskFiles);
    const lockedSet = new Set(entry.files.map((file) => file.path));
    const verifiedFiles: LockedFile[] = [];
    let sourceBytes = 0;

    for (const file of entry.files) {
      const relativePath = `${entry.snapshotPath}/${file.path}`;
      if (!diskSet.has(file.path)) {
        throw new RegistryError("CONTENT_MISSING", "locked file is missing from the snapshot", { path: relativePath });
      }
      const absolute = join(snapshotDirectory, ...file.path.split("/"));
      let stats: Stats;
      try {
        stats = lstatSync(absolute);
      } catch {
        throw new RegistryError("CONTENT_MISSING", "locked file is missing from the snapshot", { path: relativePath });
      }
      if (stats.isSymbolicLink()) {
        throw new RegistryError("SYMLINK_NOT_ALLOWED", "symbolic links are not allowed in a snapshot", { path: relativePath });
      }
      if (!stats.isFile()) {
        throw new RegistryError("UNEXPECTED_ENTRY", "locked path is not a regular file", { path: relativePath });
      }
      if (stats.size > REGISTRY_LIMITS.maxFileBytes) {
        throw new RegistryError("CONTENT_TOO_LARGE", "locked file exceeds the supported size limit", {
          path: relativePath,
          details: { maxBytes: REGISTRY_LIMITS.maxFileBytes },
        });
      }
      const real = realpathSync(absolute);
      if (real !== realRoot && !real.startsWith(`${realRoot}${sep}`)) {
        throw new RegistryError("INVALID_PATH", "locked file escapes the snapshot root", { path: relativePath });
      }
      // The path was inspected above; re-open it without following a final
      // symlink so a swap between the inspection and the read cannot escape.
      let bytes: Buffer;
      try {
        bytes = Buffer.from(readFileNoFollow(absolute, REGISTRY_LIMITS.maxFileBytes));
      } catch (error) {
        if (isFsSafeError(error)) {
          if (error.code === "SYMLINK_NOT_ALLOWED") {
            throw new RegistryError("SYMLINK_NOT_ALLOWED", "symbolic links are not allowed in a snapshot", { path: relativePath });
          }
          if (error.code === "TOO_LARGE") {
            throw new RegistryError("CONTENT_TOO_LARGE", "locked file exceeds the supported size limit", {
              path: relativePath,
              details: { maxBytes: REGISTRY_LIMITS.maxFileBytes },
            });
          }
          throw new RegistryError("CONTENT_MISSING", "locked file disappeared or cannot be read", { path: relativePath });
        }
        throw error;
      }
      const hashed = hashLockedFile(bytes, file.text, relativePath);
      if (hashed.bytes !== file.bytes) {
        throw new RegistryError("INTEGRITY_MISMATCH", "locked file size does not match", {
          path: relativePath,
          details: { expectedBytes: file.bytes, actualBytes: hashed.bytes },
        });
      }
      if (hashed.sha256 !== file.sha256) {
        throw new RegistryError("INTEGRITY_MISMATCH", "locked file hash does not match", {
          path: relativePath,
          details: { expected: file.sha256, actual: hashed.sha256 },
        });
      }
      sourceBytes += bytes.byteLength;
      verifiedFiles.push(
        Object.freeze({ path: file.path, sha256: hashed.sha256, bytes: hashed.bytes, text: file.text }),
      );
    }

    const actualAggregate = aggregateContentSha256(verifiedFiles);
    if (actualAggregate !== entry.contentSha256) {
      throw new RegistryError("INTEGRITY_MISMATCH", "locked content aggregate does not match", {
        path: entry.snapshotPath,
        details: { expected: entry.contentSha256, actual: actualAggregate },
      });
    }

    for (const diskFile of diskFiles) {
      if (!lockedSet.has(diskFile)) {
        throw new RegistryError("UNEXPECTED_ENTRY", "snapshot contains a file that is not locked", {
          path: `${entry.snapshotPath}/${diskFile}`,
        });
      }
    }

    fileCount += entry.files.length;
    byteCount += sourceBytes;
    summary.push(Object.freeze({ id: entry.id, files: entry.files.length, bytes: sourceBytes }));
  }

  // A hand-built SourceLock can bypass parseLockfile, so the exact
  // registry-to-lock correspondence is revalidated here as well.
  for (const source of registry.sources) {
    if (!seenIds.has(source.id)) {
      throw new RegistryError("LOCK_SOURCE_MISSING", `registry source ${JSON.stringify(source.id)} has no lock entry`, {
        path: "registry.lock.json",
        field: "id",
        details: { id: source.id },
      });
    }
  }

  return Object.freeze({
    sources: Object.freeze(summary),
    fileCount,
    byteCount,
  });
}
