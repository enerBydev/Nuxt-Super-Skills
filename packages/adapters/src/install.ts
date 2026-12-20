/**
 * Adapter orchestration: plan (dry run), install and uninstall.
 *
 * Plan and execution share one code path, so the diff a user reviews is the
 * diff that is written. Every write is atomic (temporary file, fsync, rename,
 * directory fsync) and is preceded by a backup of the original bytes: uninstall
 * restores those bytes exactly, and a failure rolls every already-written file
 * back. The state directory lives under the Nuxt Skills home:
 *
 *   <nuxtHome>/adapters/<host>/manifest.json   what was installed
 *   <nuxtHome>/adapters/<host>/pending.json    journal of an install in flight
 *   <nuxtHome>/adapters/<host>/files/<sha>.orig original bytes of every edited file
 *
 * The manifest is only trusted after every recorded path is checked against
 * the host's declared configuration paths, so a tampered manifest cannot make
 * uninstall write outside the host root.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import {
  HOST_ENV_SUPERSEDED,
  isAdapterHost,
  type AdapterHost,
  type HostLocation,
  type HostPaths,
} from "./capabilities.js";
import {
  hostAdapterFor,
  firstSymlinkComponent,
  inspectRegularTextFile,
  isWithin,
  pathKind,
} from "./detect.js";
import {
  jsonEqual,
  mergeInstructionBlock,
  mergeJsonMcp,
  mergeTomlMcp,
  parseJsonc,
  renderInstructionBlock,
  unifiedDiff,
  type InstructionSkillsInput,
  type MergeCollision,
  type MergeResult,
} from "./merge.js";

/** Stable adapter error codes. */
export const ADAPTER_ERROR_CODES = [
  "ADAPTER_UNSAFE_PATH",
  "ADAPTER_SYMLINK_NOT_ALLOWED",
  "ADAPTER_NOT_REGULAR_FILE",
  "ADAPTER_FILE_TOO_LARGE",
  "ADAPTER_FILE_NOT_UTF8",
  "ADAPTER_UNMANAGED_COLLISION",
  "ADAPTER_NOT_INSTALLED",
  "ADAPTER_STATE_INVALID",
  "ADAPTER_INSTALL_DRIFTED",
  "ADAPTER_UNINSTALL_DRIFTED",
  "ADAPTER_WRITE_FAILED",
  "ADAPTER_ROLLBACK_FAILED",
  "ADAPTER_SKILL_SOURCE_INVALID",
] as const;

/** Union of the stable adapter error codes. */
export type AdapterErrorCode = (typeof ADAPTER_ERROR_CODES)[number];

/** Typed error raised for every rejected adapter operation. */
export class AdapterError extends Error {
  readonly code: AdapterErrorCode;
  readonly path: string | null;
  readonly details: Readonly<Record<string, string | number | boolean>>;

  constructor(
    code: AdapterErrorCode,
    message: string,
    path: string | null = null,
    details: Readonly<Record<string, string | number | boolean>> = {},
  ) {
    super(path === null ? `${code}: ${message}` : `${code} at ${path}: ${message}`);
    this.name = "AdapterError";
    this.code = code;
    this.path = path;
    this.details = Object.freeze({ ...details });
  }
}

/** Narrow an unknown value to an `AdapterError`. */
export function isAdapterError(value: unknown): value is AdapterError {
  return value instanceof AdapterError;
}

/* ------------------------------------------------------------------ */
/* Public data shapes                                                  */
/* ------------------------------------------------------------------ */

/** Adapter operation. */
export type AdapterOperation = "install" | "uninstall";

/** What a planned path is for. */
export type AdapterFileRole = "instructions" | "mcp" | "skill" | "state" | "backup" | "directory";

/** What will happen to a planned path. */
export type AdapterFileAction = "create" | "update" | "unchanged" | "delete" | "restore";

/** One path in a plan, with its exact diff. */
export interface AdapterFilePlan {
  /** Absolute POSIX path. */
  readonly path: string;
  readonly role: AdapterFileRole;
  readonly action: AdapterFileAction;
  readonly beforeSha256: string | null;
  readonly afterSha256: string | null;
  /** Unified diff of the text change (empty for backups and unchanged files). */
  readonly diff: string;
  readonly note: string | null;
}

/** One collision that needs attention. */
export interface AdapterCollision {
  readonly path: string;
  readonly kind: string;
  readonly detail: string;
  /** True when `--force` can replace the conflicting content. */
  readonly forceable: boolean;
}

/** Skills surface summary. */
export interface AdapterSkillsStatus {
  readonly status: "planned" | "installed" | "unsupported" | "skipped" | "removed";
  readonly reason: string | null;
  readonly files: number;
}

/** The deterministic plan shared by `plan`, `install --dry-run` and install. */
export interface AdapterPlan {
  readonly host: AdapterHost;
  readonly operation: AdapterOperation;
  readonly dryRun: boolean;
  readonly force: boolean;
  readonly stateDirectory: string;
  readonly files: readonly AdapterFilePlan[];
  readonly collisions: readonly AdapterCollision[];
  readonly requiresForce: boolean;
  readonly blocked: boolean;
  readonly upToDate: boolean;
  readonly skills: AdapterSkillsStatus;
}

/** Result of `installAdapter`. */
export interface AdapterInstallResult {
  readonly plan: AdapterPlan;
  readonly installed: boolean;
  readonly alreadyInstalled: boolean;
}

/** Result of `uninstallAdapter`. */
export interface AdapterUninstallResult {
  readonly plan: AdapterPlan;
  readonly uninstalled: boolean;
}

/** Options shared by every adapter operation. */
export interface AdapterOptions {
  readonly host: AdapterHost;
  readonly location: HostLocation;
  /** Nuxt Skills home; the adapter state lives below `<nuxtHome>/adapters`. */
  readonly nuxtHome: string;
  readonly toolVersion: string;
}

/**
 * Options of `installAdapter` and `planAdapterInstall`. `force` and
 * `skillsSource` exist only here: uninstall never replaces drifted content
 * and never touches skills, so it does not accept them.
 */
export interface AdapterInstallOptions extends AdapterOptions {
  /** Replace unmanaged conflicting content instead of refusing. */
  readonly force?: boolean;
  /** Directory of skill directories to install; absent skips the skills surface. */
  readonly skillsSource?: string;
  readonly dryRun?: boolean;
}

/* ------------------------------------------------------------------ */
/* Constants and state model                                           */
/* ------------------------------------------------------------------ */

/** State directory name below the Nuxt Skills home. */
export const ADAPTER_STATE_DIRECTORY = "adapters" as const;
/** Install manifest file name. */
export const ADAPTER_MANIFEST_FILE = "manifest.json" as const;
/** Journal of an install in flight. */
export const ADAPTER_PENDING_FILE = "pending.json" as const;
/** Backup directory name. */
export const ADAPTER_BACKUP_DIRECTORY = "files" as const;
/** Manifest schema version. */
export const ADAPTER_MANIFEST_VERSION = 1 as const;
/** Maximum number of files copied for the skills surface. */
export const MAX_SKILL_FILES = 4096;

type ManagedRole = "instructions" | "mcp" | "skill";

interface ManifestFile {
  readonly path: string;
  readonly role: ManagedRole;
  readonly created: boolean;
  readonly originalSha256: string | null;
  readonly originalMode: number | null;
  readonly installedSha256: string;
  readonly backup: string | null;
}

interface AdapterManifest {
  readonly schemaVersion: typeof ADAPTER_MANIFEST_VERSION;
  readonly host: AdapterHost;
  readonly toolVersion: string;
  readonly files: readonly ManifestFile[];
  /** Directories this install created; uninstall removes them when empty. */
  readonly directories: readonly string[];
}

interface AdapterPending {
  readonly schemaVersion: typeof ADAPTER_MANIFEST_VERSION;
  readonly host: AdapterHost;
  readonly toolVersion: string;
  readonly files: readonly ManifestFile[];
  readonly directories: readonly string[];
}

interface StatePaths {
  readonly stateDirectory: string;
  readonly manifestFile: string;
  readonly pendingFile: string;
  readonly backupDirectory: string;
}

function statePathsFor(nuxtHome: string, host: AdapterHost): StatePaths {
  const stateDirectory = join(nuxtHome, ADAPTER_STATE_DIRECTORY, host);
  return {
    stateDirectory,
    manifestFile: join(stateDirectory, ADAPTER_MANIFEST_FILE),
    pendingFile: join(stateDirectory, ADAPTER_PENDING_FILE),
    backupDirectory: join(stateDirectory, ADAPTER_BACKUP_DIRECTORY),
  };
}

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

/** Absolute path with POSIX separators, for every serialized field. */
export function toPosixPath(path: string): string {
  return sep === "/" ? path : path.split(sep).join("/");
}

const PORTABLE_ABSOLUTE = /^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/;

/**
 * True when `value` is an absolute path in POSIX (`/`), drive-letter
 * (`C:/` or `C:\`) or UNC (`\\server\share`) form. The manifest accepts
 * all three when reading so a state file written on Windows is portable; it
 * always stores the POSIX form.
 */
export function isPortableAbsolutePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !value.includes("\u0000") &&
    PORTABLE_ABSOLUTE.test(value)
  );
}

/**
 * Normalize one manifest path to its stored form: an absolute path with `/`
 * separators. A Windows-style path (drive letter or UNC) has its backslashes
 * converted; a POSIX path is returned unchanged because a backslash is a
 * legal file-name character there. A non-absolute value is returned
 * unchanged so the caller can reject it.
 */
export function normalizeManifestPath(value: string): string {
  if (!isPortableAbsolutePath(value)) return value;
  if (/^[A-Za-z]:/.test(value)) {
    const rest = value.slice(2).replace(/\\/g, "/").replace(/\/{2,}/g, "/");
    return `${value.slice(0, 2)}${rest.startsWith("/") ? rest : `/${rest}`}`;
  }
  if (value.startsWith("\\") || value.startsWith("//")) {
    const rest = value.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/{2,}/g, "/");
    return `//${rest}`;
  }
  return value;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function planAction(before: string | null, after: string | null): AdapterFileAction {
  if (before === null && after === null) return "unchanged";
  if (before === null) return "create";
  if (after === null) return "delete";
  return before === after ? "unchanged" : "update";
}

function filePlan(
  path: string,
  role: AdapterFileRole,
  before: string | null,
  after: string | null,
  note: string | null = null,
): AdapterFilePlan {
  const posix = toPosixPath(path);
  return Object.freeze({
    path: posix,
    role,
    action: planAction(before, after),
    beforeSha256: before === null ? null : sha256Hex(before),
    afterSha256: after === null ? null : sha256Hex(after),
    diff: before === after ? "" : unifiedDiff(before ?? "", after ?? "", posix),
    note,
  });
}

function collisionOf(path: string, collision: MergeCollision): AdapterCollision {
  return Object.freeze({
    path: toPosixPath(path),
    kind: collision.kind,
    detail: collision.detail,
    forceable: collision.forceable,
  });
}

function canonicalJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/* ------------------------------------------------------------------ */
/* Path safety and atomic writes                                       */
/* ------------------------------------------------------------------ */

function anchorFor(target: string, anchors: readonly string[]): string {
  for (const anchor of anchors) {
    if (isWithin(anchor, target)) return anchor;
  }
  throw new AdapterError("ADAPTER_UNSAFE_PATH", "path escapes the declared configuration root", target);
}

function assertSafeTarget(target: string, anchors: readonly string[]): void {
  const anchor = anchorFor(target, anchors);
  const link = firstSymlinkComponent(anchor, target);
  if (link !== null) {
    throw new AdapterError("ADAPTER_SYMLINK_NOT_ALLOWED", "refusing to follow a symbolic link", link);
  }
  const kind = pathKind(target);
  if (kind === "directory" || kind === "other") {
    throw new AdapterError("ADAPTER_NOT_REGULAR_FILE", "target is not a regular file", target);
  }
}

/** Create `directory` (and missing parents) refusing symlink components. */
function ensureDirectory(directory: string, anchors: readonly string[], mode: number): void {
  const anchor = anchorFor(directory, anchors);
  const link = firstSymlinkComponent(anchor, directory);
  if (link !== null) {
    throw new AdapterError("ADAPTER_SYMLINK_NOT_ALLOWED", "refusing to follow a symbolic link", link);
  }
  const missing: string[] = [];
  let current = directory;
  while (pathKind(current) === "missing") {
    missing.push(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const path of missing.reverse()) {
    try {
      mkdirSync(path, { mode });
    } catch (error) {
      if (pathKind(path) !== "directory") {
        throw new AdapterError("ADAPTER_WRITE_FAILED", "cannot create directory", path, {
          cause: typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "unknown",
        });
      }
    }
  }
}

/** Directories below `target` that do not exist yet, deepest first. */
function missingDirectories(target: string): string[] {
  const missing: string[] = [];
  let current = target;
  while (pathKind(current) === "missing") {
    missing.push(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return missing;
}

/**
 * fsync a directory so a rename or file creation is durable. This mirrors
 * `fsyncDirectory` from `@nuxt-skills/core` (the adapters package stays
 * dependency-free by design): the Windows errors that mean "directory fsync
 * is unsupported" are tolerated, every other failure is reported.
 */
export function fsyncDirectory(directory: string): void {
  let descriptor = -1;
  try {
    descriptor = openSync(directory, fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0));
    fsyncSync(descriptor);
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String((error as { readonly code?: unknown }).code)
        : "UNKNOWN";
    if (process.platform === "win32" && ["EINVAL", "ENOTSUP", "EBADF", "EPERM"].includes(code)) {
      return;
    }
    throw new AdapterError("ADAPTER_WRITE_FAILED", "directory cannot be fsync'd", directory, {
      cause: code,
    });
  } finally {
    if (descriptor >= 0) closeSync(descriptor);
  }
}

function writeAll(descriptor: number, text: string): void {
  const bytes = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < bytes.length) {
    offset += writeSync(descriptor, bytes, offset, bytes.length - offset);
  }
}

/**
 * Atomically replace `target` with `text`.
 *
 * When `expectedBeforeSha256` is `null` the target must not exist; otherwise
 * its current bytes must hash to that value, so a concurrent edit is refused
 * before the rename publishes anything.
 */
function writeAtomic(
  target: string,
  text: string,
  mode: number,
  expectedBeforeSha256: string | null,
): void {
  const directory = dirname(target);
  const temp = join(
    directory,
    `.${basename(target)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
  );
  let descriptor = -1;
  try {
    descriptor = openSync(
      temp,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
      mode,
    );
    // openSync's mode is masked by the process umask. A replacement must keep
    // the recorded mode exactly; a new file keeps the umask semantics.
    if (expectedBeforeSha256 !== null) fchmodSync(descriptor, mode);
    writeAll(descriptor, text);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = -1;
    const current = readHostFileOrNull(target);
    const currentSha = current === null ? null : sha256Hex(current.text);
    if (currentSha !== expectedBeforeSha256) {
      throw new AdapterError("ADAPTER_WRITE_FAILED", "target changed after it was planned", target);
    }
    renameSync(temp, target);
    fsyncDirectory(directory);
  } catch (error) {
    if (descriptor >= 0) {
      try {
        closeSync(descriptor);
      } catch {
        // The original failure is the one that matters.
      }
    }
    try {
      unlinkSync(temp);
    } catch {
      // The temporary file may never have been created.
    }
    throw error;
  }
}

function removeFileExclusive(target: string, expectedSha256: string): void {
  const current = readHostFileOrNull(target);
  if (current === null || sha256Hex(current.text) !== expectedSha256) {
    throw new AdapterError("ADAPTER_WRITE_FAILED", "file changed after it was planned", target);
  }
  unlinkSync(target);
  fsyncDirectory(dirname(target));
}

/** Read a host file, or `null` when it does not exist. */
function readHostFileOrNull(path: string): { readonly text: string; readonly mode: number } | null {
  const result = inspectRegularTextFile(path);
  if (result.ok) return { text: result.text, mode: result.mode };
  switch (result.reason) {
    case "missing":
      return null;
    case "symlink":
      throw new AdapterError("ADAPTER_SYMLINK_NOT_ALLOWED", "refusing to follow a symbolic link", path);
    case "not-regular":
      throw new AdapterError("ADAPTER_NOT_REGULAR_FILE", "not a regular file", path);
    case "too-large":
      throw new AdapterError("ADAPTER_FILE_TOO_LARGE", "file exceeds the supported size limit", path);
    case "not-utf8":
      throw new AdapterError("ADAPTER_FILE_NOT_UTF8", "file is not strict UTF-8 text", path);
    case "unreadable":
      throw new AdapterError("ADAPTER_WRITE_FAILED", "file cannot be read", path);
  }
}

/* ------------------------------------------------------------------ */
/* State documents                                                     */
/* ------------------------------------------------------------------ */

function assertStateSafe(state: StatePaths, nuxtHome: string): void {
  for (const target of [state.stateDirectory, state.manifestFile, state.pendingFile, state.backupDirectory]) {
    const link = firstSymlinkComponent(nuxtHome, target);
    if (link !== null) {
      throw new AdapterError("ADAPTER_SYMLINK_NOT_ALLOWED", "refusing to follow a symbolic link", link);
    }
  }
}

function readStateText(path: string): string | null {
  const result = inspectRegularTextFile(path);
  if (result.ok) return result.text;
  if (result.reason === "missing") return null;
  throw new AdapterError("ADAPTER_STATE_INVALID", `state file is ${result.reason}`, path);
}

function parseManifestFile(path: string, text: string): AdapterManifest {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new AdapterError("ADAPTER_STATE_INVALID", "manifest is not valid JSON", path);
  }
  if (typeof value !== "object" || value === null) {
    throw new AdapterError("ADAPTER_STATE_INVALID", "manifest is not an object", path);
  }
  const record = value as Record<string, unknown>;
  if (record["schemaVersion"] !== ADAPTER_MANIFEST_VERSION) {
    throw new AdapterError("ADAPTER_STATE_INVALID", "unsupported manifest schema version", path);
  }
  if (!isAdapterHost(record["host"])) {
    throw new AdapterError("ADAPTER_STATE_INVALID", "manifest names an unknown host", path);
  }
  if (typeof record["toolVersion"] !== "string" || !Array.isArray(record["files"])) {
    throw new AdapterError("ADAPTER_STATE_INVALID", "manifest is missing required fields", path);
  }
  if (!Array.isArray(record["directories"])) {
    throw new AdapterError("ADAPTER_STATE_INVALID", "manifest is missing its directory list", path);
  }
  const directories: string[] = [];
  for (const entry of record["directories"]) {
    if (typeof entry !== "string" || !isPortableAbsolutePath(entry)) {
      throw new AdapterError("ADAPTER_STATE_INVALID", "manifest directory entry is invalid", path);
    }
    const directory = normalizeManifestPath(entry);
    if (directories.includes(directory)) {
      throw new AdapterError("ADAPTER_STATE_INVALID", "manifest repeats a directory", path);
    }
    directories.push(directory);
  }
  directories.sort();
  const seen = new Set<string>();
  const files: ManifestFile[] = [];
  for (const entry of record["files"]) {
    if (typeof entry !== "object" || entry === null) {
      throw new AdapterError("ADAPTER_STATE_INVALID", "manifest file entry is not an object", path);
    }
    const file = entry as Record<string, unknown>;
    const filePath = file["path"];
    const role = file["role"];
    if (typeof filePath !== "string" || !isPortableAbsolutePath(filePath)) {
      throw new AdapterError("ADAPTER_STATE_INVALID", "manifest path must be absolute", path);
    }
    const normalizedPath = normalizeManifestPath(filePath);
    if (seen.has(normalizedPath)) {
      throw new AdapterError("ADAPTER_STATE_INVALID", "manifest repeats a path", path);
    }
    seen.add(normalizedPath);
    if (role !== "instructions" && role !== "mcp" && role !== "skill") {
      throw new AdapterError("ADAPTER_STATE_INVALID", "manifest role is unknown", path);
    }
    if (typeof file["created"] !== "boolean" || !isSha256Hex(file["installedSha256"])) {
      throw new AdapterError("ADAPTER_STATE_INVALID", "manifest file entry is incomplete", path);
    }
    const originalSha = file["originalSha256"];
    const originalMode = file["originalMode"];
    const backup = file["backup"];
    if (originalSha !== null && !isSha256Hex(originalSha)) {
      throw new AdapterError("ADAPTER_STATE_INVALID", "manifest original hash is invalid", path);
    }
    if (originalMode !== null && (typeof originalMode !== "number" || originalMode < 0 || originalMode > 0o777)) {
      throw new AdapterError("ADAPTER_STATE_INVALID", "manifest original mode is invalid", path);
    }
    if (backup !== null && (typeof backup !== "string" || !/^files\/[0-9a-f]{64}\.orig$/.test(backup))) {
      throw new AdapterError("ADAPTER_STATE_INVALID", "manifest backup name is invalid", path);
    }
    // Backups are content-addressed, so two files with identical original
    // bytes legitimately share one backup; uninstall deletes each name once.
    if (file["created"] === false && (originalSha === null || backup === null)) {
      throw new AdapterError("ADAPTER_STATE_INVALID", "a replaced file needs its original hash and backup", path);
    }
    files.push(
      Object.freeze({
        path: normalizedPath,
        role,
        created: file["created"],
        originalSha256: originalSha,
        originalMode: originalMode,
        installedSha256: file["installedSha256"],
        backup,
      }),
    );
  }
  files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return Object.freeze({
    schemaVersion: ADAPTER_MANIFEST_VERSION,
    host: record["host"],
    toolVersion: record["toolVersion"],
    files: Object.freeze(files),
    directories: Object.freeze(directories),
  });
}

function parsePendingFile(path: string, text: string): AdapterPending {
  const manifest = parseManifestFile(path, text);
  return Object.freeze({
    schemaVersion: manifest.schemaVersion,
    host: manifest.host,
    toolVersion: manifest.toolVersion,
    files: manifest.files,
    directories: manifest.directories,
  });
}

function manifestText(manifest: AdapterManifest): string {
  return canonicalJson(manifest);
}

function pendingText(pending: AdapterPending): string {
  return canonicalJson(pending);
}

/**
 * A manifest may only describe paths the host declares: the instruction file,
 * the MCP configuration, or a file strictly below the skills directory.
 */
function assertManifestPaths(manifest: AdapterManifest, host: AdapterHost, location: HostLocation): void {
  const paths = hostAdapterFor(host).resolvePaths(location);
  // The manifest stores POSIX paths; compare in the same form on every OS so
  // a Windows drive path is checked as C:/Users/... on both sides.
  const envRoots = [
    paths.environment.hostDirectory,
    dirname(paths.mcpFile),
    ...paths.environment.applied.map((entry) => entry.root),
  ].filter((root): root is string => root !== null);
  const anchors = [location.home, paths.environment.configHome, ...envRoots]
    .filter((anchor, index, all) => all.indexOf(anchor) === index)
    .map(toPosixPath);
  // A host root selected by an environment override may itself have been
  // created by the install, so it is the only anchor a manifest directory may
  // equal; the user home and config home stay off-limits as whole trees.
  const equalAllowed = new Set(envRoots.map(toPosixPath));
  const instructionsFile = toPosixPath(paths.instructionsFile);
  const mcpFile = toPosixPath(paths.mcpFile);
  const skillsDir = paths.skillsDir === null ? null : toPosixPath(paths.skillsDir);
  for (const directory of manifest.directories) {
    const confined = anchors.some(
      (anchor) =>
        isWithin(anchor, directory) && (directory !== anchor || equalAllowed.has(directory)),
    );
    if (!confined) {
      throw new AdapterError("ADAPTER_STATE_INVALID", "manifest directory is outside the host configuration", directory);
    }
  }
  for (const file of manifest.files) {
    const allowed =
      file.path === instructionsFile ||
      file.path === mcpFile ||
      (skillsDir !== null && file.path !== skillsDir && isWithin(skillsDir, file.path));
    if (!allowed) {
      throw new AdapterError("ADAPTER_STATE_INVALID", "manifest path is outside the host configuration", file.path);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Skills source                                                       */
/* ------------------------------------------------------------------ */

interface SkillFile {
  readonly skill: string;
  readonly relative: string;
  readonly absolute: string;
  readonly text: string;
}

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function walkSkillDirectory(
  root: string,
  skill: string,
  relativeDirectory: string,
  output: SkillFile[],
): void {
  const directory = relativeDirectory === "" ? join(root, skill) : join(root, skill, relativeDirectory);
  const entries = readdirSync(directory, { withFileTypes: true })
    .map((entry) => entry.name)
    .sort();
  for (const name of entries) {
    if (!SAFE_SEGMENT.test(name) || name === "." || name === "..") {
      throw new AdapterError("ADAPTER_SKILL_SOURCE_INVALID", "unsafe entry name in the skills source", join(directory, name));
    }
    const absolute = join(directory, name);
    const relative = relativeDirectory === "" ? name : `${relativeDirectory}/${name}`;
    const kind = pathKind(absolute);
    if (kind === "symlink") {
      throw new AdapterError("ADAPTER_SKILL_SOURCE_INVALID", "the skills source contains a symbolic link", absolute);
    }
    if (kind === "directory") {
      walkSkillDirectory(root, skill, relative, output);
      continue;
    }
    if (kind !== "file") {
      throw new AdapterError("ADAPTER_SKILL_SOURCE_INVALID", "the skills source contains a special file", absolute);
    }
    const read = inspectRegularTextFile(absolute);
    if (!read.ok) {
      throw new AdapterError("ADAPTER_SKILL_SOURCE_INVALID", `skill file is ${read.reason}`, absolute);
    }
    output.push(Object.freeze({ skill, relative, absolute, text: read.text }));
    if (output.length > MAX_SKILL_FILES) {
      throw new AdapterError("ADAPTER_SKILL_SOURCE_INVALID", `more than ${MAX_SKILL_FILES} skill files`, absolute);
    }
  }
}

/**
 * Installed name of the canonical router skill. The canonical pack keeps the
 * router at the root of `skills/`; a host skills directory needs one
 * directory per skill, so the root `SKILL.md` is installed here.
 */
export const CANONICAL_ROUTER_SKILL = "nuxt-super-skills" as const;

/**
 * True when `source` is the canonical pack layout: a root `SKILL.md` (the
 * router) plus at least one domain directory with its own `SKILL.md`. The
 * CLI uses it to decide whether a default skills tree is really the product's
 * pack before installing anything.
 */
export function isCanonicalSkillsSource(source: string): boolean {
  try {
    if (pathKind(source) !== "directory") return false;
    if (pathKind(join(source, "SKILL.md")) !== "file") return false;
    const domains = readdirSync(source, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    return (
      domains.length > 0 &&
      domains.every((entry) => pathKind(join(source, entry.name, "SKILL.md")) === "file")
    );
  } catch {
    return false;
  }
}

function collectSkillFiles(source: string): readonly SkillFile[] {
  if (pathKind(source) !== "directory") {
    throw new AdapterError("ADAPTER_SKILL_SOURCE_INVALID", "the skills source is not a directory", source);
  }
  const entries = readdirSync(source, { withFileTypes: true })
    .map((entry) => entry.name)
    .sort();
  const output: SkillFile[] = [];
  const routerFile = join(source, "SKILL.md");
  const hasRouter = pathKind(routerFile) === "file";
  if (hasRouter && entries.includes(CANONICAL_ROUTER_SKILL)) {
    throw new AdapterError(
      "ADAPTER_SKILL_SOURCE_INVALID",
      `the skills source has both a root SKILL.md and a ${CANONICAL_ROUTER_SKILL} directory`,
      source,
    );
  }
  for (const skill of entries) {
    if (skill === "SKILL.md" && hasRouter) continue;
    if (!SAFE_SEGMENT.test(skill) || skill === "." || skill === "..") {
      throw new AdapterError("ADAPTER_SKILL_SOURCE_INVALID", "unsafe skill directory name", join(source, skill));
    }
    const directory = join(source, skill);
    if (pathKind(directory) !== "directory") {
      throw new AdapterError("ADAPTER_SKILL_SOURCE_INVALID", "every skill entry must be a directory", directory);
    }
    if (pathKind(join(directory, "SKILL.md")) !== "file") {
      throw new AdapterError("ADAPTER_SKILL_SOURCE_INVALID", "every skill needs a SKILL.md", directory);
    }
    walkSkillDirectory(source, skill, "", output);
  }
  if (hasRouter) {
    // Canonical mapping: router -> <host skills>/nuxt-super-skills/SKILL.md,
    // domains -> their own directories.
    const read = inspectRegularTextFile(routerFile);
    if (!read.ok) {
      throw new AdapterError("ADAPTER_SKILL_SOURCE_INVALID", `router SKILL.md is ${read.reason}`, routerFile);
    }
    output.unshift(
      Object.freeze({ skill: CANONICAL_ROUTER_SKILL, relative: "SKILL.md", absolute: routerFile, text: read.text }),
    );
  }
  return Object.freeze(output);
}

/* ------------------------------------------------------------------ */
/* Planning                                                            */
/* ------------------------------------------------------------------ */

interface PlannedWrite {
  readonly path: string;
  readonly role: ManagedRole;
  readonly beforeText: string | null;
  readonly beforeMode: number | null;
  readonly afterText: string;
  readonly note: string | null;
}

interface PlanInternals {
  readonly plan: AdapterPlan;
  readonly host: AdapterHost;
  readonly location: HostLocation;
  readonly anchors: readonly string[];
  readonly writes: readonly PlannedWrite[];
  readonly manifestFile: string;
  readonly manifestBeforeText: string | null;
  readonly manifestAfterText: string;
  readonly manifestAfter: AdapterManifest;
  readonly newBackups: readonly { readonly name: string; readonly text: string }[];
  readonly backupsToDelete: readonly string[];
  readonly newDirectories: readonly string[];
  readonly blocking: boolean;
}

/**
 * Roots a write may land in: the user home, the XDG config home and every
 * root the host environment selected (a relocated host directory or an
 * explicit MCP document). Only these validated roots become anchors.
 */
function anchorsFor(location: HostLocation, paths: HostPaths): readonly string[] {
  const anchors = [location.home];
  for (const root of [
    location.configHome ?? join(location.home, ".config"),
    paths.environment.hostDirectory,
    dirname(paths.mcpFile),
    dirname(paths.instructionsFile),
    ...paths.environment.applied.map((entry) => entry.root),
  ]) {
    if (root !== null && !anchors.includes(root)) anchors.push(root);
  }
  return Object.freeze(anchors);
}

function mergeMcp(
  adapter: ReturnType<typeof hostAdapterFor>,
  current: string | null,
  force: boolean,
): MergeResult {
  const capability = adapter.capability.mcp;
  if (capability.format === "toml") {
    return mergeTomlMcp(current, capability.keyPath, adapter.mcpServerToml ?? [], { force });
  }
  return mergeJsonMcp(current, capability.keyPath, adapter.mcpServerJson, { force });
}

/** Member of a parsed JSON document: present tells "absent" from "null". */
function jsonEntryAt(
  text: string,
  keyPath: readonly string[],
): { readonly present: boolean; readonly value: unknown } {
  try {
    let cursor: unknown = parseJsonc(text).value;
    for (const key of keyPath) {
      if (typeof cursor !== "object" || cursor === null || Array.isArray(cursor)) {
        return { present: false, value: undefined };
      }
      const record = cursor as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(record, key)) {
        return { present: false, value: undefined };
      }
      cursor = record[key];
    }
    return { present: true, value: cursor };
  } catch {
    return { present: false, value: undefined };
  }
}

function planInstall(options: AdapterInstallOptions): PlanInternals {
  const adapter = hostAdapterFor(options.host);
  const capability = adapter.capability;
  const paths = adapter.resolvePaths(options.location);
  const anchors = anchorsFor(options.location, paths);
  const state = statePathsFor(options.nuxtHome, options.host);
  assertStateSafe(state, options.nuxtHome);
  const force = options.force === true;

  const pendingTextBefore = readStateText(state.pendingFile);
  if (pendingTextBefore !== null) {
    parsePendingFile(state.pendingFile, pendingTextBefore);
  }
  const manifestBeforeText = readStateText(state.manifestFile);
  const manifestBefore =
    manifestBeforeText === null ? null : parseManifestFile(state.manifestFile, manifestBeforeText);
  if (manifestBefore !== null) {
    if (manifestBefore.host !== options.host) {
      throw new AdapterError("ADAPTER_STATE_INVALID", "manifest belongs to another host", state.manifestFile);
    }
    assertManifestPaths(manifestBefore, options.host, options.location);
  }

  const collisions: AdapterCollision[] = [];
  for (const entry of paths.environment.ignored) {
    if (entry.reason.startsWith(HOST_ENV_SUPERSEDED)) continue;
    collisions.push(
      Object.freeze({
        path: entry.value,
        kind: "host-environment",
        detail: `${entry.variable} ${entry.reason}; fix or unset it before installing`,
        forceable: false,
      }),
    );
  }
  if (pendingTextBefore !== null) {
    collisions.push(
      Object.freeze({
        path: toPosixPath(state.pendingFile),
        kind: "state-pending",
        detail: "an interrupted install is pending; run install or uninstall to recover it",
        forceable: false,
      }),
    );
  }

  assertSafeTarget(paths.instructionsFile, anchors);
  assertSafeTarget(paths.mcpFile, anchors);

  // The skills source decides both the copied files and what the instruction
  // block may truthfully say about them.
  const skillsSource =
    capability.skills.supported && paths.skillsDir !== null && options.skillsSource !== undefined
      ? collectSkillFiles(options.skillsSource)
      : null;
  const skillNames = skillsSource === null ? [] : [...new Set(skillsSource.map((file) => file.skill))];
  if (skillNames.includes("nuxt-super-skills")) {
    skillNames.splice(skillNames.indexOf("nuxt-super-skills"), 1);
    skillNames.unshift("nuxt-super-skills");
  }
  const skillsForBlock: InstructionSkillsInput =
    !capability.skills.supported || paths.skillsDir === null
      ? Object.freeze({ status: "unsupported" as const, names: Object.freeze([]) })
      : skillsSource === null || skillsSource.length === 0
        ? Object.freeze({ status: "skipped" as const, names: Object.freeze([]) })
        : Object.freeze({ status: "installed" as const, names: Object.freeze(skillNames) });

  const instructionBefore = readHostFileOrNull(paths.instructionsFile);
  const block = renderInstructionBlock({
    host: options.host,
    toolVersion: options.toolVersion,
    skills: skillsForBlock,
    mcpServerName: adapter.mcpServerName,
  });
  const instructionMerge = mergeInstructionBlock(instructionBefore?.text ?? null, block, { force });
  for (const collision of instructionMerge.collisions) {
    collisions.push(collisionOf(paths.instructionsFile, collision));
  }

  const mcpBefore = readHostFileOrNull(paths.mcpFile);
  let mcpMerge = mergeMcp(adapter, mcpBefore?.text ?? null, force);
  for (const collision of mcpMerge.collisions) {
    collisions.push(collisionOf(paths.mcpFile, collision));
  }
  if (capability.mcp.format === "json") {
    // The host loads opencode.json and opencode.jsonc together (and an
    // explicit OPENCODE_CONFIG on top): never duplicate the entry there and
    // never silently shadow a different one.
    for (const alternate of paths.mcpAlternates) {
      const alternateText = readHostFileOrNull(alternate)?.text ?? null;
      if (alternateText === null) continue;
      const entry = jsonEntryAt(alternateText, capability.mcp.keyPath);
      if (!entry.present) continue;
      if (jsonEqual(entry.value, adapter.mcpServerJson)) {
        if (mcpMerge.changed && mcpMerge.collisions.length === 0) {
          mcpMerge = Object.freeze({
            text: mcpBefore?.text ?? "",
            changed: false,
            collisions: mcpMerge.collisions,
          });
        }
      } else {
        collisions.push(
          Object.freeze({
            path: toPosixPath(alternate),
            kind: "mcp-entry",
            detail: `${capability.mcp.keyPath.join(".")} is already defined with a different value`,
            forceable: false,
          }),
        );
      }
    }
    const legacyKeyPath = capability.mcp.legacyKeyPath;
    if (legacyKeyPath !== undefined) {
      for (const document of [paths.mcpFile, ...paths.mcpAlternates]) {
        const text =
          document === paths.mcpFile
            ? (mcpBefore?.text ?? null)
            : (readHostFileOrNull(document)?.text ?? null);
        if (text === null) continue;
        if (!jsonEntryAt(text, legacyKeyPath).present) continue;
        collisions.push(
          Object.freeze({
            path: toPosixPath(document),
            kind: "mcp-entry-legacy",
            detail: `${legacyKeyPath.join(".")} uses the deprecated pre-V2 shape; remove or migrate it`,
            forceable: false,
          }),
        );
      }
    }
  }

  const writes: PlannedWrite[] = [];
  const skillsWrites: PlannedWrite[] = [];
  let skillsStatus: AdapterSkillsStatus;
  if (!capability.skills.supported || paths.skillsDir === null) {
    skillsStatus = Object.freeze({ status: "unsupported", reason: capability.skills.note, files: 0 });
  } else if (skillsSource === null) {
    skillsStatus = Object.freeze({ status: "skipped", reason: "no skills source was provided", files: 0 });
  } else {
    const source = skillsSource;
    let unchanged = 0;
    for (const file of source) {
      const destination = join(paths.skillsDir, file.skill, ...file.relative.split("/"));
      assertSafeTarget(destination, anchors);
      const before = readHostFileOrNull(destination);
      if (before !== null && before.text === file.text) {
        unchanged += 1;
        continue;
      }
      if (before !== null) {
        collisions.push(
          Object.freeze({
            path: toPosixPath(destination),
            kind: "skill-entry",
            detail: "the skill file already exists with different content",
            forceable: true,
          }),
        );
        if (!force) continue;
      }
      skillsWrites.push(
        Object.freeze({
          path: destination,
          role: "skill" as const,
          beforeText: before?.text ?? null,
          beforeMode: before?.mode ?? null,
          afterText: file.text,
          note: null,
        }),
      );
    }
    // An empty source installs nothing: never report it as "installed".
    skillsStatus =
      source.length === 0
        ? Object.freeze({
            status: "skipped" as const,
            reason: "the skills source contains no files",
            files: 0,
          })
        : Object.freeze({
            status: skillsWrites.length === 0 && unchanged === source.length ? "installed" : "planned",
            reason: null,
            files: source.length,
          });
  }

  if (instructionMerge.changed) {
    writes.push(
      Object.freeze({
        path: paths.instructionsFile,
        role: "instructions" as const,
        beforeText: instructionBefore?.text ?? null,
        beforeMode: instructionBefore?.mode ?? null,
        afterText: instructionMerge.text,
        note: null,
      }),
    );
  }
  if (mcpMerge.changed) {
    writes.push(
      Object.freeze({
        path: paths.mcpFile,
        role: "mcp" as const,
        beforeText: mcpBefore?.text ?? null,
        beforeMode: mcpBefore?.mode ?? null,
        afterText: mcpMerge.text,
        note: null,
      }),
    );
  }
  writes.push(...skillsWrites.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0)));

  // Existing manifest entries are only reusable while the files still match
  // what the manifest recorded; a drift needs an explicit force.
  const existing = new Map<string, ManifestFile>();
  if (manifestBefore !== null) {
    for (const file of manifestBefore.files) existing.set(file.path, file);
  }
  // Drift is checked for every recorded file, not only for files this run
  // rewrites: an edit outside the managed block leaves the merge unchanged
  // but still invalidates the recorded install hash.
  const refreshedBackups: { name: string; text: string }[] = [];
  for (const [path, file] of [...existing]) {
    const current = readHostFileOrNull(path);
    const currentSha = current === null ? null : sha256Hex(current.text);
    if (currentSha === file.installedSha256) continue;
    collisions.push(
      Object.freeze({
        path: toPosixPath(path),
        kind: "install-drift",
        detail: "the file changed since the last install",
        forceable: true,
      }),
    );
    if (force && current !== null) {
      // The recorded original is stale: the user edited the file after the
      // first install. Refresh it to the current bytes (and mode) so a later
      // uninstall restores the user's content instead of the pre-install one.
      const refreshedSha = sha256Hex(current.text);
      const backupName = `${ADAPTER_BACKUP_DIRECTORY}/${refreshedSha}.orig`;
      const backupPath = join(state.stateDirectory, backupName);
      if (!refreshedBackups.some((backup) => backup.name === backupName)) {
        if (pathKind(backupPath) === "missing") {
          refreshedBackups.push({ name: backupName, text: current.text });
        } else if (readStateText(backupPath) !== current.text) {
          throw new AdapterError("ADAPTER_STATE_INVALID", "an existing backup does not match its name", backupPath);
        }
      }
      existing.set(
        path,
        Object.freeze({
          ...file,
          // The user's bytes are the new original: uninstall restores them
          // instead of deleting a file the first install had created.
          created: false,
          originalSha256: refreshedSha,
          originalMode: current.mode,
          backup: backupName,
          installedSha256: refreshedSha,
        }),
      );
    }
  }
  const newDirectories = new Set<string>();
  for (const write of writes) {
    for (const directory of missingDirectories(dirname(write.path))) {
      // Only directories below a validated anchor are recorded: uninstall
      // removes them when empty, so it must never be able to name a parent of
      // an environment-selected root.
      if (anchors.some((anchor) => isWithin(anchor, directory))) newDirectories.add(directory);
    }
  }
  const manifestDirectories = [
    ...new Set([
      ...(manifestBefore?.directories ?? []),
      ...[...newDirectories].map((directory) => toPosixPath(directory)),
    ]),
  ].sort();
  const manifestFiles: ManifestFile[] = [];
  const newBackups: { name: string; text: string }[] = [...refreshedBackups];
  const written = new Set<string>();
  for (const write of writes) {
    const portablePath = toPosixPath(write.path);
    written.add(portablePath);
    const previous = existing.get(portablePath);
    if (previous !== undefined) {
      const current = readHostFileOrNull(write.path);
      const currentSha = current === null ? null : sha256Hex(current.text);
      if (currentSha !== previous.installedSha256 && !force) {
        // The collision was already reported by the drift pass; the manifest
        // keeps the previous record because install refuses to run.
        manifestFiles.push(previous);
        continue;
      }
      const next = Object.freeze({
        ...previous,
        installedSha256: sha256Hex(write.afterText),
      });
      manifestFiles.push(next);
      continue;
    }
    const backupName =
      write.beforeText === null ? null : `${ADAPTER_BACKUP_DIRECTORY}/${sha256Hex(write.beforeText)}.orig`;
    if (backupName !== null) {
      const backupPath = join(state.stateDirectory, backupName);
      const existingBackup = readStateText(backupPath);
      if (existingBackup === null) {
        if (!newBackups.some((backup) => backup.name === backupName)) {
          newBackups.push({ name: backupName, text: write.beforeText as string });
        }
      } else if (existingBackup !== write.beforeText) {
        throw new AdapterError("ADAPTER_STATE_INVALID", "an existing backup does not match its name", backupPath);
      }
    }
    manifestFiles.push(
      Object.freeze({
        path: portablePath,
        role: write.role,
        created: write.beforeText === null,
        originalSha256: write.beforeText === null ? null : sha256Hex(write.beforeText),
        originalMode: write.beforeMode,
        installedSha256: sha256Hex(write.afterText),
        backup: backupName,
      }),
    );
  }
  for (const [path, file] of existing) {
    if (written.has(path)) continue;
    manifestFiles.push(file);
  }
  manifestFiles.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const manifestAfter: AdapterManifest = Object.freeze({
    schemaVersion: ADAPTER_MANIFEST_VERSION,
    host: options.host,
    toolVersion: options.toolVersion,
    files: Object.freeze(manifestFiles),
    directories: Object.freeze(manifestDirectories),
  });
  const manifestAfterText = manifestText(manifestAfter);

  // Backups no longer referenced by the manifest are garbage after a
  // successful operation (an interrupted run can leave them behind).
  const referenced = new Set(manifestFiles.map((file) => file.backup).filter((name): name is string => name !== null));
  const backupsToDelete: string[] = [];
  if (pathKind(state.backupDirectory) === "directory") {
    for (const name of readdirSync(state.backupDirectory).sort()) {
      const relative = `${ADAPTER_BACKUP_DIRECTORY}/${name}`;
      if (!referenced.has(relative) && !newBackups.some((backup) => backup.name === relative)) {
        backupsToDelete.push(relative);
      }
    }
  }

  const files: AdapterFilePlan[] = [];
  const orderedWrites = [
    ...writes.filter((write) => write.role !== "skill"),
    ...writes.filter((write) => write.role === "skill"),
  ];
  for (const write of orderedWrites) {
    files.push(filePlan(write.path, write.role, write.beforeText, write.afterText, write.note));
  }
  for (const file of manifestFiles) {
    if (written.has(file.path)) continue;
    files.push(
      filePlan(
        file.path,
        file.role,
        null,
        null,
        "kept from the previous install; not part of this run",
      ),
    );
  }
  for (const directory of [...newDirectories].sort()) {
    files.push(
      Object.freeze({
        path: toPosixPath(directory),
        role: "directory" as const,
        action: "create" as const,
        beforeSha256: null,
        afterSha256: null,
        diff: "",
        note: "created by install; removed by uninstall when empty",
      }),
    );
  }
  files.push(
    filePlan(
      state.manifestFile,
      "state",
      manifestBeforeText,
      manifestAfterText,
      "install manifest used by uninstall",
    ),
  );
  for (const backup of newBackups) {
    const backupPath = join(state.stateDirectory, backup.name);
    files.push({
      path: toPosixPath(backupPath),
      role: "backup",
      action: "create",
      beforeSha256: null,
      afterSha256: sha256Hex(backup.text),
      diff: "",
      note: "backup of the original bytes",
    });
  }
  for (const name of backupsToDelete) {
    files.push({
      path: toPosixPath(join(state.stateDirectory, name)),
      role: "backup",
      action: "delete",
      beforeSha256: null,
      afterSha256: null,
      diff: "",
      note: "unreferenced backup",
    });
  }

  const changed =
    orderedWrites.length > 0 ||
    newDirectories.size > 0 ||
    manifestBeforeText !== manifestAfterText ||
    newBackups.length > 0 ||
    backupsToDelete.length > 0;
  const upToDate = !changed;
  const requiresForce = collisions.some((collision) => collision.forceable);
  const blocking = collisions.some((collision) => !collision.forceable);
  const plan: AdapterPlan = Object.freeze({
    host: options.host,
    operation: "install" as const,
    dryRun: false,
    force,
    stateDirectory: toPosixPath(state.stateDirectory),
    files: Object.freeze(files),
    collisions: Object.freeze(collisions),
    requiresForce,
    blocked: blocking,
    upToDate,
    skills: skillsStatus,
  });
  return {
    plan,
    host: options.host,
    location: options.location,
    anchors,
    writes: Object.freeze(orderedWrites),
    manifestFile: state.manifestFile,
    manifestBeforeText,
    manifestAfterText,
    manifestAfter,
    newBackups: Object.freeze(newBackups),
    backupsToDelete: Object.freeze(backupsToDelete),
    newDirectories: Object.freeze([...newDirectories].sort()),
    blocking,
  };
}

/* ------------------------------------------------------------------ */
/* Install                                                             */
/* ------------------------------------------------------------------ */

function collisionError(path: string, detail: string): AdapterError {
  return new AdapterError("ADAPTER_UNMANAGED_COLLISION", detail, path);
}

function recoverPending(
  internals: {
    readonly manifestFile: string;
    readonly pendingFile: string;
  },
  host: AdapterHost,
  location: HostLocation,
): void {
  const pendingTextValue = readStateText(internals.pendingFile);
  if (pendingTextValue === null) return;
  const pending = parsePendingFile(internals.pendingFile, pendingTextValue);
  if (pending.host !== host) {
    throw new AdapterError("ADAPTER_STATE_INVALID", "pending journal belongs to another host", internals.pendingFile);
  }
  // A journal is as untrusted as the manifest: it may only name host paths.
  assertManifestPaths(pending, host, location);
  const manifestTextValue = readStateText(internals.manifestFile);
  if (manifestTextValue !== null) {
    const manifest = parseManifestFile(internals.manifestFile, manifestTextValue);
    assertManifestPaths(manifest, host, location);
    const completed = pending.files.every((file) =>
      manifest.files.some(
        (entry) => entry.path === file.path && entry.installedSha256 === file.installedSha256,
      ),
    );
    if (completed) {
      unlinkSync(internals.pendingFile);
      return;
    }
  }
  for (const file of pending.files) {
    const current = readHostFileOrNull(file.path);
    const currentSha = current === null ? null : sha256Hex(current.text);
    if (currentSha === file.installedSha256) {
      if (file.created) {
        unlinkSync(file.path);
      } else {
        const backupPath = join(dirname(internals.pendingFile), file.backup as string);
        const backup = readStateText(backupPath);
        if (backup === null || sha256Hex(backup) !== file.originalSha256) {
          throw new AdapterError("ADAPTER_STATE_INVALID", "pending backup is missing or altered", backupPath);
        }
        writeAtomic(file.path, backup, file.originalMode ?? 0o644, file.installedSha256);
      }
    } else if (currentSha !== file.originalSha256) {
      throw new AdapterError(
        "ADAPTER_STATE_INVALID",
        "an interrupted install cannot be recovered automatically",
        file.path,
      );
    }
  }
  for (const directory of [...pending.directories].sort((left, right) => right.length - left.length)) {
    try {
      rmdirSync(directory);
    } catch {
      // Not empty or already gone: keep it.
    }
  }
  unlinkSync(internals.pendingFile);
}

/** Install (or plan) the managed surfaces of one host. */
export function installAdapter(options: AdapterInstallOptions): AdapterInstallResult {
  const state = statePathsFor(options.nuxtHome, options.host);
  if (options.dryRun !== true) {
    recoverPending({ manifestFile: state.manifestFile, pendingFile: state.pendingFile }, options.host, options.location);
  }
  const internals = planInstall(options);
  const dryRun = options.dryRun === true;
  const plan: AdapterPlan = dryRun
    ? Object.freeze({ ...internals.plan, dryRun: true })
    : internals.plan;
  if (dryRun) {
    return Object.freeze({ plan, installed: false, alreadyInstalled: internals.plan.upToDate });
  }
  if (internals.blocking) {
    const first = internals.plan.collisions[0];
    throw collisionError(first?.path ?? "", first?.detail ?? "unmanaged collision");
  }
  if (internals.plan.requiresForce && options.force !== true) {
    const drift = internals.plan.collisions.find((collision) => collision.kind === "install-drift");
    if (drift !== undefined) {
      throw new AdapterError("ADAPTER_INSTALL_DRIFTED", drift.detail, drift.path);
    }
    const first = internals.plan.collisions[0];
    throw collisionError(first?.path ?? "", first?.detail ?? "unmanaged collision");
  }
  if (internals.plan.upToDate) {
    return Object.freeze({ plan, installed: false, alreadyInstalled: true });
  }

  const anchors = [...internals.anchors, options.nuxtHome];
  ensureDirectory(state.stateDirectory, anchors, 0o700);
  ensureDirectory(state.backupDirectory, anchors, 0o700);
  const createdBackups: string[] = [];
  for (const backup of internals.newBackups) {
    const backupPath = join(state.stateDirectory, backup.name);
    if (pathKind(backupPath) === "missing") {
      createdBackups.push(backup.name);
      writeAtomic(backupPath, backup.text, 0o600, null);
    } else if (readStateText(backupPath) !== backup.text) {
      // A refreshed backup reuses the content-addressed name: the bytes on
      // disk must be the ones the manifest will record.
      throw new AdapterError("ADAPTER_STATE_INVALID", "an existing backup does not match its name", backupPath);
    }
  }
  const pendingFiles = internals.writes.map((write) => {
    const manifest = internals.manifestAfter.files.find((file) => file.path === toPosixPath(write.path));
    if (manifest === undefined) {
      throw new AdapterError("ADAPTER_STATE_INVALID", "a planned write has no manifest entry", write.path);
    }
    return manifest;
  });
  const pending: AdapterPending = Object.freeze({
    schemaVersion: ADAPTER_MANIFEST_VERSION,
    host: options.host,
    toolVersion: options.toolVersion,
    files: Object.freeze(pendingFiles),
    directories: internals.manifestAfter.directories,
  });
  writeAtomic(state.pendingFile, pendingText(pending), 0o600, null);

  const applied: PlannedWrite[] = [];
  try {
    for (const write of internals.writes) {
      ensureDirectory(dirname(write.path), internals.anchors, 0o755);
      writeAtomic(
        write.path,
        write.afterText,
        write.beforeMode ?? 0o644,
        write.beforeText === null ? null : sha256Hex(write.beforeText),
      );
      applied.push(write);
    }
    writeAtomic(
      state.manifestFile,
      internals.manifestAfterText,
      0o600,
      internals.manifestBeforeText === null ? null : sha256Hex(internals.manifestBeforeText),
    );
  } catch (error) {
    const rollbackFailures: string[] = [];
    for (const write of [...applied].reverse()) {
      try {
        if (write.beforeText === null) {
          removeFileExclusive(write.path, sha256Hex(write.afterText));
        } else {
          writeAtomic(write.path, write.beforeText, write.beforeMode ?? 0o644, sha256Hex(write.afterText));
        }
      } catch {
        rollbackFailures.push(toPosixPath(write.path));
      }
    }
    // The manifest rename may have completed before its directory fsync
    // failed: put the previous manifest back so state and files agree.
    try {
      if (readStateText(state.manifestFile) === internals.manifestAfterText) {
        if (internals.manifestBeforeText === null) {
          unlinkSync(state.manifestFile);
        } else {
          writeAtomic(state.manifestFile, internals.manifestBeforeText, 0o600, sha256Hex(internals.manifestAfterText));
        }
      }
    } catch {
      rollbackFailures.push(toPosixPath(state.manifestFile));
    }
    // Only backups this run created: a pre-existing content-addressed backup
    // may be shared with a manifest entry that the rollback just restored.
    for (const name of createdBackups) {
      try {
        unlinkSync(join(state.stateDirectory, name));
      } catch {
        // Already gone.
      }
    }
    try {
      rmdirSync(state.backupDirectory);
    } catch {
      // Not empty (an older manifest still owns a backup) or already gone.
    }
    for (const directory of [...internals.newDirectories].sort((left, right) => right.length - left.length)) {
      try {
        rmdirSync(directory);
      } catch {
        // Not empty or already gone: keep it.
      }
    }
    try {
      unlinkSync(state.pendingFile);
    } catch {
      // Already gone or never written.
    }
    if (rollbackFailures.length > 0) {
      throw new AdapterError("ADAPTER_ROLLBACK_FAILED", "rollback could not restore every file", null, {
        files: rollbackFailures.join(","),
      });
    }
    throw new AdapterError(
      "ADAPTER_WRITE_FAILED",
      "install failed and every written file was rolled back",
      null,
      { cause: error instanceof AdapterError ? error.code : "IO_ERROR" },
    );
  }
  try {
    unlinkSync(state.pendingFile);
  } catch {
    // The install is complete either way; a leftover journal is recovered.
  }
  for (const name of internals.backupsToDelete) {
    try {
      unlinkSync(join(state.stateDirectory, name));
    } catch {
      // Best effort cleanup of unreferenced backups.
    }
  }
  return Object.freeze({ plan, installed: true, alreadyInstalled: false });
}

/** Plan an install without writing anything. */
export function planAdapterInstall(options: AdapterInstallOptions): AdapterPlan {
  const plan = planInstall(options).plan;
  return Object.freeze({ ...plan, dryRun: true });
}

/* ------------------------------------------------------------------ */
/* Uninstall                                                           */
/* ------------------------------------------------------------------ */

interface UninstallInternals {
  readonly plan: AdapterPlan;
  readonly state: StatePaths;
  readonly restores: readonly {
    readonly file: ManifestFile;
    readonly currentText: string;
    readonly currentMode: number;
    readonly afterText: string | null;
  }[];
  readonly blocked: boolean;
  readonly directoriesToRemove: readonly string[];
}

/** True when every entry below `directory` belongs to the install manifest. */
function willBeEmpty(directory: string, manifest: AdapterManifest): boolean {
  const knownFiles = new Set(manifest.files.map((file) => file.path));
  const knownDirectories = new Set(manifest.directories);
  const stack = [directory];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      const portable = toPosixPath(full);
      if (entry.isDirectory()) {
        if (!knownDirectories.has(portable)) return false;
        stack.push(full);
      } else if (!entry.isFile() || !knownFiles.has(portable)) {
        return false;
      }
    }
  }
  return true;
}

function planUninstall(options: AdapterOptions): UninstallInternals {
  const paths = hostAdapterFor(options.host).resolvePaths(options.location);
  for (const entry of paths.environment.ignored) {
    if (entry.reason.startsWith(HOST_ENV_SUPERSEDED)) continue;
    throw new AdapterError(
      "ADAPTER_UNSAFE_PATH",
      `host environment variable ${entry.variable} ${entry.reason}`,
      entry.value,
    );
  }
  const anchors = anchorsFor(options.location, paths);
  const state = statePathsFor(options.nuxtHome, options.host);
  assertStateSafe(state, options.nuxtHome);
  const pending = readStateText(state.pendingFile);
  if (pending !== null) {
    throw new AdapterError("ADAPTER_STATE_INVALID", "an interrupted install is pending; run install to recover it", state.pendingFile);
  }
  const manifestText = readStateText(state.manifestFile);
  if (manifestText === null) {
    throw new AdapterError("ADAPTER_NOT_INSTALLED", "no install manifest exists for this host", state.manifestFile);
  }
  const manifest = parseManifestFile(state.manifestFile, manifestText);
  if (manifest.host !== options.host) {
    throw new AdapterError("ADAPTER_STATE_INVALID", "manifest belongs to another host", state.manifestFile);
  }
  assertManifestPaths(manifest, options.host, options.location);

  const collisions: AdapterCollision[] = [];
  const restores: {
    file: ManifestFile;
    currentText: string;
    currentMode: number;
    afterText: string | null;
  }[] = [];
  for (const file of manifest.files) {
    assertSafeTarget(file.path, anchors);
    const current = readHostFileOrNull(file.path);
    if (current === null) {
      if (file.created) continue;
      collisions.push(
        Object.freeze({
          path: toPosixPath(file.path),
          kind: "uninstall-drift",
          detail: "the installed file is missing",
          forceable: false,
        }),
      );
      continue;
    }
    if (sha256Hex(current.text) !== file.installedSha256) {
      collisions.push(
        Object.freeze({
          path: toPosixPath(file.path),
          kind: "uninstall-drift",
          detail: "the file changed since it was installed",
          forceable: false,
        }),
      );
      continue;
    }
    if (file.created) {
      restores.push({ file, currentText: current.text, currentMode: current.mode, afterText: null });
      continue;
    }
    const backupPath = join(state.stateDirectory, file.backup as string);
    const backup = readStateText(backupPath);
    if (backup === null || sha256Hex(backup) !== file.originalSha256) {
      throw new AdapterError("ADAPTER_STATE_INVALID", "the original backup is missing or altered", backupPath);
    }
    restores.push({ file, currentText: current.text, currentMode: current.mode, afterText: backup });
  }

  const files: AdapterFilePlan[] = restores.map((restore) =>
    filePlan(restore.file.path, restore.file.role, restore.currentText, restore.afterText),
  );
  const directoriesToRemove: string[] = [];
  const directories = [...manifest.directories].sort((left, right) => {
    const depth = left.split("/").length - right.split("/").length;
    if (depth !== 0) return -depth;
    return left < right ? -1 : left > right ? 1 : 0;
  });
  for (const directory of directories) {
    const kind = pathKind(directory);
    if (kind === "missing") continue;
    const empty = kind === "directory" && willBeEmpty(directory, manifest);
    if (empty) directoriesToRemove.push(directory);
    files.push(
      Object.freeze({
        path: toPosixPath(directory),
        role: "directory" as const,
        action: empty ? ("delete" as const) : ("unchanged" as const),
        beforeSha256: null,
        afterSha256: null,
        diff: "",
        note: empty ? "directory created by install; empty after uninstall" : "contains unmanaged entries; kept",
      }),
    );
  }
  files.push(filePlan(state.manifestFile, "state", manifestText, null, "install manifest"));
  for (const file of manifest.files) {
    if (file.backup === null) continue;
    files.push({
      path: toPosixPath(join(state.stateDirectory, file.backup)),
      role: "backup",
      action: "delete",
      beforeSha256: file.originalSha256,
      afterSha256: null,
      diff: "",
      note: "original bytes, restored above",
    });
  }
  const blocked = collisions.some((collision) => !collision.forceable);
  const plan: AdapterPlan = Object.freeze({
    host: options.host,
    operation: "uninstall" as const,
    dryRun: false,
    // Uninstall never replaces drifted content: `force` is install-only.
    force: false,
    stateDirectory: toPosixPath(state.stateDirectory),
    files: Object.freeze(files),
    collisions: Object.freeze(collisions),
    requiresForce: false,
    blocked,
    upToDate: false,
    skills: Object.freeze({
      status: "removed" as const,
      reason: null,
      files: restores.filter((restore) => restore.file.role === "skill").length,
    }),
  });
  return {
    plan,
    state,
    restores: Object.freeze(restores),
    blocked,
    directoriesToRemove: Object.freeze(directoriesToRemove),
  };
}

/** Uninstall the managed surfaces of one host, restoring the original bytes. */
export function uninstallAdapter(options: AdapterOptions): AdapterUninstallResult {
  const state = statePathsFor(options.nuxtHome, options.host);
  recoverPending({ manifestFile: state.manifestFile, pendingFile: state.pendingFile }, options.host, options.location);
  const internals = planUninstall(options);
  if (internals.blocked) {
    const first = internals.plan.collisions[0];
    throw new AdapterError("ADAPTER_UNINSTALL_DRIFTED", first?.detail ?? "installed files changed", first?.path ?? null);
  }
  const applied: (typeof internals.restores)[number][] = [];
  let failing: (typeof internals.restores)[number] | null = null;
  try {
    for (const restore of internals.restores) {
      failing = restore;
      if (restore.afterText === null) {
        removeFileExclusive(restore.file.path, restore.file.installedSha256);
      } else {
        writeAtomic(
          restore.file.path,
          restore.afterText,
          restore.file.originalMode ?? 0o644,
          restore.file.installedSha256,
        );
      }
      applied.push(restore);
      failing = null;
    }
  } catch (error) {
    const rollbackFailures: string[] = [];
    const rollback = [...applied].reverse();
    if (failing !== null) {
      // The failing restore may have renamed before its directory fsync
      // failed: include it when the restored bytes are already published.
      try {
        const current = readHostFileOrNull(failing.file.path);
        const currentSha = current === null ? null : sha256Hex(current.text);
        const restoredSha = failing.afterText === null ? null : sha256Hex(failing.afterText);
        if (currentSha === restoredSha) rollback.unshift(failing);
      } catch {
        rollbackFailures.push(toPosixPath(failing.file.path));
      }
    }
    for (const restore of rollback) {
      try {
        writeAtomic(
          restore.file.path,
          restore.currentText,
          restore.currentMode,
          restore.afterText === null ? null : (restore.file.originalSha256 as string),
        );
      } catch {
        rollbackFailures.push(toPosixPath(restore.file.path));
      }
    }
    if (rollbackFailures.length > 0) {
      throw new AdapterError("ADAPTER_ROLLBACK_FAILED", "rollback could not restore every file", null, {
        files: rollbackFailures.join(","),
      });
    }
    throw new AdapterError("ADAPTER_WRITE_FAILED", "uninstall failed and was rolled back", null, {
      cause: error instanceof AdapterError ? error.code : "IO_ERROR",
    });
  }
  for (const directory of [...internals.directoriesToRemove].sort((left, right) => right.length - left.length)) {
    try {
      rmdirSync(directory);
    } catch {
      // Not empty any more: keep it.
    }
  }
  unlinkSync(internals.state.manifestFile);
  for (const restore of internals.restores) {
    if (restore.file.backup === null) continue;
    try {
      unlinkSync(join(internals.state.stateDirectory, restore.file.backup));
    } catch {
      // Best effort; the manifest that referenced it is gone.
    }
  }
  try {
    rmdirSync(internals.state.backupDirectory);
  } catch {
    // Not empty or already gone.
  }
  try {
    rmdirSync(internals.state.stateDirectory);
  } catch {
    // Not empty or already gone.
  }
  return Object.freeze({ plan: internals.plan, uninstalled: true });
}

/** Plan an uninstall without writing anything. */
export function planAdapterUninstall(options: AdapterOptions): AdapterPlan {
  return planUninstall(options).plan;
}
