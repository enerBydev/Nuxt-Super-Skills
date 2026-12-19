/**
 * Confined filesystem access: POSIX-relative path rules, symlink refusal,
 * bounded reads and exclusive writes.
 *
 * Every path handled here is relative to an explicit root and uses `/` as the
 * only separator, independent of the host OS. The rules are the ones already
 * enforced by the content and registry loaders: no empty, `.` or `..`
 * segments, no absolute path, no Windows drive or UNC prefix, no backslash,
 * no NUL or other control character, and every segment is an ASCII name.
 * Callers that must address documented hidden state (for example the
 * project-local `.nuxt-skills/` session directory) opt in with
 * `allowHiddenSegments`, which only permits one leading dot in a segment:
 * `.` and `..` remain rejected.
 *
 * Defences, in order:
 *
 * - lexical confinement: `resolve(root, relative)` must stay under `root`;
 * - component walk with `lstat`: every existing component is checked and a
 *   symbolic link is rejected, never followed;
 * - bounded no-follow reads: `open(O_NOFOLLOW)` + `fstat` + size limit, so a
 *   swapped final component cannot escape between check and read;
 * - exclusive writes: `O_CREAT|O_EXCL|O_NOFOLLOW`, `0600`, fsync of file and
 *   directory before a rename publishes anything.
 *
 * Residual limit: Node has no `openat`/directory file descriptor API, so a
 * hostile process that can replace a *parent* directory between the walk and
 * the write is not fully excluded. The threat model is untrusted snapshot
 * content and manifests, not a concurrent local attacker with write access to
 * the user's own store.
 */
import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import type { Stats } from "node:fs";
import { join, resolve, sep } from "node:path";

/** Hard limits applied by the filesystem helpers. */
export const FS_SAFE_LIMITS = Object.freeze({
  maxPathLength: 512,
  maxFileBytes: 16 * 1024 * 1024,
});

/** Stable filesystem-safety error codes. */
export const FS_SAFE_ERROR_CODES = Object.freeze([
  "UNSAFE_PATH",
  "OUTSIDE_ROOT",
  "NOT_FOUND",
  "READ_FAILED",
  "WRITE_FAILED",
  "SYMLINK_NOT_ALLOWED",
  "NOT_DIRECTORY",
  "NOT_REGULAR_FILE",
  "TOO_LARGE",
] as const);

/** Union of the stable filesystem-safety error codes. */
export type FsSafeErrorCode = (typeof FS_SAFE_ERROR_CODES)[number];

/** Details attached to a filesystem-safety error. */
export type FsSafeErrorDetails = Readonly<Record<string, string | number>>;

/** Typed error raised for every rejected path or filesystem operation. */
export class FsSafeError extends Error {
  readonly code: FsSafeErrorCode;
  /** Safe relative POSIX path, or `null` when the offending value is unsafe. */
  readonly path: string | null;
  readonly details: FsSafeErrorDetails;

  constructor(
    code: FsSafeErrorCode,
    message: string,
    path: string | null = null,
    details: FsSafeErrorDetails = {},
  ) {
    super(path === null ? `${code}: ${message}` : `${code} at ${path}: ${message}`);
    this.name = "FsSafeError";
    this.code = code;
    this.path = path;
    this.details = Object.freeze({ ...details });
  }
}

/** Narrow an unknown value to an `FsSafeError`. */
export function isFsSafeError(value: unknown): value is FsSafeError {
  return value instanceof FsSafeError;
}

function errorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) return null;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

/**
 * True when the string contains a C0 control character, DEL or a C1 control
 * (U+0080-U+009F, which includes the terminal CSI introducer U+009B).
 */
export function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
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
 * Return the value only when it is already a plain relative POSIX path that is
 * safe to print in an error or log; otherwise `null`.
 */
export function displaySafePath(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > FS_SAFE_LIMITS.maxPathLength) {
    return null;
  }
  if (
    value.includes("\0") ||
    value.includes("\\") ||
    value.startsWith("/") ||
    /^[A-Za-z]:/.test(value) ||
    hasControlCharacter(value)
  ) {
    return null;
  }
  return value;
}

/** Options for relative path validation. */
export interface RelativePathOptions {
  /** Maximum length in characters. Defaults to `FS_SAFE_LIMITS.maxPathLength`. */
  readonly maxLength?: number;
  /** Allow one trailing `/` (a directory prefix such as `docs/`). */
  readonly allowTrailingSlash?: boolean;
  /**
   * Allow segments with one leading dot (`.nuxt-skills`). `.` and `..` are
   * still rejected. Defaults to false.
   */
  readonly allowHiddenSegments?: boolean;
}

/** ASCII segment grammar shared with the content and registry loaders. */
export const SAFE_PATH_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Segment grammar when hidden (one leading dot) names are explicitly allowed. */
export const SAFE_HIDDEN_PATH_SEGMENT_PATTERN = /^\.?[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Validate a POSIX path relative to a root.
 *
 * Rejects: non-strings and empty strings, over-length values, NUL, backslash,
 * absolute paths, Windows drive and UNC forms, control characters, a trailing
 * separator (unless explicitly allowed), empty/current/parent segments and
 * segments outside `[A-Za-z0-9][A-Za-z0-9._-]*`.
 */
export function assertPosixRelativePath(value: unknown, options: RelativePathOptions = {}): string {
  const maxLength = options.maxLength ?? FS_SAFE_LIMITS.maxPathLength;
  const safe = displaySafePath(value);
  const fail = (message: string): never => {
    throw new FsSafeError("UNSAFE_PATH", message, safe, { value: renderValue(value) });
  };
  if (typeof value !== "string") {
    throw new FsSafeError("UNSAFE_PATH", "path must be a non-empty string", safe, {
      value: renderValue(value),
    });
  }
  const input = value;
  if (input.length === 0) {
    fail("path must be a non-empty string");
  }
  if (input.length > maxLength) {
    fail(`path is longer than ${maxLength} characters`);
  }
  if (input.includes("\0")) fail("path must not contain a NUL byte");
  if (input.includes("\\")) fail("path must use POSIX separators");
  if (input.startsWith("/")) fail("path must be relative");
  if (/^[A-Za-z]:/.test(input)) fail("path must not start with a drive letter");
  if (hasControlCharacter(input)) fail("path must not contain control characters");
  let path = input;
  if (path.endsWith("/")) {
    if (!options.allowTrailingSlash) fail("path must not end with a separator");
    path = path.slice(0, -1);
    if (path.length === 0) fail("path must not be the root");
  }
  const segmentPattern =
    options.allowHiddenSegments === true ? SAFE_HIDDEN_PATH_SEGMENT_PATTERN : SAFE_PATH_SEGMENT_PATTERN;
  for (const segment of path.split("/")) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      fail("path must not contain empty, current or parent segments");
    }
    if (!segmentPattern.test(segment)) {
      fail("path segments must be ASCII names without control characters");
    }
  }
  return input;
}

function isWithin(base: string, candidate: string): boolean {
  if (candidate === base) return true;
  const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
  return candidate.startsWith(prefix);
}

/** Resolve `relativePath` under `root` and prove it is lexically confined. */
export function resolveConfined(
  root: string,
  relativePath: string,
  options: RelativePathOptions = {},
): string {
  const safePath = assertPosixRelativePath(relativePath, options);
  const base = resolve(root);
  const full = resolve(base, safePath);
  if (!isWithin(base, full)) {
    throw new FsSafeError("OUTSIDE_ROOT", "path escapes the root", safePath);
  }
  return full;
}

/** The kind of entry a confined path must resolve to. */
export type ConfinedEntryKind = "any" | "file" | "directory";

/**
 * Walk `relativePath` under `root` without following symlinks and return the
 * real path of the final entry.
 *
 * The root itself is resolved with `realpath` (a symlinked home or `/tmp` is
 * normal); every component below it is `lstat`ed and must be a real
 * directory, except the final entry whose kind is checked by
 * `kind`.
 */
export function inspectConfinedPath(
  root: string,
  relativePath: string,
  kind: ConfinedEntryKind = "any",
  options: RelativePathOptions = {},
): string {
  const safePath = assertPosixRelativePath(relativePath, options);
  const realRoot = realpathRoot(root);
  let current = realRoot;
  const segments = safePath.split("/");
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment === undefined) continue;
    current = join(current, segment);
    let stats: Stats;
    try {
      stats = lstatSync(current);
    } catch {
      throw new FsSafeError("NOT_FOUND", "entry does not exist", safePath);
    }
    if (stats.isSymbolicLink()) {
      throw new FsSafeError("SYMLINK_NOT_ALLOWED", "symbolic links are not allowed", safePath);
    }
    const last = index === segments.length - 1;
    if (!last && !stats.isDirectory()) {
      throw new FsSafeError("NOT_DIRECTORY", "a parent component is not a directory", safePath);
    }
    if (last && kind === "file" && !stats.isFile()) {
      throw new FsSafeError("NOT_REGULAR_FILE", "expected a regular file", safePath);
    }
    if (last && kind === "directory" && !stats.isDirectory()) {
      throw new FsSafeError("NOT_DIRECTORY", "expected a directory", safePath);
    }
  }
  const real = realpathSync(current);
  if (!isWithin(realRoot, real)) {
    throw new FsSafeError("OUTSIDE_ROOT", "path escapes the root", safePath);
  }
  return real;
}

/** Resolve an existing root to its real directory path. */
export function realpathRoot(root: string): string {
  if (typeof root !== "string" || root.length === 0) {
    throw new FsSafeError("NOT_DIRECTORY", "root must be a non-empty path");
  }
  let real: string;
  try {
    real = realpathSync(root);
  } catch {
    throw new FsSafeError("NOT_FOUND", "root does not exist");
  }
  let stats: Stats;
  try {
    stats = lstatSync(real);
  } catch {
    throw new FsSafeError("NOT_FOUND", "root does not exist");
  }
  if (!stats.isDirectory()) {
    throw new FsSafeError("NOT_DIRECTORY", "root is not a directory");
  }
  return real;
}

/**
 * Create `relativePath` as a directory under an existing `root`, one segment
 * at a time, refusing symlinks at every level.
 */
export function ensureDirectory(
  root: string,
  relativePath: string,
  mode = 0o755,
  options: RelativePathOptions = {},
): string {
  const safePath = assertPosixRelativePath(relativePath, options);
  let current = realpathRoot(root);
  for (const segment of safePath.split("/")) {
    current = join(current, segment);
    try {
      mkdirSync(current, { mode });
    } catch (error) {
      if (errorCode(error) !== "EEXIST") {
        throw new FsSafeError("WRITE_FAILED", "directory cannot be created", safePath);
      }
    }
    let stats: Stats;
    try {
      stats = lstatSync(current);
    } catch {
      throw new FsSafeError("WRITE_FAILED", "directory cannot be inspected", safePath);
    }
    if (stats.isSymbolicLink()) {
      throw new FsSafeError("SYMLINK_NOT_ALLOWED", "symbolic links are not allowed", safePath);
    }
    if (!stats.isDirectory()) {
      throw new FsSafeError("NOT_DIRECTORY", "expected a directory", safePath);
    }
  }
  const real = realpathSync(current);
  const rootReal = realpathRoot(root);
  if (!isWithin(rootReal, real)) {
    throw new FsSafeError("OUTSIDE_ROOT", "path escapes the root", safePath);
  }
  return real;
}

/**
 * Read a regular file without following a final symlink and with a size cap.
 *
 * The open is non-blocking (`O_NONBLOCK` where the platform defines it) so a
 * FIFO or device can never hang the caller: the open returns and `fstat`
 * rejects anything that is not a regular file. The flag has no effect on
 * regular files.
 */
export function readFileNoFollow(path: string, maxBytes = FS_SAFE_LIMITS.maxFileBytes): Uint8Array {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new TypeError(`maxBytes must be a non-negative safe integer, received ${String(maxBytes)}`);
  }
  let descriptor: number | null = null;
  try {
    descriptor = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const stats = fstatSync(descriptor);
    if (!stats.isFile()) {
      throw new FsSafeError("NOT_REGULAR_FILE", "expected a regular file");
    }
    if (stats.size > maxBytes) {
      throw new FsSafeError("TOO_LARGE", "file exceeds the size limit", null, { maxBytes, size: stats.size });
    }
    const data = readFileSync(descriptor);
    if (data.byteLength > maxBytes) {
      throw new FsSafeError("TOO_LARGE", "file exceeds the size limit", null, { maxBytes });
    }
    return data;
  } catch (error) {
    if (error instanceof FsSafeError) throw error;
    const reason = errorCode(error) ?? "unknown";
    if (reason === "ENOENT") {
      throw new FsSafeError("NOT_FOUND", "file does not exist", null, { reason });
    }
    if (reason === "ELOOP") {
      throw new FsSafeError("SYMLINK_NOT_ALLOWED", "symbolic links are not allowed", null, { reason });
    }
    // A Unix socket cannot be opened as a file (ENXIO) and some devices
    // report ENODEV/ENOTSUP: they are non-regular entries, not read failures.
    if (reason === "ENXIO" || reason === "ENODEV" || reason === "ENOTSUP" || reason === "EOPNOTSUPP") {
      throw new FsSafeError("NOT_REGULAR_FILE", "expected a regular file", null, { reason });
    }
    throw new FsSafeError("READ_FAILED", "file cannot be read", null, { reason });
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

/**
 * Write a new file with `O_CREAT|O_EXCL|O_NOFOLLOW` (mode `0600`), fsync it and
 * close it. An existing path is never overwritten; on failure the partial file
 * is removed.
 */
export function writeFileExclusive(
  path: string,
  data: Uint8Array | string,
  mode = 0o600,
): void {
  const buffer = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
  let descriptor: number | null = null;
  let created = false;
  try {
    descriptor = openSync(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      mode,
    );
    created = true;
    let offset = 0;
    while (offset < buffer.byteLength) {
      offset += writeSync(descriptor, buffer, offset, buffer.byteLength - offset);
    }
    fsyncSync(descriptor);
  } catch (error) {
    if (descriptor !== null) {
      try {
        closeSync(descriptor);
      } catch {
        // The original failure is the one that matters.
      }
      descriptor = null;
    }
    // Only a file this call created may be removed: O_EXCL can fail with
    // EEXIST on a pre-existing file whose bytes must survive untouched.
    if (created) {
      try {
        unlinkSync(path);
      } catch {
        // The original failure is the one that matters.
      }
    }
    if (error instanceof FsSafeError) throw error;
    throw new FsSafeError("WRITE_FAILED", "file cannot be written");
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

/**
 * fsync a directory so a rename or file creation is durable. Platforms without
 * directory fsync (Windows) are tolerated; every other failure is reported.
 */
export function fsyncDirectory(path: string): void {
  let descriptor: number | null = null;
  try {
    descriptor = openSync(path, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
    fsyncSync(descriptor);
  } catch (error) {
    if (process.platform === "win32" && ["EINVAL", "ENOTSUP", "EBADF", "EPERM"].includes(errorCode(error) ?? "")) {
      return;
    }
    throw new FsSafeError("WRITE_FAILED", "directory cannot be fsync'd");
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

/**
 * Rename a directory only when the target does not already exist.
 *
 * Returns `true` after the rename and `false` when another builder won the
 * race or the target already exists. `rename` is atomic: a concurrent reader
 * sees either the old or the new directory, never a partial one. On POSIX a
 * rename onto a non-empty directory fails, which is exactly the no-overwrite
 * guarantee; an empty pre-created target directory could be replaced, so
 * callers must verify the target afterwards.
 */
export function renameDirectoryNoReplace(from: string, to: string): boolean {
  try {
    lstatSync(to);
    return false;
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      throw new FsSafeError("WRITE_FAILED", "target cannot be inspected");
    }
  }
  try {
    renameSync(from, to);
    return true;
  } catch (error) {
    const code = errorCode(error);
    if (code === "EEXIST" || code === "ENOTEMPTY" || code === "ENOTDIR") return false;
    if (code === "EPERM" || code === "EACCES") {
      try {
        lstatSync(to);
        return false;
      } catch {
        // Fall through to the reported failure.
      }
    }
    throw new FsSafeError("WRITE_FAILED", "directory cannot be renamed");
  }
}

/** Remove a file, symlink or directory tree without following symlinks. */
export function removeTreeNoFollow(path: string): void {
  let stats: Stats;
  try {
    stats = lstatSync(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    throw new FsSafeError("WRITE_FAILED", "path cannot be inspected");
  }
  try {
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      unlinkSync(path);
    } else {
      rmSync(path, { recursive: true, force: true });
    }
  } catch {
    throw new FsSafeError("WRITE_FAILED", "path cannot be removed");
  }
}

/** Create a fresh private directory under `parent`, retrying name collisions. */
export function createPrivateDirectory(parent: string, prefix: string): string {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const name = `${prefix}.${process.pid}.${randomBytes(8).toString("hex")}`;
    const directory = join(parent, name);
    try {
      mkdirSync(directory, { mode: 0o700 });
      return directory;
    } catch (error) {
      if (errorCode(error) === "EEXIST") continue;
      throw new FsSafeError("WRITE_FAILED", "staging directory cannot be created");
    }
  }
  throw new FsSafeError("WRITE_FAILED", "staging directory name could not be allocated");
}

/** List entry names of a directory sorted by UTF-16 code unit. */
export function listDirectorySorted(path: string): readonly string[] {
  try {
    return [...readdirSync(path)].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  } catch {
    throw new FsSafeError("READ_FAILED", "directory cannot be read");
  }
}