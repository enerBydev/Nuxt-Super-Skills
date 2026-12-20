/**
 * Immutable, content-addressed snapshot store.
 *
 * ## Layout
 *
 * ```text
 * <store>/
 * ├── .staging/<stage>.<pid>.<random>/     temporary, never a snapshot
 * └── sha256-<64 hex>/                    one published snapshot
 *     ├── manifest.json                  canonical JSON, part of the ID
 *     ├── meta.json                      operational metadata, NOT part of the ID
 *     ├── content/                        skills/ and references/ corpus
 *     └── sources/                        registry.toml, registry.lock.json and
 *                                         the locked source content
 * ```
 *
 * ## Identity
 *
 * The snapshot ID is exactly `sha256:` + the lowercase hexadecimal SHA-256 of
 * the canonical manifest bytes (see `json.ts`). `manifest.json` contains no
 * whitespace and no trailing newline, so the file bytes and the hashed bytes
 * are the same. The store directory is `sha256-<64 hex>`: the colon is dropped
 * because it is not portable to every host filesystem. `meta.json` (creation
 * time, tool version) is operational metadata and is never read when the ID is
 * computed or checked.
 *
 * The manifest pins:
 *
 * - the snapshot schema name and version;
 * - every source: ID, upstream version, commit, retrieval date, aggregate
 *   content hash, snapshot path, URL and licence;
 * - every unit: POSIX path, kind, exact-byte SHA-256, byte size, text flag,
 *   source IDs and licence.
 *
 * Units are sorted by path and sources by ID, so insertion order does not
 * affect the ID. Arrays remain ordered in canonical JSON: a caller that
 * reorders `units` without normalizing gets a different ID, because document
 * and chunk order is explicit where it is meaningful.
 *
 * ## Atomicity
 *
 * A build stages into `<store>/.staging/` on the same filesystem, writes every
 * file with `O_EXCL|O_NOFOLLOW`, fsyncs files and directories, fully verifies
 * the staged tree, and only then renames it to its final ID directory. A
 * failure removes the staging tree. A killed process may leave an ignored
 * staging directory, but never a partial snapshot under a final ID. Renaming
 * onto an existing non-empty directory fails, and an existing snapshot is
 * verified instead of overwritten; concurrent builders of the same content
 * converge on one directory.
 *
 * ## Limitations
 *
 * Hashes are unkeyed: a matching snapshot proves integrity relative to its
 * manifest, not authenticity. Signatures, trusted distribution and session
 * activation are separate, later milestones. `meta.json` is untrusted
 * operational data. Garbage collection is not implemented yet.
 */
import { Buffer } from "node:buffer";
import { lstatSync, mkdirSync, readdirSync } from "node:fs";
import type { Stats } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { TextDecoder } from "node:util";
import { loadCorpus } from "./content.js";
import { isContentError } from "./errors.js";
import {
  assertPosixRelativePath,
  createPrivateDirectory,
  displaySafePath,
  ensureDirectory,
  fsyncDirectory,
  hasControlCharacter,
  isFsSafeError,
  readFileNoFollow,
  realpathRoot,
  removeTreeNoFollow,
  renameDirectoryNoReplace,
  resolveConfined,
  writeFileExclusive,
} from "./fs-safe.js";
import { isTextBytes, sha256 } from "./hash.js";
import { canonicalJson, compareJsonKeys, isJsonError, parseJsonStrict } from "./json.js";
import {
  classifyLicense,
  isRegistryError,
  loadSourceRegistry,
  parseLockfile,
  parseRegistry,
  resolveCorpusSources,
  verifyLockedContent,
} from "./registry.js";
import type { SourceLock, SourceRegistry } from "./registry.js";
import type { ContentDocument, Corpus } from "./types.js";

/* ------------------------------------------------------------------ */
/* Constants                                                           */
/* ------------------------------------------------------------------ */

/** Snapshot manifest schema family. */
export const SNAPSHOT_SCHEMA_NAME = "nuxt-skills-snapshot" as const;

/** Snapshot manifest schema version understood by this build. */
export const SNAPSHOT_SCHEMA_VERSION = 1 as const;

/** Fixed manifest file name inside a snapshot directory. */
export const SNAPSHOT_MANIFEST_FILE = "manifest.json" as const;

/** Fixed operational metadata file name; excluded from the ID. */
export const SNAPSHOT_META_FILE = "meta.json" as const;

/** Directory that holds the parsed corpus inside a snapshot. */
export const SNAPSHOT_CONTENT_DIR = "content" as const;

/** Directory that holds the registry, lockfile and locked sources. */
export const SNAPSHOT_SOURCES_DIR = "sources" as const;

/** Staging directory inside a store; never a snapshot. */
export const SNAPSHOT_STAGING_DIR = ".staging" as const;

/** Unit path of the source registry inside a snapshot. */
export const SNAPSHOT_REGISTRY_UNIT = "sources/registry.toml" as const;

/** Unit path of the lockfile inside a snapshot. */
export const SNAPSHOT_LOCK_UNIT = "sources/registry.lock.json" as const;

/** ID prefix; the rest is 64 lowercase hexadecimal characters. */
export const SNAPSHOT_ID_PREFIX = "sha256:" as const;

/** Exact shape of a snapshot ID. */
export const SNAPSHOT_ID_PATTERN = /^sha256:[0-9a-f]{64}$/;

/** Hard limits applied to manifests, units and directory walks. */
export const SNAPSHOT_LIMITS = Object.freeze({
  maxManifestBytes: 8 * 1024 * 1024,
  maxUnits: 4096,
  maxSources: 128,
  maxUnitBytes: 16 * 1024 * 1024,
  maxPathLength: 512,
  maxJsonDepth: 32,
  maxEntries: 8192 + 16,
});

/* ------------------------------------------------------------------ */
/* Error taxonomy                                                      */
/* ------------------------------------------------------------------ */

/** Every snapshot error code understood by this build. */
export const SNAPSHOT_ERROR_CODES = Object.freeze([
  "SNAPSHOT_STORE_INVALID",
  "SNAPSHOT_NOT_FOUND",
  "SNAPSHOT_EXISTS_INVALID",
  "SNAPSHOT_INPUT_INVALID",
  "SNAPSHOT_MANIFEST_MISSING",
  "SNAPSHOT_MANIFEST_TOO_LARGE",
  "SNAPSHOT_MANIFEST_INVALID_ENCODING",
  "SNAPSHOT_MANIFEST_MALFORMED",
  "SNAPSHOT_MANIFEST_INVALID",
  "SNAPSHOT_MANIFEST_NOT_CANONICAL",
  "SNAPSHOT_ID_INVALID",
  "SNAPSHOT_ID_MISMATCH",
  "SNAPSHOT_UNIT_DUPLICATE",
  "SNAPSHOT_UNIT_MISSING",
  "SNAPSHOT_UNIT_EXTRA",
  "SNAPSHOT_UNIT_NOT_REGULAR",
  "SNAPSHOT_UNIT_TOO_LARGE",
  "SNAPSHOT_UNIT_HASH_MISMATCH",
  "SNAPSHOT_UNIT_SIZE_MISMATCH",
  "SNAPSHOT_UNIT_READ_FAILED",
  "SNAPSHOT_SOURCE_MISMATCH",
  "SNAPSHOT_CORPUS_MISMATCH",
  "SNAPSHOT_SYMLINK_NOT_ALLOWED",
  "SNAPSHOT_UNSAFE_PATH",
  "SNAPSHOT_META_INVALID",
  "SNAPSHOT_WRITE_FAILED",
] as const);

/** Union of the stable snapshot error codes. */
export type SnapshotErrorCode = (typeof SNAPSHOT_ERROR_CODES)[number];

/** Primitive values allowed in error details. */
export type SnapshotErrorDetailValue = string | number | readonly string[];

/** Machine-readable error details. */
export type SnapshotErrorDetails = Readonly<Record<string, SnapshotErrorDetailValue>>;

/** Optional location and details attached to a snapshot error. */
export interface SnapshotErrorContext {
  /** Snapshot-relative POSIX path, never an absolute filesystem path. */
  readonly path?: string | null;
  /** Manifest or schema field involved, when applicable. */
  readonly field?: string | null;
  readonly details?: SnapshotErrorDetails;
}

function formatSnapshotMessage(
  code: SnapshotErrorCode,
  message: string,
  context: SnapshotErrorContext,
): string {
  const path = context.path ?? null;
  return path === null ? `${code}: ${message}` : `${code} at ${path}: ${message}`;
}

/**
 * Typed error raised for every rejected manifest, unit, path or store
 * operation. Consumers match on `code`, never on the message.
 */
export class SnapshotError extends Error {
  readonly code: SnapshotErrorCode;
  readonly path: string | null;
  readonly field: string | null;
  readonly details: SnapshotErrorDetails;

  constructor(code: SnapshotErrorCode, message: string, context: SnapshotErrorContext = {}) {
    super(formatSnapshotMessage(code, message, context));
    this.name = "SnapshotError";
    this.code = code;
    this.path = context.path ?? null;
    this.field = context.field ?? null;
    this.details = Object.freeze({ ...(context.details ?? {}) });
  }
}

/** Narrow an unknown value to a `SnapshotError`. */
export function isSnapshotError(value: unknown): value is SnapshotError {
  return value instanceof SnapshotError;
}

/* ------------------------------------------------------------------ */
/* Domain types                                                        */
/* ------------------------------------------------------------------ */

/** Unit kinds stored in a snapshot. */
export type SnapshotUnitKind = "skill" | "reference" | "source" | "registry" | "lock";

/** Every unit kind, in the documented order. */
export const SNAPSHOT_UNIT_KINDS: readonly SnapshotUnitKind[] = Object.freeze([
  "skill",
  "reference",
  "source",
  "registry",
  "lock",
]);

/** One pinned source in the manifest. */
export interface SnapshotSourcePin {
  readonly id: string;
  readonly version: string;
  readonly commit: string | null;
  readonly retrievedAt: string;
  readonly contentSha256: string;
  readonly snapshotPath: string;
  readonly url: string;
  readonly license: string;
}

/** One content unit in the manifest. */
export interface SnapshotUnit {
  /** POSIX path relative to the snapshot root. */
  readonly path: string;
  readonly kind: SnapshotUnitKind;
  /** SHA-256 over the exact stored bytes. */
  readonly sha256: string;
  /** Exact stored byte length. */
  readonly bytes: number;
  /** True when the stored bytes are strict UTF-8 text without NUL. */
  readonly text: boolean;
  /** Source IDs backing this unit, sorted and unique. */
  readonly sourceIds: readonly string[];
  /** Redistributed licence, or null for registry/lock units. */
  readonly license: string | null;
}

/** Canonical snapshot manifest; its canonical JSON is the snapshot identity. */
export interface SnapshotManifest {
  readonly schema: Readonly<{
    name: typeof SNAPSHOT_SCHEMA_NAME;
    version: typeof SNAPSHOT_SCHEMA_VERSION;
  }>;
  readonly sources: readonly SnapshotSourcePin[];
  readonly units: readonly SnapshotUnit[];
}

/** Operational metadata stored beside the manifest and excluded from the ID. */
export interface SnapshotMeta {
  readonly schemaVersion: 1;
  readonly createdAt: string;
  readonly toolVersion: string | null;
}

/** Input for `createSnapshotMeta`. */
export interface SnapshotMetaInput {
  readonly createdAt?: string;
  readonly toolVersion?: string | null;
}

/** Input unit for `createSnapshotManifest`. */
export interface SnapshotUnitInput {
  readonly path: string;
  readonly kind: SnapshotUnitKind;
  readonly sha256: string;
  readonly bytes: number;
  readonly text: boolean;
  readonly sourceIds?: readonly string[];
  readonly license?: string | null;
}

/** Input source pin for `createSnapshotManifest`. */
export interface SnapshotSourcePinInput {
  readonly id: string;
  readonly version: string;
  readonly commit: string | null;
  readonly retrievedAt: string;
  readonly contentSha256: string;
  readonly snapshotPath: string;
  readonly url: string;
  readonly license: string;
}

/** Input for `createSnapshotManifest`. */
export interface SnapshotManifestInput {
  readonly sources: readonly SnapshotSourcePinInput[];
  readonly units: readonly SnapshotUnitInput[];
}

/** A snapshot directory found in a store. */
export interface StoredSnapshot {
  readonly id: string;
  readonly directoryName: string;
  readonly directory: string;
}

/** Result of verifying a snapshot. */
export interface SnapshotVerification {
  readonly id: string;
  readonly directory: string;
  readonly directoryName: string;
  readonly manifest: SnapshotManifest;
  readonly unitCount: number;
  readonly sourceCount: number;
  readonly byteCount: number;
}

/** Options for `verifySnapshot`. */
export interface VerifySnapshotOptions {
  readonly directory: string;
  /** When set, the computed ID must equal this value. */
  readonly expectedId?: string;
}

/** A fully written and verified snapshot waiting to be committed. */
export interface StagedSnapshot {
  readonly id: string;
  readonly storeDir: string;
  readonly stagingDirectory: string;
  readonly manifest: SnapshotManifest;
  readonly unitCount: number;
  readonly byteCount: number;
}

/** Options for `stageSnapshot`. */
export interface StageSnapshotOptions {
  readonly storeDir: string;
  readonly manifest: SnapshotManifest;
  /** Reads the exact bytes of one unit; they are re-hashed before writing. */
  readonly readUnit: (unit: SnapshotUnit) => Uint8Array | string;
  readonly meta?: SnapshotMetaInput;
}

/** Result of `commitSnapshot`. */
export interface SnapshotCommitResult {
  readonly id: string;
  readonly directory: string;
  readonly created: boolean;
}

/** Options for `buildSnapshot`. */
export interface BuildSnapshotOptions {
  /** Corpus root: skills/, references/ and sources/. */
  readonly corpusRoot: string;
  readonly storeDir: string;
  readonly meta?: SnapshotMetaInput;
}

/** Result of `buildSnapshot`. */
export interface SnapshotBuildResult {
  readonly id: string;
  readonly directory: string;
  readonly created: boolean;
  readonly unitCount: number;
  readonly sourceCount: number;
  readonly byteCount: number;
}

/* ------------------------------------------------------------------ */
/* Shared validation helpers                                           */
/* ------------------------------------------------------------------ */

const SNAPSHOT_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SNAPSHOT_COMMIT_PATTERN = /^[0-9a-f]{40}$/;
const SNAPSHOT_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const SNAPSHOT_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?Z$/;

function manifestInvalid(message: string, field: string, details: SnapshotErrorDetails = {}): never {
  throw new SnapshotError("SNAPSHOT_MANIFEST_INVALID", message, { field, details });
}

function asRecord(value: unknown, location: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    manifestInvalid(`${location} must be an object`, location);
  }
  return value as Record<string, unknown>;
}

function requireField(record: Record<string, unknown>, field: string, location: string): unknown {
  if (!Object.hasOwn(record, field)) {
    manifestInvalid(`${location}.${field} is required`, field);
  }
  return record[field];
}

function checkFields(record: Record<string, unknown>, allowed: readonly string[], location: string): void {
  for (const key of Object.keys(record).sort(compareJsonKeys)) {
    if (!allowed.includes(key)) {
      manifestInvalid(`${location}.${key} is not a supported field`, key);
    }
  }
}

function requireArray(value: unknown, location: string): readonly unknown[] {
  if (!Array.isArray(value)) manifestInvalid(`${location} must be an array`, location);
  return value as readonly unknown[];
}

function requireString(value: unknown, location: string, maxLength: number): string {
  if (typeof value !== "string") manifestInvalid(`${location} must be a string`, location);
  if (value.length === 0 || value.length > maxLength) {
    manifestInvalid(`${location} must be 1 to ${maxLength} characters`, location);
  }
  if (value.trim() !== value || hasControlCharacter(value)) {
    manifestInvalid(`${location} must not have surrounding whitespace or control characters`, location);
  }
  return value;
}

function requireBoolean(value: unknown, location: string): boolean {
  if (typeof value !== "boolean") manifestInvalid(`${location} must be a boolean`, location);
  return value;
}

function requireSafePath(value: unknown, location: string): string {
  if (typeof value !== "string") manifestInvalid(`${location} must be a string`, location);
  try {
    return assertPosixRelativePathForSnapshot(value);
  } catch (error) {
    if (isFsSafeError(error)) {
      throw new SnapshotError("SNAPSHOT_UNSAFE_PATH", error.message, {
        path: displaySafePath(value),
        field: location,
        details: { value: JSON.stringify(value).slice(0, 200) },
      });
    }
    throw error;
  }
}

function assertPosixRelativePathForSnapshot(value: string): string {
  // Local import indirection keeps the manifest validator readable while the
  // rules stay exactly those of fs-safe (no second grammar).
  return assertPosixRelativePath(value, { maxLength: SNAPSHOT_LIMITS.maxPathLength, allowTrailingSlash: false });
}

function requireSlug(value: unknown, location: string): string {
  const slug = requireString(value, location, 64);
  if (!SNAPSHOT_SLUG_PATTERN.test(slug)) manifestInvalid(`${location} must be a lowercase slug`, location);
  return slug;
}

function requireHex(value: unknown, location: string, length: 40 | 64): string {
  const text = requireString(value, location, length);
  const pattern = length === 64 ? /^[0-9a-f]{64}$/ : SNAPSHOT_COMMIT_PATTERN;
  if (!pattern.test(text)) {
    manifestInvalid(`${location} must be ${length} lowercase hexadecimal characters`, location);
  }
  return text;
}

function requireDate(value: unknown, location: string): string {
  const text = requireString(value, location, 10);
  const match = SNAPSHOT_DATE_PATTERN.exec(text);
  if (match === null) manifestInvalid(`${location} must be an ISO-8601 date (YYYY-MM-DD)`, location);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    year < 2000 ||
    year > 9999 ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    manifestInvalid(`${location} must be a real calendar date`, location);
  }
  return text;
}

function requireUrl(value: unknown, location: string): string {
  const text = requireString(value, location, 512);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    manifestInvalid(`${location} must be an absolute HTTPS URL`, location);
  }
  if (
    url.protocol !== "https:" ||
    url.hostname.length === 0 ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    text !== url.href
  ) {
    manifestInvalid(`${location} must be a canonical public HTTPS URL without credentials or port`, location);
  }
  return text;
}

function requireLicense(value: unknown, location: string): string {
  const text = requireString(value, location, 128);
  if (classifyLicense(text) === "blocked") {
    manifestInvalid(`${location} is outside the allowed licence policy`, location);
  }
  return text;
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((value, index) => value === right[index]);
}

/* ------------------------------------------------------------------ */
/* Manifest validation                                                 */
/* ------------------------------------------------------------------ */

const MANIFEST_ROOT_FIELDS = ["schema", "sources", "units"] as const;
const MANIFEST_SCHEMA_FIELDS = ["name", "version"] as const;
const MANIFEST_SOURCE_FIELDS = [
  "id",
  "version",
  "commit",
  "retrievedAt",
  "contentSha256",
  "snapshotPath",
  "url",
  "license",
] as const;
const MANIFEST_UNIT_FIELDS = [
  "path",
  "kind",
  "sha256",
  "bytes",
  "text",
  "sourceIds",
  "license",
] as const;
const UNIT_KIND_SET: ReadonlySet<string> = new Set(SNAPSHOT_UNIT_KINDS);

function validateSourcePin(value: unknown, index: number): SnapshotSourcePin {
  const location = `sources[${index}]`;
  const record = asRecord(value, location);
  checkFields(record, MANIFEST_SOURCE_FIELDS, location);
  const id = requireSlug(requireField(record, "id", location), `${location}.id`);
  const version = requireString(requireField(record, "version", location), `${location}.version`, 128);
  const commitValue = requireField(record, "commit", location);
  const commit = commitValue === null ? null : requireHex(commitValue, `${location}.commit`, 40);
  const retrievedAt = requireDate(requireField(record, "retrievedAt", location), `${location}.retrievedAt`);
  const contentSha256 = requireHex(requireField(record, "contentSha256", location), `${location}.contentSha256`, 64);
  const snapshotPath = requireSafePath(requireField(record, "snapshotPath", location), `${location}.snapshotPath`);
  const url = requireUrl(requireField(record, "url", location), `${location}.url`);
  const license = requireLicense(requireField(record, "license", location), `${location}.license`);
  return Object.freeze({ id, version, commit, retrievedAt, contentSha256, snapshotPath, url, license });
}

function validateUnit(value: unknown, index: number): SnapshotUnit {
  const location = `units[${index}]`;
  const record = asRecord(value, location);
  checkFields(record, MANIFEST_UNIT_FIELDS, location);
  const path = requireSafePath(requireField(record, "path", location), `${location}.path`);
  const kindValue = requireField(record, "kind", location);
  if (typeof kindValue !== "string" || !UNIT_KIND_SET.has(kindValue)) {
    manifestInvalid(`${location}.kind must be one of ${SNAPSHOT_UNIT_KINDS.join(", ")}`, "kind");
  }
  const kind = kindValue as SnapshotUnitKind;
  const digest = requireHex(requireField(record, "sha256", location), `${location}.sha256`, 64);
  const bytesValue = requireField(record, "bytes", location);
  if (
    typeof bytesValue !== "number" ||
    !Number.isSafeInteger(bytesValue) ||
    bytesValue < 0 ||
    bytesValue > SNAPSHOT_LIMITS.maxUnitBytes
  ) {
    manifestInvalid(`${location}.bytes must be an integer between 0 and ${SNAPSHOT_LIMITS.maxUnitBytes}`, "bytes");
  }
  const text = requireBoolean(requireField(record, "text", location), `${location}.text`);
  const sourceIdsValue = requireArray(requireField(record, "sourceIds", location), `${location}.sourceIds`);
  if (sourceIdsValue.length > 64) {
    manifestInvalid(`${location}.sourceIds is limited to 64 entries`, "sourceIds");
  }
  const sourceIds: string[] = [];
  for (let sourceIndex = 0; sourceIndex < sourceIdsValue.length; sourceIndex += 1) {
    const sourceId = requireSlug(sourceIdsValue[sourceIndex], `${location}.sourceIds[${sourceIndex}]`);
    if (sourceIds.length > 0 && compareJsonKeys(sourceIds[sourceIds.length - 1] ?? "", sourceId) >= 0) {
      manifestInvalid(`${location}.sourceIds must be sorted and unique`, "sourceIds");
    }
    sourceIds.push(sourceId);
  }
  const licenseValue = requireField(record, "license", location);
  const license = licenseValue === null ? null : requireLicense(licenseValue, `${location}.license`);

  if (kind === "registry" || kind === "lock") {
    const expectedPath = kind === "registry" ? SNAPSHOT_REGISTRY_UNIT : SNAPSHOT_LOCK_UNIT;
    if (path !== expectedPath || sourceIds.length !== 0 || license !== null) {
      manifestInvalid(`${location} must be the ${expectedPath} unit with no sources and no licence`, "kind");
    }
  } else if (kind === "source") {
    if (sourceIds.length !== 1 || license === null) {
      manifestInvalid(`${location} source units need exactly one source ID and a licence`, "sourceIds");
    }
  } else {
    if (!path.startsWith(`${SNAPSHOT_CONTENT_DIR}/`) || sourceIds.length === 0 || license === null) {
      manifestInvalid(`${location} ${kind} units need a content/ path, sources and a licence`, "kind");
    }
  }

  return Object.freeze({
    path,
    kind,
    sha256: digest,
    bytes: bytesValue,
    text,
    sourceIds: Object.freeze(sourceIds),
    license,
  });
}

/**
 * Validate a parsed manifest value and return a frozen, typed manifest.
 *
 * Sources must be sorted by ID and units by path; duplicate or out-of-order
 * entries are rejected instead of silently normalized.
 */
export function validateSnapshotManifest(value: unknown): SnapshotManifest {
  const root = asRecord(value, "manifest");
  checkFields(root, MANIFEST_ROOT_FIELDS, "manifest");
  const schemaRecord = asRecord(requireField(root, "schema", "manifest"), "manifest.schema");
  checkFields(schemaRecord, MANIFEST_SCHEMA_FIELDS, "manifest.schema");
  if (schemaRecord["name"] !== SNAPSHOT_SCHEMA_NAME) {
    manifestInvalid(`manifest.schema.name must be ${JSON.stringify(SNAPSHOT_SCHEMA_NAME)}`, "name");
  }
  if (schemaRecord["version"] !== SNAPSHOT_SCHEMA_VERSION) {
    manifestInvalid(`manifest.schema.version must be ${SNAPSHOT_SCHEMA_VERSION}`, "version");
  }

  const sourcesValue = requireArray(requireField(root, "sources", "manifest"), "manifest.sources");
  if (sourcesValue.length === 0 || sourcesValue.length > SNAPSHOT_LIMITS.maxSources) {
    manifestInvalid(`manifest.sources must have 1 to ${SNAPSHOT_LIMITS.maxSources} entries`, "sources");
  }
  const sources: SnapshotSourcePin[] = [];
  const snapshotPaths = new Set<string>();
  let previousSourceId: string | null = null;
  for (let index = 0; index < sourcesValue.length; index += 1) {
    const source = validateSourcePin(sourcesValue[index], index);
    if (previousSourceId !== null && compareJsonKeys(previousSourceId, source.id) >= 0) {
      manifestInvalid("manifest.sources must be sorted by id and unique", "sources");
    }
    previousSourceId = source.id;
    if (snapshotPaths.has(source.snapshotPath)) {
      manifestInvalid(`snapshotPath ${JSON.stringify(source.snapshotPath)} is declared twice`, "snapshotPath");
    }
    snapshotPaths.add(source.snapshotPath);
    sources.push(source);
  }
  for (const path of [...snapshotPaths].sort(compareJsonKeys)) {
    for (const other of snapshotPaths) {
      if (other !== path && other.startsWith(`${path}/`)) {
        manifestInvalid(`snapshotPath ${JSON.stringify(path)} is a prefix of ${JSON.stringify(other)}`, "snapshotPath");
      }
    }
  }

  const unitsValue = requireArray(requireField(root, "units", "manifest"), "manifest.units");
  if (unitsValue.length === 0 || unitsValue.length > SNAPSHOT_LIMITS.maxUnits) {
    manifestInvalid(`manifest.units must have 1 to ${SNAPSHOT_LIMITS.maxUnits} entries`, "units");
  }
  const units: SnapshotUnit[] = [];
  const unitPaths = new Set<string>();
  let previousUnitPath: string | null = null;
  for (let index = 0; index < unitsValue.length; index += 1) {
    const unit = validateUnit(unitsValue[index], index);
    if (previousUnitPath !== null && compareJsonKeys(previousUnitPath, unit.path) >= 0) {
      throw new SnapshotError("SNAPSHOT_UNIT_DUPLICATE", "manifest.units must be sorted by path and unique", {
        path: unit.path,
        field: "units",
      });
    }
    if (previousUnitPath !== null && unit.path.startsWith(`${previousUnitPath}/`)) {
      throw new SnapshotError("SNAPSHOT_UNIT_DUPLICATE", "unit path is a prefix of another unit path", {
        path: unit.path,
        field: "units",
      });
    }
    previousUnitPath = unit.path;
    unitPaths.add(unit.path);
    for (const sourceId of unit.sourceIds) {
      const pin = sources.find((source) => source.id === sourceId);
      if (pin === undefined) {
        throw new SnapshotError("SNAPSHOT_SOURCE_MISMATCH", `unit source ${JSON.stringify(sourceId)} is not pinned`, {
          path: unit.path,
          field: "sourceIds",
        });
      }
      if (unit.kind === "source" && !unit.path.startsWith(`${pin.snapshotPath}/`)) {
        throw new SnapshotError("SNAPSHOT_SOURCE_MISMATCH", "source unit is outside its source snapshot path", {
          path: unit.path,
          field: "path",
        });
      }
    }
    units.push(unit);
  }

  return Object.freeze({
    schema: Object.freeze({ name: SNAPSHOT_SCHEMA_NAME, version: SNAPSHOT_SCHEMA_VERSION }),
    sources: Object.freeze(sources),
    units: Object.freeze(units),
  });
}

/**
 * Build a normalized manifest from inputs: sources sorted by ID, units sorted
 * by path, each `sourceIds` sorted and deduplicated only after an explicit
 * duplicate check. The result is validated like a parsed manifest.
 */
export function createSnapshotManifest(input: SnapshotManifestInput): SnapshotManifest {
  if (typeof input !== "object" || input === null) {
    throw new SnapshotError("SNAPSHOT_MANIFEST_INVALID", "manifest input must be an object");
  }
  if (!Array.isArray(input.sources) || !Array.isArray(input.units)) {
    throw new SnapshotError("SNAPSHOT_MANIFEST_INVALID", "manifest input needs sources and units arrays");
  }
  const sources = input.sources.map((source, index) => {
    if (typeof source !== "object" || source === null || Array.isArray(source)) {
      throw new SnapshotError("SNAPSHOT_MANIFEST_INVALID", `sources[${index}] must be an object`, {
        field: "sources",
      });
    }
    return {
      id: source.id,
      version: source.version,
      commit: source.commit,
      retrievedAt: source.retrievedAt,
      contentSha256: source.contentSha256,
      snapshotPath: source.snapshotPath,
      url: source.url,
      license: source.license,
    };
  });
  sources.sort((left, right) => compareJsonKeys(left.id, right.id));
  const units = input.units.map((unit, index) => {
    if (typeof unit !== "object" || unit === null || Array.isArray(unit)) {
      throw new SnapshotError("SNAPSHOT_MANIFEST_INVALID", `units[${index}] must be an object`, {
        field: "units",
      });
    }
    const rawSourceIds: unknown = unit.sourceIds ?? [];
    if (!Array.isArray(rawSourceIds)) {
      throw new SnapshotError("SNAPSHOT_MANIFEST_INVALID", "unit sourceIds must be an array", {
        path: typeof unit.path === "string" ? displaySafePath(unit.path) : null,
        field: "sourceIds",
      });
    }
    const sourceIds = [...rawSourceIds];
    if (new Set(sourceIds).size !== sourceIds.length) {
      throw new SnapshotError("SNAPSHOT_UNIT_DUPLICATE", "unit sourceIds must not repeat", {
        path: unit.path,
        field: "sourceIds",
      });
    }
    sourceIds.sort(compareJsonKeys);
    return {
      path: unit.path,
      kind: unit.kind,
      sha256: unit.sha256,
      bytes: unit.bytes,
      text: unit.text,
      sourceIds,
      license: unit.license ?? null,
    };
  });
  units.sort((left, right) => compareJsonKeys(left.path, right.path));
  return validateSnapshotManifest({ schema: { name: SNAPSHOT_SCHEMA_NAME, version: SNAPSHOT_SCHEMA_VERSION }, sources, units });
}

/* ------------------------------------------------------------------ */
/* Identity and manifest I/O                                           */
/* ------------------------------------------------------------------ */

/** Canonical manifest text: sorted keys, no whitespace, no trailing newline. */
export function serializeSnapshotManifest(manifest: SnapshotManifest): string {
  try {
    return canonicalJson(manifest, { maxDepth: SNAPSHOT_LIMITS.maxJsonDepth });
  } catch (error) {
    if (isJsonError(error)) {
      throw new SnapshotError("SNAPSHOT_MANIFEST_INVALID", error.message, { field: "manifest.json" });
    }
    throw error;
  }
}

/**
 * Content-addressed ID of a manifest: `sha256:` + SHA-256 of its canonical
 * JSON. Array order is preserved; normalize with `createSnapshotManifest`
 * first when the arrays are semantically unordered.
 */
export function snapshotId(manifest: SnapshotManifest): string {
  return `${SNAPSHOT_ID_PREFIX}${sha256(serializeSnapshotManifest(manifest))}`;
}

/** File-system directory name for an ID: `sha256-<hex>` (no colon). */
export function snapshotDirectoryName(id: string): string {
  if (!SNAPSHOT_ID_PATTERN.test(id)) {
    throw new SnapshotError("SNAPSHOT_ID_INVALID", "snapshot ID must be sha256:<64 lowercase hex>", {
      field: "id",
    });
  }
  return `sha256-${id.slice(SNAPSHOT_ID_PREFIX.length)}`;
}

/** Parse a store directory name back into an ID, or `null` when it is not one. */
export function snapshotIdFromDirectoryName(name: string): string | null {
  const match = /^sha256-([0-9a-f]{64})$/.exec(name);
  return match === null ? null : `${SNAPSHOT_ID_PREFIX}${match[1] ?? ""}`;
}

function decodeUtf8(bytes: Uint8Array, allowBom: boolean, code: SnapshotErrorCode, path: string): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new SnapshotError(code, "file is not valid UTF-8", { path });
  }
  if (text.includes("\0")) {
    throw new SnapshotError(code, "file contains a NUL byte", { path });
  }
  if (allowBom && text.startsWith("\uFEFF")) return text.slice(1);
  if (text.startsWith("\uFEFF")) {
    throw new SnapshotError(code, "file must not start with a byte-order mark", { path });
  }
  return text;
}

/**
 * Parse and validate canonical manifest text.
 *
 * The text must be strict JSON, match the manifest schema and already be in
 * canonical form byte for byte; otherwise the snapshot identity would not be
 * reproducible.
 */
export function parseSnapshotManifest(text: string): SnapshotManifest {
  let parsed: unknown;
  try {
    parsed = parseJsonStrict(text, {
      maxDepth: SNAPSHOT_LIMITS.maxJsonDepth,
      maxBytes: SNAPSHOT_LIMITS.maxManifestBytes,
    });
  } catch (error) {
    if (isJsonError(error)) {
      throw new SnapshotError("SNAPSHOT_MANIFEST_MALFORMED", error.message, { field: "manifest.json" });
    }
    throw error;
  }
  const manifest = validateSnapshotManifest(parsed);
  const canonical = serializeSnapshotManifest(manifest);
  if (canonical !== text) {
    throw new SnapshotError(
      "SNAPSHOT_MANIFEST_NOT_CANONICAL",
      "manifest.json is not canonical JSON (sorted keys, no whitespace, no trailing newline)",
      { field: "manifest.json" },
    );
  }
  return manifest;
}

/** Read, decode and validate `manifest.json` from a snapshot directory. */
export function readSnapshotManifest(directory: string): SnapshotManifest {
  let root: string;
  try {
    root = realpathRoot(directory);
  } catch {
    throw new SnapshotError("SNAPSHOT_NOT_FOUND", "snapshot directory does not exist");
  }
  let bytes: Uint8Array;
  try {
    bytes = readFileNoFollow(join(root, SNAPSHOT_MANIFEST_FILE), SNAPSHOT_LIMITS.maxManifestBytes);
  } catch (error) {
    if (isFsSafeError(error)) {
      if (error.code === "NOT_FOUND" || error.details["reason"] === "ENOENT") {
        throw new SnapshotError("SNAPSHOT_MANIFEST_MISSING", "manifest.json does not exist");
      }
      if (error.code === "SYMLINK_NOT_ALLOWED" || error.details["reason"] === "ELOOP") {
        throw new SnapshotError("SNAPSHOT_SYMLINK_NOT_ALLOWED", "manifest.json must not be a symbolic link", {
          path: SNAPSHOT_MANIFEST_FILE,
        });
      }
      if (error.code === "TOO_LARGE") {
        throw new SnapshotError("SNAPSHOT_MANIFEST_TOO_LARGE", "manifest.json exceeds the size limit", {
          path: SNAPSHOT_MANIFEST_FILE,
        });
      }
      if (error.code === "NOT_REGULAR_FILE") {
        throw new SnapshotError("SNAPSHOT_MANIFEST_INVALID", "manifest.json must be a regular file", {
          path: SNAPSHOT_MANIFEST_FILE,
        });
      }
    }
    throw new SnapshotError("SNAPSHOT_UNIT_READ_FAILED", "manifest.json cannot be read", {
      path: SNAPSHOT_MANIFEST_FILE,
    });
  }
  const text = decodeUtf8(bytes, false, "SNAPSHOT_MANIFEST_INVALID_ENCODING", SNAPSHOT_MANIFEST_FILE);
  return parseSnapshotManifest(text);
}

/* ------------------------------------------------------------------ */
/* Store layout                                                        */
/* ------------------------------------------------------------------ */

/** Resolve `<store>/<id directory>` and prove it is lexically confined. */
export function resolveSnapshotDirectory(storeDir: string, id: string): string {
  return resolveConfined(storeDir, snapshotDirectoryName(id));
}

/**
 * List published snapshots in a store, sorted by ID. Staging and dot entries
 * are ignored; any other unexpected entry fails closed. An entry removed
 * between `readdir` and `lstat` is skipped: a listing is a point-in-time
 * view, not a snapshot of the filesystem.
 */
export function listSnapshots(storeDir: string): readonly StoredSnapshot[] {
  if (typeof storeDir !== "string" || storeDir.length === 0) {
    throw new SnapshotError("SNAPSHOT_STORE_INVALID", "store directory must be a non-empty path");
  }
  let stats: Stats;
  try {
    stats = lstatSync(storeDir);
  } catch (error) {
    if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT") {
      return Object.freeze([]);
    }
    throw new SnapshotError("SNAPSHOT_STORE_INVALID", "store directory cannot be inspected");
  }
  if (stats.isSymbolicLink()) {
    // A symlinked store root is resolved; entries below it are checked.
    try {
      stats = lstatSync(realpathRoot(storeDir));
    } catch {
      throw new SnapshotError("SNAPSHOT_STORE_INVALID", "store directory cannot be resolved");
    }
  }
  if (!stats.isDirectory()) {
    throw new SnapshotError("SNAPSHOT_STORE_INVALID", "store path is not a directory");
  }
  const root = realpathRoot(storeDir);
  let names: string[];
  try {
    names = [...readdirSync(root)].sort(compareJsonKeys);
  } catch {
    throw new SnapshotError("SNAPSHOT_STORE_INVALID", "store directory cannot be read");
  }
  const snapshots: StoredSnapshot[] = [];
  for (const name of names) {
    if (name === SNAPSHOT_STAGING_DIR || name.startsWith(".")) continue;
    const id = snapshotIdFromDirectoryName(name);
    if (id === null) {
      throw new SnapshotError("SNAPSHOT_STORE_INVALID", `unexpected store entry ${JSON.stringify(name)}`, {
        path: displaySafePath(name),
      });
    }
    const directory = join(root, name);
    let entryStats: Stats;
    try {
      entryStats = lstatSync(directory);
    } catch (error) {
      // The entry can be removed between readdir and lstat. A listing is a
      // point-in-time view, so a vanished entry is skipped; any other failure
      // keeps the typed store error.
      if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT") {
        continue;
      }
      throw new SnapshotError("SNAPSHOT_STORE_INVALID", "snapshot entry cannot be inspected", {
        path: name,
      });
    }
    if (entryStats.isSymbolicLink()) {
      throw new SnapshotError("SNAPSHOT_SYMLINK_NOT_ALLOWED", "snapshot entry must not be a symbolic link", {
        path: name,
      });
    }
    if (!entryStats.isDirectory()) {
      throw new SnapshotError("SNAPSHOT_STORE_INVALID", "snapshot entry is not a directory", { path: name });
    }
    snapshots.push(Object.freeze({ id, directoryName: name, directory }));
  }
  return Object.freeze(snapshots);
}

/* ------------------------------------------------------------------ */
/* Verification                                                        */
/* ------------------------------------------------------------------ */

interface WalkedSnapshot {
  readonly files: readonly string[];
  readonly directories: readonly string[];
}

function walkSnapshotDirectory(root: string): WalkedSnapshot {
  const files: string[] = [];
  const directories: string[] = [];
  const visit = (relative: string): void => {
    const absolute = relative === "" ? root : resolveConfined(root, relative);
    let names: string[];
    try {
      names = [...readdirSync(absolute)].sort(compareJsonKeys);
    } catch {
      throw new SnapshotError("SNAPSHOT_UNIT_READ_FAILED", "snapshot directory cannot be read", {
        path: relative === "" ? null : relative,
      });
    }
    for (const name of names) {
      const childRelative = relative === "" ? name : `${relative}/${name}`;
      try {
        assertPosixRelativePathForSnapshot(childRelative);
      } catch (error) {
        if (isFsSafeError(error)) {
          throw new SnapshotError("SNAPSHOT_UNSAFE_PATH", "snapshot entry has an unsafe name", {
            path: displaySafePath(childRelative),
            details: { value: JSON.stringify(childRelative).slice(0, 200) },
          });
        }
        throw error;
      }
      const child = join(absolute, name);
      let stats: Stats;
      try {
        stats = lstatSync(child);
      } catch (error) {
        if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT") {
          throw new SnapshotError("SNAPSHOT_UNIT_MISSING", "snapshot entry disappeared during the walk", {
            path: childRelative,
          });
        }
        throw new SnapshotError("SNAPSHOT_UNIT_READ_FAILED", "snapshot entry cannot be inspected", {
          path: childRelative,
        });
      }
      if (stats.isSymbolicLink()) {
        throw new SnapshotError("SNAPSHOT_SYMLINK_NOT_ALLOWED", "symbolic links are not allowed in a snapshot", {
          path: childRelative,
        });
      }
      if (stats.isDirectory()) {
        directories.push(childRelative);
        visit(childRelative);
      } else if (stats.isFile()) {
        files.push(childRelative);
      } else {
        throw new SnapshotError("SNAPSHOT_UNIT_NOT_REGULAR", "expected a regular file or directory", {
          path: childRelative,
        });
      }
      if (files.length + directories.length > SNAPSHOT_LIMITS.maxEntries) {
        throw new SnapshotError("SNAPSHOT_UNIT_EXTRA", "snapshot has too many entries", { path: childRelative });
      }
    }
  };
  visit("");
  return Object.freeze({
    files: Object.freeze([...files].sort(compareJsonKeys)),
    directories: Object.freeze([...directories].sort(compareJsonKeys)),
  });
}

function ancestorDirectories(paths: Iterable<string>): Set<string> {
  const directories = new Set<string>();
  for (const path of paths) {
    const segments = path.split("/");
    for (let index = 1; index < segments.length; index += 1) {
      directories.add(segments.slice(0, index).join("/"));
    }
  }
  return directories;
}

function readVerifiedUnit(directory: string, unit: SnapshotUnit): Uint8Array {
  const absolute = resolveConfined(directory, unit.path);
  try {
    return readFileNoFollow(absolute, SNAPSHOT_LIMITS.maxUnitBytes);
  } catch (error) {
    if (isFsSafeError(error)) {
      if (error.code === "SYMLINK_NOT_ALLOWED" || error.details["reason"] === "ELOOP") {
        throw new SnapshotError("SNAPSHOT_SYMLINK_NOT_ALLOWED", "unit must not be a symbolic link", {
          path: unit.path,
        });
      }
      if (error.code === "NOT_FOUND" || error.details["reason"] === "ENOENT") {
        throw new SnapshotError("SNAPSHOT_UNIT_MISSING", "unit is missing", { path: unit.path });
      }
      if (error.code === "NOT_REGULAR_FILE") {
        throw new SnapshotError("SNAPSHOT_UNIT_NOT_REGULAR", "unit is not a regular file", { path: unit.path });
      }
      if (error.code === "TOO_LARGE") {
        throw new SnapshotError("SNAPSHOT_UNIT_TOO_LARGE", "unit exceeds the size limit", { path: unit.path });
      }
    }
    throw new SnapshotError("SNAPSHOT_UNIT_READ_FAILED", "unit cannot be read", { path: unit.path });
  }
}

function decodeUnitText(directory: string, unit: SnapshotUnit): string {
  const bytes = readVerifiedUnit(directory, unit);
  return decodeUtf8(bytes, true, "SNAPSHOT_UNIT_READ_FAILED", unit.path);
}

function verifyCorpusAndSources(directory: string, manifest: SnapshotManifest): void {
  const registryUnit = manifest.units.find((unit) => unit.path === SNAPSHOT_REGISTRY_UNIT);
  const lockUnit = manifest.units.find((unit) => unit.path === SNAPSHOT_LOCK_UNIT);
  if (registryUnit === undefined || lockUnit === undefined) {
    throw new SnapshotError("SNAPSHOT_SOURCE_MISMATCH", "snapshot must contain the registry and lockfile units", {
      field: "units",
    });
  }
  let registry: SourceRegistry;
  let lock: SourceLock;
  try {
    registry = parseRegistry(decodeUnitText(directory, registryUnit));
    lock = parseLockfile(decodeUnitText(directory, lockUnit), registry);
  } catch (error) {
    if (isRegistryError(error)) {
      throw new SnapshotError("SNAPSHOT_SOURCE_MISMATCH", "registry or lockfile unit is invalid", {
        field: "sources",
        details: { registryCode: error.code },
      });
    }
    throw error;
  }
  try {
    verifyLockedContent(directory, registry, lock);
  } catch (error) {
    if (isRegistryError(error)) {
      throw new SnapshotError("SNAPSHOT_SOURCE_MISMATCH", "locked source content does not verify", {
        field: "sources",
        details: { registryCode: error.code },
      });
    }
    throw error;
  }

  const registryById = new Map(registry.sources.map((source) => [source.id, source]));
  const expectedPins: SnapshotSourcePin[] = [];
  for (const entry of lock.sources) {
    const declaration = registryById.get(entry.id);
    if (declaration === undefined) {
      throw new SnapshotError("SNAPSHOT_SOURCE_MISMATCH", "lock entry has no registry source", {
        field: "sources",
        details: { id: entry.id },
      });
    }
    expectedPins.push({
      id: entry.id,
      version: entry.version,
      commit: entry.commit,
      retrievedAt: entry.retrievedAt,
      contentSha256: entry.contentSha256,
      snapshotPath: entry.snapshotPath,
      url: declaration.url,
      license: declaration.license,
    });
  }
  if (expectedPins.length !== manifest.sources.length) {
    throw new SnapshotError("SNAPSHOT_SOURCE_MISMATCH", "manifest source pins differ from the lockfile", {
      field: "sources",
    });
  }
  for (let index = 0; index < expectedPins.length; index += 1) {
    const expected = expectedPins[index];
    const actual = manifest.sources[index];
    if (
      expected === undefined ||
      actual === undefined ||
      expected.id !== actual.id ||
      expected.version !== actual.version ||
      expected.commit !== actual.commit ||
      expected.retrievedAt !== actual.retrievedAt ||
      expected.contentSha256 !== actual.contentSha256 ||
      expected.snapshotPath !== actual.snapshotPath ||
      expected.url !== actual.url ||
      expected.license !== actual.license
    ) {
      throw new SnapshotError("SNAPSHOT_SOURCE_MISMATCH", "manifest source pin does not match registry and lockfile", {
        field: "sources",
        details: { index },
      });
    }
  }

  const lockedSources = new Map<string, { readonly id: string; readonly license: string }>();
  for (const entry of lock.sources) {
    const declaration = registryById.get(entry.id);
    if (declaration === undefined) {
      throw new SnapshotError("SNAPSHOT_SOURCE_MISMATCH", "lock entry has no registry source", {
        field: "sources",
      });
    }
    for (const file of entry.files) {
      lockedSources.set(`${entry.snapshotPath}/${file.path}`, { id: entry.id, license: declaration.license });
    }
  }
  let sourceUnitCount = 0;
  for (const unit of manifest.units) {
    if (unit.kind !== "source") continue;
    sourceUnitCount += 1;
    const expected = lockedSources.get(unit.path);
    if (expected === undefined) {
      throw new SnapshotError("SNAPSHOT_SOURCE_MISMATCH", "source unit is not in the lockfile", {
        path: unit.path,
      });
    }
    if (unit.sourceIds.length !== 1 || unit.sourceIds[0] !== expected.id || unit.license !== expected.license) {
      throw new SnapshotError("SNAPSHOT_SOURCE_MISMATCH", "source unit provenance does not match", {
        path: unit.path,
      });
    }
  }
  if (sourceUnitCount !== lockedSources.size) {
    throw new SnapshotError("SNAPSHOT_SOURCE_MISMATCH", "a locked source file is missing from the manifest", {
      field: "units",
    });
  }

  let corpus: Corpus;
  try {
    corpus = loadCorpus(join(directory, SNAPSHOT_CONTENT_DIR));
  } catch (error) {
    if (isContentError(error)) {
      throw new SnapshotError("SNAPSHOT_CORPUS_MISMATCH", "snapshot corpus is invalid", {
        field: "content",
        details: { contentCode: error.code },
      });
    }
    throw error;
  }
  const documents = new Map<string, ContentDocument>();
  for (const document of [...corpus.skills, ...corpus.references]) {
    documents.set(`${SNAPSHOT_CONTENT_DIR}/${document.path}`, document);
  }
  const seenDocuments = new Set<string>();
  for (const unit of manifest.units) {
    if (unit.kind !== "skill" && unit.kind !== "reference") continue;
    const document = documents.get(unit.path);
    if (document === undefined) {
      throw new SnapshotError("SNAPSHOT_CORPUS_MISMATCH", "unit has no parsed corpus document", {
        path: unit.path,
      });
    }
    if (
      document.kind !== unit.kind ||
      document.license !== unit.license ||
      !sameStringArray([...document.sources].sort(compareJsonKeys), unit.sourceIds)
    ) {
      throw new SnapshotError("SNAPSHOT_CORPUS_MISMATCH", "unit metadata does not match its document", {
        path: unit.path,
      });
    }
    seenDocuments.add(unit.path);
  }
  for (const path of documents.keys()) {
    if (!seenDocuments.has(path)) {
      throw new SnapshotError("SNAPSHOT_CORPUS_MISMATCH", "corpus document is missing from the manifest", {
        path,
      });
    }
  }
}

/**
 * Verify one snapshot: canonical manifest identity, exact unit set, every unit
 * hash and size, and the registry/lockfile/corpus provenance. Fails closed.
 */
export function verifySnapshot(options: VerifySnapshotOptions): SnapshotVerification {
  if (typeof options !== "object" || options === null || typeof options.directory !== "string") {
    throw new SnapshotError("SNAPSHOT_NOT_FOUND", "verifySnapshot needs a snapshot directory");
  }
  let directory: string;
  try {
    directory = realpathRoot(options.directory);
  } catch {
    throw new SnapshotError("SNAPSHOT_NOT_FOUND", "snapshot directory does not exist");
  }
  const manifest = readSnapshotManifest(directory);
  const id = snapshotId(manifest);
  if (options.expectedId !== undefined) {
    if (!SNAPSHOT_ID_PATTERN.test(options.expectedId)) {
      throw new SnapshotError("SNAPSHOT_ID_INVALID", "expectedId must be sha256:<64 lowercase hex>", {
        field: "expectedId",
      });
    }
    if (options.expectedId !== id) {
      throw new SnapshotError("SNAPSHOT_ID_MISMATCH", "snapshot ID does not match the manifest", {
        field: "id",
        details: { expected: options.expectedId, actual: id },
      });
    }
  }
  const directoryName = basename(directory);
  const namedId = snapshotIdFromDirectoryName(directoryName);
  if (namedId !== null && namedId !== id) {
    throw new SnapshotError("SNAPSHOT_ID_MISMATCH", "snapshot directory name does not match the manifest", {
      field: "id",
      details: { expected: namedId, actual: id },
    });
  }

  const walked = walkSnapshotDirectory(directory);
  const walkedFiles = new Set(walked.files);
  const unitPaths = manifest.units.map((unit) => unit.path);
  const requiredFiles = new Set<string>([SNAPSHOT_MANIFEST_FILE, ...unitPaths]);
  const allowedFiles = new Set<string>([...requiredFiles, SNAPSHOT_META_FILE]);
  const expectedDirectories = ancestorDirectories(allowedFiles);

  for (const file of walked.files) {
    if (!allowedFiles.has(file)) {
      throw new SnapshotError("SNAPSHOT_UNIT_EXTRA", "snapshot contains an unlisted file", { path: file });
    }
  }
  for (const path of walked.directories) {
    if (!expectedDirectories.has(path)) {
      throw new SnapshotError("SNAPSHOT_UNIT_EXTRA", "snapshot contains an unlisted directory", { path });
    }
  }
  for (const file of requiredFiles) {
    if (!walkedFiles.has(file)) {
      throw new SnapshotError("SNAPSHOT_UNIT_MISSING", "manifest unit is missing from the snapshot", {
        path: file,
      });
    }
  }

  let byteCount = 0;
  for (const unit of manifest.units) {
    const data = readVerifiedUnit(directory, unit);
    if (data.byteLength !== unit.bytes) {
      throw new SnapshotError("SNAPSHOT_UNIT_SIZE_MISMATCH", "unit byte size does not match the manifest", {
        path: unit.path,
        details: { expectedBytes: unit.bytes, actualBytes: data.byteLength },
      });
    }
    const digest = sha256(data);
    if (digest !== unit.sha256) {
      throw new SnapshotError("SNAPSHOT_UNIT_HASH_MISMATCH", "unit hash does not match the manifest", {
        path: unit.path,
        details: { expected: unit.sha256, actual: digest },
      });
    }
    if (isTextBytes(data) !== unit.text) {
      throw new SnapshotError("SNAPSHOT_MANIFEST_INVALID", "unit text flag does not match its bytes", {
        path: unit.path,
        field: "text",
      });
    }
    byteCount += data.byteLength;
  }

  verifyCorpusAndSources(directory, manifest);

  return Object.freeze({
    id,
    directory,
    directoryName,
    manifest,
    unitCount: manifest.units.length,
    sourceCount: manifest.sources.length,
    byteCount,
  });
}

/* ------------------------------------------------------------------ */
// Meta, staging, commit and build                                     */
/* ------------------------------------------------------------------ */

function validateTimestamp(value: string): string {
  const match = SNAPSHOT_TIMESTAMP_PATTERN.exec(value);
  if (match === null || match[0] !== value) {
    throw new SnapshotError("SNAPSHOT_META_INVALID", "createdAt must be an ISO-8601 UTC timestamp", {
      field: "createdAt",
    });
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const millisecond = Number(match[7] ?? "0");
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millisecond));
  if (
    year < 2000 ||
    year > 9999 ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second ||
    date.getUTCMilliseconds() !== millisecond
  ) {
    throw new SnapshotError("SNAPSHOT_META_INVALID", "createdAt must be a real UTC calendar timestamp", {
      field: "createdAt",
    });
  }
  return value;
}

/** Create validated operational metadata, never part of the snapshot ID. */
export function createSnapshotMeta(input: SnapshotMetaInput = {}): SnapshotMeta {
  const rawCreatedAt: unknown = input.createdAt ?? new Date().toISOString();
  if (typeof rawCreatedAt !== "string") {
    throw new SnapshotError("SNAPSHOT_META_INVALID", "createdAt must be an ISO-8601 UTC timestamp", {
      field: "createdAt",
    });
  }
  const createdAt = validateTimestamp(rawCreatedAt);
  const toolVersion = input.toolVersion ?? null;
  if (toolVersion !== null) {
    if (
      typeof toolVersion !== "string" ||
      toolVersion.length === 0 ||
      toolVersion.length > 64 ||
      toolVersion.trim() !== toolVersion ||
      hasControlCharacter(toolVersion)
    ) {
      throw new SnapshotError("SNAPSHOT_META_INVALID", "toolVersion must be a short plain string", {
        field: "toolVersion",
      });
    }
  }
  return Object.freeze({ schemaVersion: 1 as const, createdAt, toolVersion });
}

function ensureStoreDirectory(storeDir: string): string {
  if (typeof storeDir !== "string" || storeDir.length === 0) {
    throw new SnapshotError("SNAPSHOT_STORE_INVALID", "store directory must be a non-empty path");
  }
  let stats: Stats | null = null;
  try {
    stats = lstatSync(storeDir);
  } catch (error) {
    const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : null;
    if (code !== "ENOENT") {
      throw new SnapshotError("SNAPSHOT_STORE_INVALID", "store directory cannot be inspected");
    }
  }
  if (stats === null) {
    try {
      mkdirSync(storeDir, { mode: 0o755 });
    } catch (error) {
      const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : null;
      if (code !== "EEXIST") {
        throw new SnapshotError("SNAPSHOT_STORE_INVALID", "store directory cannot be created");
      }
    }
  }
  let root: string;
  try {
    root = realpathRoot(storeDir);
  } catch {
    throw new SnapshotError("SNAPSHOT_STORE_INVALID", "store path is not a usable directory");
  }
  return root;
}

function posixDirname(path: string): string {
  const index = path.lastIndexOf("/");
  return index <= 0 ? "." : path.slice(0, index);
}

function fsyncTree(directory: string): void {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    throw new SnapshotError("SNAPSHOT_WRITE_FAILED", "staging directory cannot be read");
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      throw new SnapshotError("SNAPSHOT_SYMLINK_NOT_ALLOWED", "staging tree contains a symbolic link", {
        path: entry.name,
      });
    }
    if (entry.isDirectory()) fsyncTree(join(directory, entry.name));
  }
  try {
    fsyncDirectory(directory);
  } catch {
    throw new SnapshotError("SNAPSHOT_WRITE_FAILED", "staging directory cannot be fsync'd");
  }
}

/**
 * Write and fully verify a snapshot into a staging directory.
 *
 * Nothing is visible under the final ID yet. On any failure the staging tree
 * is removed before the error is rethrown; on success the caller owns it and
 * must `commitSnapshot` or `discardStagedSnapshot`.
 */
export function stageSnapshot(options: StageSnapshotOptions): StagedSnapshot {
  if (typeof options !== "object" || options === null || typeof options.readUnit !== "function") {
    throw new SnapshotError("SNAPSHOT_INPUT_INVALID", "stageSnapshot needs a readUnit function");
  }
  const storeDir = ensureStoreDirectory(options.storeDir);
  const manifest = validateSnapshotManifest(options.manifest);
  const id = snapshotId(manifest);
  const stagingRoot = join(storeDir, SNAPSHOT_STAGING_DIR);
  try {
    mkdirSync(stagingRoot, { mode: 0o700 });
  } catch (error) {
    const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : null;
    if (code !== "EEXIST") {
      throw new SnapshotError("SNAPSHOT_STORE_INVALID", "staging directory cannot be created");
    }
  }
  let stagingStats: Stats;
  try {
    stagingStats = lstatSync(stagingRoot);
  } catch {
    throw new SnapshotError("SNAPSHOT_STORE_INVALID", "staging directory cannot be inspected");
  }
  if (stagingStats.isSymbolicLink() || !stagingStats.isDirectory()) {
    throw new SnapshotError("SNAPSHOT_STORE_INVALID", "staging path must be a real directory");
  }
  let stagingDirectory: string;
  try {
    stagingDirectory = createPrivateDirectory(stagingRoot, "stage");
  } catch (error) {
    if (isFsSafeError(error)) {
      throw new SnapshotError("SNAPSHOT_WRITE_FAILED", "staging directory cannot be created", {
        details: { reason: error.code },
      });
    }
    throw error;
  }
  try {
    let byteCount = 0;
    for (const unit of manifest.units) {
      const parent = posixDirname(unit.path);
      if (parent !== ".") ensureDirectory(stagingDirectory, parent, 0o700);
      let data: Uint8Array;
      try {
        const read: unknown = options.readUnit(unit);
        if (typeof read !== "string" && !(read instanceof Uint8Array)) {
          throw new SnapshotError("SNAPSHOT_UNIT_READ_FAILED", "unit reader must return bytes or text", {
            path: unit.path,
          });
        }
        data = typeof read === "string" ? Buffer.from(read, "utf8") : Buffer.from(read);
      } catch (error) {
        if (isSnapshotError(error)) throw error;
        if (isFsSafeError(error)) {
          throw new SnapshotError("SNAPSHOT_UNIT_READ_FAILED", "unit cannot be read", {
            path: unit.path,
            details: { reason: error.code },
          });
        }
        throw new SnapshotError("SNAPSHOT_UNIT_READ_FAILED", "unit reader failed", { path: unit.path });
      }
      if (data.byteLength !== unit.bytes) {
        throw new SnapshotError("SNAPSHOT_UNIT_SIZE_MISMATCH", "unit byte size does not match the manifest", {
          path: unit.path,
          details: { expectedBytes: unit.bytes, actualBytes: data.byteLength },
        });
      }
      const digest = sha256(data);
      if (digest !== unit.sha256) {
        throw new SnapshotError("SNAPSHOT_UNIT_HASH_MISMATCH", "unit hash does not match the manifest", {
          path: unit.path,
          details: { expected: unit.sha256, actual: digest },
        });
      }
      try {
        writeFileExclusive(resolveConfined(stagingDirectory, unit.path), data, 0o600);
      } catch (error) {
        if (isFsSafeError(error)) {
          throw new SnapshotError("SNAPSHOT_WRITE_FAILED", "unit cannot be written", {
            path: unit.path,
            details: { reason: error.code },
          });
        }
        throw error;
      }
      byteCount += data.byteLength;
    }
    try {
      writeFileExclusive(join(stagingDirectory, SNAPSHOT_MANIFEST_FILE), serializeSnapshotManifest(manifest), 0o600);
      writeFileExclusive(join(stagingDirectory, SNAPSHOT_META_FILE), canonicalJson(createSnapshotMeta(options.meta)), 0o600);
    } catch (error) {
      if (isFsSafeError(error)) {
        throw new SnapshotError("SNAPSHOT_WRITE_FAILED", "snapshot metadata cannot be written", {
          details: { reason: error.code },
        });
      }
      throw error;
    }
    fsyncTree(stagingDirectory);
    verifySnapshot({ directory: stagingDirectory, expectedId: id });
    return Object.freeze({
      id,
      storeDir,
      stagingDirectory,
      manifest,
      unitCount: manifest.units.length,
      byteCount,
    });
  } catch (error) {
    try {
      removeTreeNoFollow(stagingDirectory);
    } catch {
      // The original failure is the one that matters.
    }
    if (isFsSafeError(error)) {
      throw new SnapshotError("SNAPSHOT_WRITE_FAILED", "staging filesystem operation failed", {
        details: { reason: error.code },
      });
    }
    throw error;
  }
}

/**
 * Publish a staged snapshot under its final ID.
 *
 * An existing valid snapshot is reused (`created: false`); an existing invalid
 * one is never overwritten and fails with `SNAPSHOT_EXISTS_INVALID`. When two
 * builders race, the rename is atomic and the loser verifies the winner.
 */
export function commitSnapshot(staged: StagedSnapshot): SnapshotCommitResult {
  if (typeof staged !== "object" || staged === null || !SNAPSHOT_ID_PATTERN.test(staged.id)) {
    throw new SnapshotError("SNAPSHOT_ID_INVALID", "commitSnapshot needs a staged snapshot with a valid ID");
  }
  const storeDir = ensureStoreDirectory(staged.storeDir);
  const stagingRoot = join(storeDir, SNAPSHOT_STAGING_DIR);
  const stagingPath = resolve(staged.stagingDirectory);
  if (!stagingPath.startsWith(`${stagingRoot}${sep}`)) {
    throw new SnapshotError("SNAPSHOT_STORE_INVALID", "staging directory is outside the store");
  }
  let stagingStats: Stats;
  try {
    stagingStats = lstatSync(stagingPath);
  } catch {
    throw new SnapshotError("SNAPSHOT_WRITE_FAILED", "staged snapshot is missing");
  }
  if (stagingStats.isSymbolicLink() || !stagingStats.isDirectory()) {
    throw new SnapshotError("SNAPSHOT_STORE_INVALID", "staged snapshot must be a real directory");
  }
  const finalDirectory = join(storeDir, snapshotDirectoryName(staged.id));
  let existing: Stats | null = null;
  try {
    existing = lstatSync(finalDirectory);
  } catch (error) {
    const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : null;
    if (code !== "ENOENT") {
      throw new SnapshotError("SNAPSHOT_STORE_INVALID", "snapshot target cannot be inspected");
    }
  }
  if (existing !== null) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new SnapshotError("SNAPSHOT_EXISTS_INVALID", "snapshot target exists but is not a directory", {
        path: basename(finalDirectory),
      });
    }
    try {
      verifySnapshot({ directory: finalDirectory, expectedId: staged.id });
    } catch (error) {
      if (isSnapshotError(error)) {
        throw new SnapshotError("SNAPSHOT_EXISTS_INVALID", "an existing snapshot failed verification", {
          path: basename(finalDirectory),
          details: { reason: error.code },
        });
      }
      throw error;
    }
    removeTreeNoFollow(stagingPath);
    return Object.freeze({ id: staged.id, directory: finalDirectory, created: false });
  }

  // Rebind the caller-supplied staged object to its content before publishing:
  // a forged StagedSnapshot must never be renamed into the store.
  try {
    verifySnapshot({ directory: stagingPath, expectedId: staged.id });
  } catch (error) {
    if (isSnapshotError(error)) throw error;
    throw new SnapshotError("SNAPSHOT_WRITE_FAILED", "staged snapshot cannot be verified before publish");
  }

  let renamed: boolean;
  try {
    renamed = renameDirectoryNoReplace(stagingPath, finalDirectory);
  } catch (error) {
    if (isFsSafeError(error)) {
      throw new SnapshotError("SNAPSHOT_WRITE_FAILED", "staged snapshot cannot be published", {
        details: { reason: error.code },
      });
    }
    throw error;
  }
  if (!renamed) {
    let stats: Stats;
    try {
      stats = lstatSync(finalDirectory);
    } catch {
      throw new SnapshotError("SNAPSHOT_WRITE_FAILED", "snapshot target disappeared during the race");
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new SnapshotError("SNAPSHOT_EXISTS_INVALID", "snapshot target exists but is not a directory", {
        path: basename(finalDirectory),
      });
    }
    try {
      verifySnapshot({ directory: finalDirectory, expectedId: staged.id });
    } catch (error) {
      if (isSnapshotError(error)) {
        throw new SnapshotError("SNAPSHOT_EXISTS_INVALID", "a concurrent snapshot failed verification", {
          path: basename(finalDirectory),
          details: { reason: error.code },
        });
      }
      throw error;
    }
    removeTreeNoFollow(stagingPath);
    return Object.freeze({ id: staged.id, directory: finalDirectory, created: false });
  }
  try {
    fsyncDirectory(storeDir);
  } catch {
    throw new SnapshotError("SNAPSHOT_WRITE_FAILED", "store directory cannot be fsync'd after publish");
  }
  return Object.freeze({ id: staged.id, directory: finalDirectory, created: true });
}

/** Remove a staged snapshot that was not committed. Safe to call twice. */
export function discardStagedSnapshot(staged: StagedSnapshot): void {
  if (typeof staged !== "object" || staged === null || typeof staged.stagingDirectory !== "string") {
    throw new SnapshotError("SNAPSHOT_INPUT_INVALID", "discardStagedSnapshot needs a staged snapshot");
  }
  const stagingRoot = join(resolve(staged.storeDir), SNAPSHOT_STAGING_DIR);
  const target = resolve(staged.stagingDirectory);
  if (target !== stagingRoot && !target.startsWith(`${stagingRoot}${sep}`)) {
    throw new SnapshotError("SNAPSHOT_STORE_INVALID", "staging directory is outside the store");
  }
  removeTreeNoFollow(target);
}

/* ------------------------------------------------------------------ */
/* Build from a corpus                                                 */
/* ------------------------------------------------------------------ */

interface UnitPlan {
  readonly unit: SnapshotUnit;
  readonly absolutePath: string;
}

function mapBuildError(error: unknown, code: SnapshotErrorCode, message: string): SnapshotError {
  if (isSnapshotError(error)) return error;
  if (isRegistryError(error)) {
    return new SnapshotError(code, message, { details: { registryCode: error.code } });
  }
  if (isContentError(error)) {
    return new SnapshotError(code, message, { details: { contentCode: error.code } });
  }
  if (isFsSafeError(error)) {
    return new SnapshotError(code, message, { details: { reason: error.code } });
  }
  if (isJsonError(error)) {
    return new SnapshotError(code, message, { details: { jsonCode: error.code } });
  }
  return new SnapshotError(code, message);
}

/**
 * Build a snapshot from a corpus root containing `skills/`, `references/` and
 * `sources/{registry.toml,registry.lock.json,content/}`.
 *
 * The registry, lockfile, corpus and locked content are validated before
 * anything is written. Units are hashed over their exact bytes; the manifest is
 * canonical; staging is verified and atomically published.
 */
export function buildSnapshot(options: BuildSnapshotOptions): SnapshotBuildResult {
  if (
    typeof options !== "object" ||
    options === null ||
    typeof options.corpusRoot !== "string" ||
    typeof options.storeDir !== "string"
  ) {
    throw new SnapshotError("SNAPSHOT_INPUT_INVALID", "buildSnapshot needs corpusRoot and storeDir");
  }
  let corpusRoot: string;
  try {
    corpusRoot = realpathRoot(options.corpusRoot);
  } catch {
    throw new SnapshotError("SNAPSHOT_INPUT_INVALID", "corpus root does not exist or is not a directory");
  }
  const registryPath = join(corpusRoot, SNAPSHOT_REGISTRY_UNIT);
  const lockPath = join(corpusRoot, SNAPSHOT_LOCK_UNIT);

  let bundle;
  try {
    bundle = loadSourceRegistry(registryPath, lockPath);
  } catch (error) {
    throw mapBuildError(error, "SNAPSHOT_INPUT_INVALID", "registry or lockfile cannot be loaded");
  }
  let corpus: Corpus;
  try {
    corpus = loadCorpus(corpusRoot);
  } catch (error) {
    throw mapBuildError(error, "SNAPSHOT_CORPUS_MISMATCH", "corpus cannot be loaded");
  }
  try {
    verifyLockedContent(corpusRoot, bundle.registry, bundle.lock);
  } catch (error) {
    throw mapBuildError(error, "SNAPSHOT_SOURCE_MISMATCH", "locked content does not verify");
  }
  try {
    resolveCorpusSources(corpus, bundle.registry);
  } catch (error) {
    throw mapBuildError(error, "SNAPSHOT_SOURCE_MISMATCH", "a corpus source is not in the registry");
  }

  const plans: UnitPlan[] = [];
  const planned = new Set<string>();
  const addPlan = (
    unitPath: string,
    absolutePath: string,
    kind: SnapshotUnitKind,
    sourceIds: readonly string[],
    license: string | null,
  ): void => {
    if (planned.has(unitPath)) {
      throw new SnapshotError("SNAPSHOT_UNIT_DUPLICATE", "unit path is planned twice", { path: unitPath });
    }
    planned.add(unitPath);
    let data: Uint8Array;
    try {
      data = readFileNoFollow(absolutePath, SNAPSHOT_LIMITS.maxUnitBytes);
    } catch (error) {
      throw mapBuildError(error, "SNAPSHOT_UNIT_READ_FAILED", "unit cannot be read");
    }
    const sortedSourceIds = [...new Set(sourceIds)].sort(compareJsonKeys);
    plans.push({
      unit: Object.freeze({
        path: unitPath,
        kind,
        sha256: sha256(data),
        bytes: data.byteLength,
        text: isTextBytes(data),
        sourceIds: Object.freeze(sortedSourceIds),
        license,
      }),
      absolutePath,
    });
  };

  addPlan(SNAPSHOT_REGISTRY_UNIT, registryPath, "registry", [], null);
  addPlan(SNAPSHOT_LOCK_UNIT, lockPath, "lock", [], null);
  for (const document of corpus.skills) {
    addPlan(`${SNAPSHOT_CONTENT_DIR}/${document.path}`, join(corpusRoot, document.path), "skill", document.sources, document.license);
  }
  for (const document of corpus.references) {
    addPlan(`${SNAPSHOT_CONTENT_DIR}/${document.path}`, join(corpusRoot, document.path), "reference", document.sources, document.license);
  }
  const registryById = new Map(bundle.registry.sources.map((source) => [source.id, source]));
  for (const entry of bundle.lock.sources) {
    const declaration = registryById.get(entry.id);
    if (declaration === undefined) {
      throw new SnapshotError("SNAPSHOT_SOURCE_MISMATCH", "lock entry has no registry source", {
        field: "sources",
      });
    }
    for (const file of entry.files) {
      const relative = `${entry.snapshotPath}/${file.path}`;
      addPlan(relative, join(corpusRoot, ...relative.split("/")), "source", [entry.id], declaration.license);
    }
  }

  const pins: SnapshotSourcePinInput[] = bundle.lock.sources.map((entry) => {
    const declaration = registryById.get(entry.id);
    if (declaration === undefined) {
      throw new SnapshotError("SNAPSHOT_SOURCE_MISMATCH", "lock entry has no registry source", {
        field: "sources",
      });
    }
    return {
      id: entry.id,
      version: entry.version,
      commit: entry.commit,
      retrievedAt: entry.retrievedAt,
      contentSha256: entry.contentSha256,
      snapshotPath: entry.snapshotPath,
      url: declaration.url,
      license: declaration.license,
    };
  });
  const manifest = createSnapshotManifest({ sources: pins, units: plans.map((plan) => plan.unit) });
  const planByPath = new Map(plans.map((plan) => [plan.unit.path, plan]));
  const staged = stageSnapshot({
    storeDir: options.storeDir,
    manifest,
    ...(options.meta === undefined ? {} : { meta: options.meta }),
    readUnit: (unit) => {
      const plan = planByPath.get(unit.path);
      if (plan === undefined) {
        throw new SnapshotError("SNAPSHOT_UNIT_MISSING", "unit has no planned source file", { path: unit.path });
      }
      try {
        return readFileNoFollow(plan.absolutePath, SNAPSHOT_LIMITS.maxUnitBytes);
      } catch (error) {
        throw mapBuildError(error, "SNAPSHOT_UNIT_READ_FAILED", "unit cannot be re-read");
      }
    },
  });
  try {
    const commit = commitSnapshot(staged);
    return Object.freeze({
      id: commit.id,
      directory: commit.directory,
      created: commit.created,
      unitCount: staged.unitCount,
      sourceCount: manifest.sources.length,
      byteCount: staged.byteCount,
    });
  } finally {
    discardStagedSnapshot(staged);
  }
}