/**
 * Canonical session document and project-local snapshot pinning.
 *
 * ## Document
 *
 * A session is strict canonical JSON with exactly five fields:
 *
 * ```json
 * {
 *   "configHash": "<64 hex>",
 *   "createdAt": "2026-12-15T00:00:00.000Z",
 *   "schemaVersion": 1,
 *   "snapshotId": "sha256:<64 hex>",
 *   "toolVersion": "0.0.0"
 * }
 * ```
 *
 * `configHash` is the storage identity hash from `config.ts` (home, snapshot
 * store and session path). It binds a pin to the configuration that produced
 * it; a session loaded under a different configuration fails closed instead
 * of reading another store. `snapshotId` is the pin. `createdAt` is a UTC
 * timestamp and `toolVersion` identifies the writer.
 *
 * ## Lifecycle
 *
 * - `createSession` verifies the requested snapshot completely and returns a
 *   frozen in-memory session; it writes nothing.
 * - `activateSession` verifies first, then writes the session file atomically:
 *   an exclusive temporary file in the same directory, fsync, rename over the
 *   target and directory fsync. A failed verification leaves the previous
 *   session untouched; rollback is another activation of the previous ID.
 * - `loadSession` reads the project-local file without following symlinks,
 *   parses strict JSON (duplicate and prototype keys rejected), validates
 *   every field, checks `configHash` and the explicit snapshot override, and
 *   requires the pinned snapshot to be installed. It never falls back to a
 *   different snapshot.
 *
 * ## Exit codes
 *
 * API section 2 is the authority: invalid arguments/config are 2, integrity
 * failures are 4, missing snapshot content is 5 and unexpected write
 * failures are 1. The mapping is exported so tests and the CLI agree.
 *
 * No function here performs network access or edits a snapshot.
 */
import { randomBytes } from "node:crypto";
import { lstatSync, renameSync, unlinkSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { TextDecoder } from "node:util";
import {
  CONFIG_EXIT_CODE,
  SESSION_DIRECTORY_NAME,
  SESSION_FILE_NAME,
  SESSION_RELATIVE_PATH,
  ConfigError,
  toPosixPath,
} from "./config.js";
import type { ResolvedConfig } from "./config.js";
import {
  FsSafeError,
  ensureDirectory,
  fsyncDirectory,
  hasControlCharacter,
  inspectConfinedPath,
  readFileNoFollow,
  writeFileExclusive,
} from "./fs-safe.js";
import { JsonError, parseJsonStrict, canonicalJson } from "./json.js";
import {
  SNAPSHOT_ID_PATTERN,
  SnapshotError,
  snapshotDirectoryName,
  verifySnapshot,
} from "./snapshot.js";

/** Session document schema version understood by this build. */
export const SESSION_SCHEMA_VERSION = 1 as const;

/** Tool version written when the caller does not provide one. */
export const DEFAULT_TOOL_VERSION = "0.0.0" as const;

/** Hard limits applied to session documents and fields. */
export const SESSION_LIMITS = Object.freeze({
  maxSessionBytes: 64 * 1024,
  maxToolVersionLength: 64,
});

/** Stable session error codes. */
export const SESSION_ERROR_CODES = Object.freeze([
  "SESSION_INPUT_INVALID",
  "SESSION_NOT_FOUND",
  "SESSION_READ_FAILED",
  "SESSION_TOO_LARGE",
  "SESSION_INVALID_ENCODING",
  "SESSION_MALFORMED",
  "SESSION_DUPLICATE_KEY",
  "SESSION_UNSAFE_KEY",
  "SESSION_UNKNOWN_FIELD",
  "SESSION_MISSING_FIELD",
  "SESSION_INVALID_FIELD",
  "SESSION_UNSUPPORTED_VERSION",
  "SESSION_NOT_REGULAR",
  "SESSION_SYMLINK_NOT_ALLOWED",
  "SESSION_UNSAFE_PATH",
  "SESSION_CONFIG_MISMATCH",
  "SESSION_SNAPSHOT_MISMATCH",
  "SESSION_SNAPSHOT_UNAVAILABLE",
  "SESSION_SNAPSHOT_INVALID",
  "SESSION_WRITE_FAILED",
] as const);

/** Union of the stable session error codes. */
export type SessionErrorCode = (typeof SESSION_ERROR_CODES)[number];

/** Value allowed in session error details. */
export type SessionErrorDetailValue = string | number | readonly string[];

/** Machine-readable session error details. */
export type SessionErrorDetails = Readonly<Record<string, SessionErrorDetailValue>>;

/** Optional location and details attached to a session error. */
export interface SessionErrorContext {
  /** Safe POSIX-relative path or logical label, never an absolute host path. */
  readonly path?: string | null;
  readonly field?: string | null;
  readonly details?: SessionErrorDetails;
}

function formatSessionMessage(
  code: SessionErrorCode,
  message: string,
  context: SessionErrorContext,
): string {
  const path = context.path ?? null;
  return path === null ? `${code}: ${message}` : `${code} at ${path}: ${message}`;
}

/**
 * Typed error raised for every rejected session document or pin operation.
 * Consumers match on `code`, never on the message.
 */
export class SessionError extends Error {
  readonly code: SessionErrorCode;
  readonly path: string | null;
  readonly field: string | null;
  readonly details: SessionErrorDetails;

  constructor(code: SessionErrorCode, message: string, context: SessionErrorContext = {}) {
    super(formatSessionMessage(code, message, context));
    this.name = "SessionError";
    this.code = code;
    this.path = context.path ?? null;
    this.field = context.field ?? null;
    this.details = Object.freeze({ ...(context.details ?? {}) });
  }
}

/** Narrow an unknown value to a `SessionError`. */
export function isSessionError(value: unknown): value is SessionError {
  return value instanceof SessionError;
}

/**
 * Documented exit codes this module can produce (API section 2).
 * `OK` is included so callers share one table.
 */
export const SESSION_EXIT_CODES = Object.freeze({
  OK: 0,
  INTERNAL: 1,
  USAGE: 2,
  INTEGRITY: 4,
  UNAVAILABLE: 5,
});

/** Exit code produced by a session failure. */
export type SessionExitCode = 1 | 2 | 4 | 5;

/**
 * Stable error-to-exit-code mapping.
 *
 * - 2 USAGE: invalid arguments (bad IDs, timestamps, versions or config shape).
 * - 4 INTEGRITY: the pin cannot be trusted: malformed/tampered document,
 *   duplicate or prototype keys, unsafe path, symlink, config mismatch or a
 *   snapshot that fails verification.
 * - 5 UNAVAILABLE: the store, snapshot or session pin is not installed.
 * - 1 INTERNAL: the session file could not be written; no partial state is
 *   published by this module.
 *
 * `ConfigError` maps to 2 through `CONFIG_EXIT_CODE`.
 */
export const SESSION_ERROR_EXIT_CODES: Readonly<Record<SessionErrorCode, SessionExitCode>> =
  Object.freeze({
    SESSION_INPUT_INVALID: 2,
    SESSION_NOT_FOUND: 5,
    SESSION_READ_FAILED: 4,
    SESSION_TOO_LARGE: 4,
    SESSION_INVALID_ENCODING: 4,
    SESSION_MALFORMED: 4,
    SESSION_DUPLICATE_KEY: 4,
    SESSION_UNSAFE_KEY: 4,
    SESSION_UNKNOWN_FIELD: 4,
    SESSION_MISSING_FIELD: 4,
    SESSION_INVALID_FIELD: 4,
    SESSION_UNSUPPORTED_VERSION: 4,
    SESSION_NOT_REGULAR: 4,
    SESSION_SYMLINK_NOT_ALLOWED: 4,
    SESSION_UNSAFE_PATH: 4,
    SESSION_CONFIG_MISMATCH: 4,
    SESSION_SNAPSHOT_MISMATCH: 4,
    SESSION_SNAPSHOT_UNAVAILABLE: 5,
    SESSION_SNAPSHOT_INVALID: 4,
    SESSION_WRITE_FAILED: 1,
  });

/**
 * Exit code for a known error: a `SessionError` uses the table above, a
 * `ConfigError` is 2 (invalid config) and anything else is the documented
 * internal code 1.
 */
export function sessionExitCode(error: unknown): number {
  if (error instanceof SessionError) return SESSION_ERROR_EXIT_CODES[error.code];
  if (error instanceof ConfigError) return CONFIG_EXIT_CODE;
  return SESSION_EXIT_CODES.INTERNAL;
}

/** Immutable session pin. */
export interface Session {
  readonly schemaVersion: typeof SESSION_SCHEMA_VERSION;
  readonly snapshotId: string;
  readonly createdAt: string;
  readonly toolVersion: string;
  readonly configHash: string;
}

/** Options for `createSession` and `activateSession`. */
export interface CreateSessionOptions {
  readonly config: ResolvedConfig;
  /** Snapshot to pin; defaults to `config.snapshotId`. */
  readonly snapshotId?: string;
  /** UTC timestamp; defaults to now. */
  readonly createdAt?: string;
  /** Writer version; defaults to `DEFAULT_TOOL_VERSION`. */
  readonly toolVersion?: string;
}

/** Result of a successful activation. */
export interface ActivateSessionResult {
  readonly session: Session;
  /** Pin that was replaced, for rollback, or null when there was none. */
  readonly previousSnapshotId: string | null;
  readonly sessionFile: string;
}

const SESSION_FIELDS = ["schemaVersion", "snapshotId", "createdAt", "toolVersion", "configHash"] as const;
const SESSION_FIELD_SET: ReadonlySet<string> = new Set(SESSION_FIELDS);
const CONFIG_HASH_PATTERN = /^[0-9a-f]{64}$/;
const TIMESTAMP_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?Z$/;

function errorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) return null;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

function inputInvalid(message: string, field: string): never {
  throw new SessionError("SESSION_INPUT_INVALID", message, { field });
}

function invalidField(message: string, field: string): never {
  throw new SessionError("SESSION_INVALID_FIELD", message, {
    path: SESSION_RELATIVE_PATH,
    field,
  });
}

function parseTimestamp(value: unknown, fail: (message: string) => never): string {
  if (typeof value !== "string") fail("createdAt must be an ISO-8601 UTC timestamp");
  const text = value as string;
  const match = TIMESTAMP_PATTERN.exec(text);
  if (match === null || match[0] !== text) fail("createdAt must be an ISO-8601 UTC timestamp");
  const groups = match as RegExpExecArray;
  const year = Number(groups[1]);
  const month = Number(groups[2]);
  const day = Number(groups[3]);
  const hour = Number(groups[4]);
  const minute = Number(groups[5]);
  const second = Number(groups[6]);
  const millisecond = Number(groups[7] ?? "0");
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
    fail("createdAt must be a real UTC calendar timestamp");
  }
  return text;
}

function parseToolVersion(value: unknown, fail: (message: string) => never): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > SESSION_LIMITS.maxToolVersionLength ||
    value.trim() !== value ||
    hasControlCharacter(value)
  ) {
    fail("toolVersion must be a short plain string");
  }
  return value as string;
}

function parseSnapshotIdField(value: unknown, fail: (message: string) => never): string {
  if (typeof value !== "string" || !SNAPSHOT_ID_PATTERN.test(value)) {
    fail('snapshotId must be "sha256:" followed by 64 lowercase hexadecimal characters');
  }
  return value as string;
}

function parseConfigHashField(value: unknown, fail: (message: string) => never): string {
  if (typeof value !== "string" || !CONFIG_HASH_PATTERN.test(value)) {
    fail("configHash must be 64 lowercase hexadecimal characters");
  }
  return value as string;
}

/**
 * Validate a parsed JSON value as a session document and return a frozen copy.
 * Unknown, missing and mistyped fields are rejected; nothing is coerced.
 */
function sessionFromValue(value: unknown): Session {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SessionError("SESSION_MALFORMED", "session must be a JSON object", {
      path: SESSION_RELATIVE_PATH,
    });
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record).sort()) {
    if (!SESSION_FIELD_SET.has(key)) {
      throw new SessionError("SESSION_UNKNOWN_FIELD", `field ${JSON.stringify(key)} is not supported`, {
        path: SESSION_RELATIVE_PATH,
        field: key,
      });
    }
  }
  for (const field of SESSION_FIELDS) {
    if (!Object.hasOwn(record, field)) {
      throw new SessionError("SESSION_MISSING_FIELD", `field ${JSON.stringify(field)} is required`, {
        path: SESSION_RELATIVE_PATH,
        field,
      });
    }
  }
  const version = record["schemaVersion"];
  if (version !== SESSION_SCHEMA_VERSION) {
    if (typeof version === "number") {
      throw new SessionError(
        "SESSION_UNSUPPORTED_VERSION",
        `session schema version ${String(version)} is not supported`,
        {
          path: SESSION_RELATIVE_PATH,
          field: "schemaVersion",
          details: { supported: SESSION_SCHEMA_VERSION },
        },
      );
    }
    invalidField(`schemaVersion must be ${SESSION_SCHEMA_VERSION}`, "schemaVersion");
  }
  const snapshotId = parseSnapshotIdField(record["snapshotId"], (message) =>
    invalidField(message, "snapshotId"),
  );
  const createdAt = parseTimestamp(record["createdAt"], (message) =>
    invalidField(message, "createdAt"),
  );
  const toolVersion = parseToolVersion(record["toolVersion"], (message) =>
    invalidField(message, "toolVersion"),
  );
  const configHash = parseConfigHashField(record["configHash"], (message) =>
    invalidField(message, "configHash"),
  );
  return Object.freeze({
    schemaVersion: SESSION_SCHEMA_VERSION,
    snapshotId,
    createdAt,
    toolVersion,
    configHash,
  });
}

/** Serialize a session as canonical JSON (sorted keys, no whitespace). */
export function serializeSession(session: Session): string {
  return canonicalJson(sessionFromValue(session));
}

function assertResolvedConfig(config: unknown): asserts config is ResolvedConfig {
  if (typeof config !== "object" || config === null) {
    inputInvalid("config must be a resolved configuration", "config");
  }
  const record = config as Record<string, unknown>;
  for (const field of [
    "home",
    "projectRoot",
    "userConfigPath",
    "projectConfigPath",
    "sessionFile",
    "snapshotStore",
  ] as const) {
    const value = record[field];
    if (
      typeof value !== "string" ||
      value.length === 0 ||
      !isAbsolute(value) ||
      value.includes("\0")
    ) {
      inputInvalid(`${field} must be an absolute path`, field);
    }
  }
  const configHashValue = record["configHash"];
  if (typeof configHashValue !== "string" || !CONFIG_HASH_PATTERN.test(configHashValue)) {
    inputInvalid("configHash must be 64 lowercase hexadecimal characters", "configHash");
  }
  const snapshotId = record["snapshotId"];
  if (snapshotId !== null && (typeof snapshotId !== "string" || !SNAPSHOT_ID_PATTERN.test(snapshotId))) {
    inputInvalid("snapshotId must be null or a snapshot ID", "snapshotId");
  }
}

function assertSessionLayout(config: ResolvedConfig): void {
  const expected = join(config.projectRoot, SESSION_DIRECTORY_NAME, SESSION_FILE_NAME);
  if (resolve(config.sessionFile) !== resolve(expected)) {
    throw new SessionError(
      "SESSION_UNSAFE_PATH",
      "session file must be the project-local .nuxt-skills/session.json",
      { path: SESSION_RELATIVE_PATH },
    );
  }
}

function storeRelativePath(config: ResolvedConfig): string {
  const relativeStore = relative(config.home, config.snapshotStore);
  if (
    relativeStore.length === 0 ||
    isAbsolute(relativeStore) ||
    relativeStore === ".." ||
    relativeStore.startsWith(`..${sep}`)
  ) {
    throw new SessionError("SESSION_UNSAFE_PATH", "snapshot store must stay inside the home root", {
      path: SESSION_RELATIVE_PATH,
    });
  }
  return toPosixPath(relativeStore);
}

function mapStoreError(error: unknown): SessionError {
  if (error instanceof SessionError) return error;
  if (error instanceof FsSafeError) {
    switch (error.code) {
      case "NOT_FOUND":
        return new SessionError("SESSION_SNAPSHOT_UNAVAILABLE", "snapshot or store is not installed", {
          path: SESSION_RELATIVE_PATH,
          details: { reason: error.code },
        });
      case "SYMLINK_NOT_ALLOWED":
        return new SessionError("SESSION_SYMLINK_NOT_ALLOWED", "symbolic links are not allowed", {
          path: SESSION_RELATIVE_PATH,
          details: { reason: error.code },
        });
      case "UNSAFE_PATH":
      case "OUTSIDE_ROOT":
        return new SessionError("SESSION_UNSAFE_PATH", "snapshot store path is not confined", {
          path: SESSION_RELATIVE_PATH,
          details: { reason: error.code },
        });
      case "TOO_LARGE":
        return new SessionError("SESSION_TOO_LARGE", "snapshot store entry is too large", {
          path: SESSION_RELATIVE_PATH,
          details: { reason: error.code },
        });
      case "READ_FAILED":
        return new SessionError("SESSION_READ_FAILED", "snapshot store cannot be read", {
          path: SESSION_RELATIVE_PATH,
          details: { reason: error.code },
        });
      default:
        return new SessionError("SESSION_SNAPSHOT_INVALID", "snapshot store layout is invalid", {
          path: SESSION_RELATIVE_PATH,
          details: { reason: error.code },
        });
    }
  }
  return new SessionError("SESSION_SNAPSHOT_UNAVAILABLE", "snapshot store cannot be inspected", {
    path: SESSION_RELATIVE_PATH,
  });
}

function resolvePinnedSnapshotDirectory(config: ResolvedConfig, snapshotId: string): string {
  const storeRelative = storeRelativePath(config);
  let storeReal: string;
  try {
    storeReal = inspectConfinedPath(config.home, storeRelative, "directory", {
      allowHiddenSegments: true,
    });
  } catch (error) {
    throw mapStoreError(error);
  }
  let directoryName: string;
  try {
    directoryName = snapshotDirectoryName(snapshotId);
  } catch (error) {
    if (error instanceof SnapshotError) {
      throw new SessionError("SESSION_INPUT_INVALID", "snapshotId is not a valid snapshot ID", {
        field: "snapshotId",
      });
    }
    throw error;
  }
  try {
    return inspectConfinedPath(storeReal, directoryName, "directory");
  } catch (error) {
    throw mapStoreError(error);
  }
}

function verifyPinnedSnapshot(config: ResolvedConfig, snapshotId: string): void {
  const directory = resolvePinnedSnapshotDirectory(config, snapshotId);
  try {
    verifySnapshot({ directory, expectedId: snapshotId });
  } catch (error) {
    if (error instanceof SnapshotError) {
      if (error.code === "SNAPSHOT_NOT_FOUND") {
        throw new SessionError("SESSION_SNAPSHOT_UNAVAILABLE", "snapshot is not installed", {
          path: snapshotDirectoryName(snapshotId),
        });
      }
      throw new SessionError("SESSION_SNAPSHOT_INVALID", "pinned snapshot failed verification", {
        path: snapshotDirectoryName(snapshotId),
        details: { snapshotCode: error.code },
      });
    }
    throw new SessionError("SESSION_SNAPSHOT_INVALID", "pinned snapshot failed verification", {
      path: snapshotDirectoryName(snapshotId),
    });
  }
}

/**
 * Create an immutable in-memory session pin.
 *
 * The requested snapshot (explicit option, else `config.snapshotId`) is fully
 * verified with `verifySnapshot` before a session is returned. Nothing is
 * written: activation is a separate, explicit step.
 */
export function createSession(options: CreateSessionOptions): Session {
  if (typeof options !== "object" || options === null) {
    inputInvalid("options must be an object", "options");
  }
  const config = options.config;
  assertResolvedConfig(config);
  assertSessionLayout(config);
  const requested = options.snapshotId ?? config.snapshotId;
  if (requested === null) {
    inputInvalid("no snapshot is requested or configured", "snapshotId");
  }
  const snapshotId = parseSnapshotIdField(requested, (message) =>
    inputInvalid(message, "snapshotId"),
  );
  const createdAt = parseTimestamp(options.createdAt ?? new Date().toISOString(), (message) =>
    inputInvalid(message, "createdAt"),
  );
  const toolVersion = parseToolVersion(options.toolVersion ?? DEFAULT_TOOL_VERSION, (message) =>
    inputInvalid(message, "toolVersion"),
  );
  verifyPinnedSnapshot(config, snapshotId);
  return Object.freeze({
    schemaVersion: SESSION_SCHEMA_VERSION,
    snapshotId,
    createdAt,
    toolVersion,
    configHash: config.configHash,
  });
}

function mapJsonError(error: unknown): SessionError {
  if (error instanceof JsonError) {
    switch (error.code) {
      case "JSON_DUPLICATE_KEY":
        return new SessionError("SESSION_DUPLICATE_KEY", "duplicate object key", {
          path: SESSION_RELATIVE_PATH,
        });
      case "JSON_UNSAFE_KEY":
        return new SessionError("SESSION_UNSAFE_KEY", "prototype object key is not allowed", {
          path: SESSION_RELATIVE_PATH,
        });
      case "JSON_TOO_LARGE":
        return new SessionError("SESSION_TOO_LARGE", "session exceeds the size limit", {
          path: SESSION_RELATIVE_PATH,
          details: { maxBytes: SESSION_LIMITS.maxSessionBytes },
        });
      default:
        return new SessionError("SESSION_MALFORMED", "session is not valid JSON", {
          path: SESSION_RELATIVE_PATH,
        });
    }
  }
  return new SessionError("SESSION_MALFORMED", "session is not valid JSON", {
    path: SESSION_RELATIVE_PATH,
  });
}

function mapSessionPathError(error: unknown): SessionError {
  if (error instanceof FsSafeError) {
    switch (error.code) {
      case "NOT_FOUND":
        return new SessionError("SESSION_NOT_FOUND", "session is not installed", {
          path: SESSION_RELATIVE_PATH,
        });
      case "SYMLINK_NOT_ALLOWED":
        return new SessionError("SESSION_SYMLINK_NOT_ALLOWED", "symbolic links are not allowed", {
          path: SESSION_RELATIVE_PATH,
        });
      case "UNSAFE_PATH":
      case "OUTSIDE_ROOT":
      case "NOT_DIRECTORY":
        return new SessionError("SESSION_UNSAFE_PATH", "session path is not safe", {
          path: SESSION_RELATIVE_PATH,
          details: { reason: error.code },
        });
      case "NOT_REGULAR_FILE":
        return new SessionError("SESSION_NOT_REGULAR", "session must be a regular file", {
          path: SESSION_RELATIVE_PATH,
        });
      default:
        return new SessionError("SESSION_READ_FAILED", "session cannot be read", {
          path: SESSION_RELATIVE_PATH,
          details: { reason: error.code },
        });
    }
  }
  return new SessionError("SESSION_READ_FAILED", "session cannot be read", {
    path: SESSION_RELATIVE_PATH,
  });
}

/**
 * Load and validate the project session pin.
 *
 * The file is read without following symlinks, decoded as strict UTF-8 and
 * parsed as strict JSON. Every field is validated, `configHash` must match the
 * resolved configuration and an explicit snapshot override must agree with
 * the pin. The pinned snapshot must be installed; a corrupt session or an
 * inconsistent pin fails closed and never falls back to another snapshot.
 */
export function loadSession(config: ResolvedConfig): Session {
  assertResolvedConfig(config);
  assertSessionLayout(config);
  let realPath: string;
  try {
    realPath = inspectConfinedPath(config.projectRoot, SESSION_RELATIVE_PATH, "file", {
      allowHiddenSegments: true,
    });
  } catch (error) {
    throw mapSessionPathError(error);
  }
  let bytes: Uint8Array;
  try {
    bytes = readFileNoFollow(realPath, SESSION_LIMITS.maxSessionBytes);
  } catch (error) {
    if (error instanceof FsSafeError) throw mapSessionPathError(error);
    throw new SessionError("SESSION_READ_FAILED", "session cannot be read", {
      path: SESSION_RELATIVE_PATH,
    });
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new SessionError("SESSION_INVALID_ENCODING", "session is not valid UTF-8", {
      path: SESSION_RELATIVE_PATH,
    });
  }
  if (text.includes("\0")) {
    throw new SessionError("SESSION_INVALID_ENCODING", "session contains a NUL byte", {
      path: SESSION_RELATIVE_PATH,
    });
  }
  let parsed: unknown;
  try {
    parsed = parseJsonStrict(text, { maxBytes: SESSION_LIMITS.maxSessionBytes });
  } catch (error) {
    throw mapJsonError(error);
  }
  const session = sessionFromValue(parsed);
  if (session.configHash !== config.configHash) {
    throw new SessionError(
      "SESSION_CONFIG_MISMATCH",
      "session was written for a different configuration",
      { path: SESSION_RELATIVE_PATH, field: "configHash" },
    );
  }
  if (config.snapshotId !== null && config.snapshotId !== session.snapshotId) {
    throw new SessionError("SESSION_SNAPSHOT_MISMATCH", "session pin does not match the requested snapshot", {
      path: SESSION_RELATIVE_PATH,
      field: "snapshotId",
      details: { requested: config.snapshotId, pinned: session.snapshotId },
    });
  }
  resolvePinnedSnapshotDirectory(config, session.snapshotId);
  return session;
}

function mapWriteError(error: unknown): SessionError {
  if (error instanceof SessionError) return error;
  if (error instanceof FsSafeError) {
    switch (error.code) {
      case "SYMLINK_NOT_ALLOWED":
        return new SessionError("SESSION_SYMLINK_NOT_ALLOWED", "symbolic links are not allowed", {
          path: SESSION_RELATIVE_PATH,
        });
      case "UNSAFE_PATH":
      case "OUTSIDE_ROOT":
      case "NOT_DIRECTORY":
        return new SessionError("SESSION_UNSAFE_PATH", "session path is not safe", {
          path: SESSION_RELATIVE_PATH,
          details: { reason: error.code },
        });
      case "NOT_FOUND":
        return new SessionError("SESSION_INPUT_INVALID", "project root does not exist", {
          field: "config",
        });
      default:
        return new SessionError("SESSION_WRITE_FAILED", "session file cannot be written", {
          path: SESSION_RELATIVE_PATH,
          details: { reason: error.code },
        });
    }
  }
  return new SessionError("SESSION_WRITE_FAILED", "session file cannot be written", {
    path: SESSION_RELATIVE_PATH,
  });
}

/**
 * Best-effort read of the pin being replaced, for rollback.
 *
 * A missing, unreadable or corrupt previous session yields null: activation is
 * also the repair path and must not be blocked by the document it replaces.
 */
function readPreviousSnapshotId(path: string): string | null {
  try {
    const bytes = readFileNoFollow(path, SESSION_LIMITS.maxSessionBytes);
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (text.includes("\0")) return null;
    const parsed = parseJsonStrict(text, { maxBytes: SESSION_LIMITS.maxSessionBytes });
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const snapshotId = (parsed as Record<string, unknown>)["snapshotId"];
    return typeof snapshotId === "string" && SNAPSHOT_ID_PATTERN.test(snapshotId)
      ? snapshotId
      : null;
  } catch {
    return null;
  }
}

/**
 * Verify a snapshot and publish it as the project session pin.
 *
 * The snapshot is fully verified before anything is written. The session file
 * is then replaced atomically: exclusive temporary file in the same directory,
 * fsync, rename and directory fsync. Concurrent activations of the same file
 * converge on one complete document (the atomic rename has one winner and
 * readers see either the old or the new file); no snapshot is ever edited.
 * Activating a previous ID is the rollback.
 */
export function activateSession(options: CreateSessionOptions): ActivateSessionResult {
  const session = createSession(options);
  const config = options.config;
  let sessionDirectory: string;
  try {
    sessionDirectory = ensureDirectory(config.projectRoot, SESSION_DIRECTORY_NAME, 0o700, {
      allowHiddenSegments: true,
    });
  } catch (error) {
    throw mapWriteError(error);
  }
  const target = join(sessionDirectory, SESSION_FILE_NAME);

  let previousSnapshotId: string | null = null;
  let targetExists = false;
  try {
    const stats = lstatSync(target);
    targetExists = true;
    if (stats.isSymbolicLink()) {
      throw new SessionError("SESSION_SYMLINK_NOT_ALLOWED", "session file must not be a symbolic link", {
        path: SESSION_RELATIVE_PATH,
      });
    }
    if (!stats.isFile()) {
      throw new SessionError("SESSION_NOT_REGULAR", "session must be a regular file", {
        path: SESSION_RELATIVE_PATH,
      });
    }
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw mapWriteError(error);
  }
  if (targetExists) previousSnapshotId = readPreviousSnapshotId(target);

  const text = serializeSession(session);
  const tempPath = join(
    sessionDirectory,
    `.${SESSION_FILE_NAME}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
  );
  let renamed = false;
  try {
    writeFileExclusive(tempPath, text, 0o600);
    renameSync(tempPath, target);
    renamed = true;
    fsyncDirectory(sessionDirectory);
  } catch (error) {
    if (!renamed) {
      try {
        unlinkSync(tempPath);
      } catch {
        // The original failure is the one that matters.
      }
    }
    throw mapWriteError(error);
  }
  return Object.freeze({ session, previousSnapshotId, sessionFile: target });
}