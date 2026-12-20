/**
 * `doctor`: read-only diagnosis of the Nuxt Skills environment.
 *
 * Contract (docs/public/API.md §4.9):
 *
 * - it reports the Node version, every resolved configuration path, the
 *   snapshot store, the session pin, the pinned snapshot's state, whether the
 *   in-memory index can be derived, the docs submodules and the permissions of
 *   the configuration file, session file, snapshot store and session
 *   directory;
 * - it never writes, repairs or mutates anything: every probe is a stat,
 *   access check or bounded read, and the tests compare a full tree (bytes,
 *   modes and nanosecond mtimes) before and after;
 * - every problem carries the exact remediation command to run by hand, and
 *   doctor never runs it;
 * - the report is deterministic: fixed probe order, fixed field order, no
 *   timestamp, hostname, platform, user or process data. Resolved paths and
 *   modes are inputs of the environment, like `init --json` paths;
 * - a missing or unusable snapshot environment is a clean report with exit 5,
 *   never a stack trace; an integrity inconsistency (stale pin, corrupt
 *   session, altered snapshot, invalid store entry) is exit 4; only warnings
 *   (absent docs submodule, read-only future-write paths) keep exit 0.
 *
 * The report is the product, so doctor renders a success envelope even when
 * it exits 4 or 5: the envelope says the report was produced, the exit code
 * carries the diagnosis.
 */
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { TextDecoder } from "node:util";
import {
  PROJECT_CONFIG_FILE,
  SESSION_LIMITS,
  SNAPSHOT_ID_PATTERN,
  isConfigError,
  isSessionError,
  isSnapshotError,
  listSnapshots,
  loadSession,
  parseJsonStrict,
  readFileNoFollow,
  resolveConfig,
  resolveSnapshotDirectory,
  toPosixPath,
  verifySnapshot,
  type ResolvedConfig,
  type Session,
  type StoredSnapshot,
} from "@nuxt-skills/core";
import type { ParsedArgs } from "../args.js";
import { EXIT_CODES, InternalError, UsageError, type ExitCode } from "../exit-codes.js";
import { configOverridesFor } from "./snapshot-context.js";

/** Node major version required by the workspace `engines` field. */
export const DOCTOR_REQUIRED_NODE = ">=22";

/** The four filesystem entries whose permissions are reported, in order. */
export const DOCTOR_PATH_ROLES = Object.freeze([
  "config",
  "session",
  "store",
  "sessionDirectory",
] as const);
export type DoctorPathRole = (typeof DOCTOR_PATH_ROLES)[number];

/** Docs submodules checked for presence, in order. */
export const DOCTOR_DOCS_PATHS = Object.freeze([
  { name: "public", path: "docs/public" },
  { name: "internal", path: "docs/internal" },
] as const);

/** Package name of the product checkout that owns the docs submodules. */
export const PRODUCT_PACKAGE_NAME = "nuxt-super-skills" as const;

/**
 * True when `root` is the Nuxt Super Skills checkout itself: its
 * `package.json` names the product and `.gitmodules` declares at least one
 * docs submodule. Any other project (an end user's application) has no docs
 * submodules to check, so doctor stays silent about them there.
 */
export function isProductCheckout(root: string): boolean {
  try {
    const manifest: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    if (typeof manifest !== "object" || manifest === null) return false;
    if ((manifest as Record<string, unknown>)["name"] !== PRODUCT_PACKAGE_NAME) return false;
  } catch {
    return false;
  }
  try {
    const modules = readFileSync(join(root, ".gitmodules"), "utf8");
    return DOCTOR_DOCS_PATHS.some((entry) => modules.includes(`path = ${entry.path}`));
  } catch {
    return false;
  }
}

export interface DoctorNodeData {
  /** `process.version`, for example `v22.15.0`. */
  readonly version: string;
  readonly major: number;
  readonly supported: boolean;
  readonly required: string;
}

export interface DoctorOriginsData {
  readonly home: string;
  readonly config: string;
  readonly snapshot: string;
  readonly store: string;
}

export interface DoctorConfigData {
  readonly resolved: boolean;
  readonly home: string | null;
  readonly projectRoot: string;
  readonly userConfigFile: string | null;
  readonly projectConfigFile: string | null;
  /** Configuration file actually read, or null when none exists. */
  readonly configFile: string | null;
  readonly sessionFile: string | null;
  readonly snapshotStore: string | null;
  /** Snapshot pinned by the configuration layers (not the session). */
  readonly configuredSnapshot: string | null;
  readonly origins: DoctorOriginsData | null;
  readonly errorCode: string | null;
}

export interface DoctorStoreData {
  readonly path: string | null;
  readonly exists: boolean;
  readonly readable: boolean;
  readonly valid: boolean;
  readonly snapshotCount: number | null;
  readonly errorCode: string | null;
}

export interface DoctorSessionData {
  readonly path: string | null;
  readonly exists: boolean;
  readonly valid: boolean;
  /** Pin in the session document, even when the document is otherwise invalid. */
  readonly snapshotId: string | null;
  readonly errorCode: string | null;
}

export interface DoctorSnapshotData {
  readonly pinned: string | null;
  readonly source: "session" | "config" | "none";
  readonly installed: boolean;
  readonly verified: boolean;
  readonly errorCode: string | null;
  /** Offending unit path when verification failed on one. */
  readonly unitPath: string | null;
}

export interface DoctorIndexData {
  /** This build derives the index in memory; nothing is persisted. */
  readonly persisted: false;
  readonly available: boolean;
  readonly state: "ready" | "invalid" | "unavailable";
  readonly reason: string | null;
}

export interface DoctorDocsData {
  readonly name: "public" | "internal";
  readonly path: string;
  /** "not-applicable" outside the product checkout: the paths are not checked. */
  readonly state: "present" | "absent" | "invalid" | "not-applicable";
}

export type DoctorPathKind = "file" | "directory" | "absent" | "other";

export interface DoctorPathData {
  readonly role: DoctorPathRole;
  readonly path: string | null;
  readonly kind: DoctorPathKind;
  /** Permission bits as four octal digits, for example `0644`. */
  readonly mode: string | null;
  readonly readable: boolean | null;
  readonly writable: boolean | null;
  readonly executable: boolean | null;
}

export interface DoctorProblem {
  readonly id: string;
  readonly severity: "error" | "warning";
  readonly message: string;
  /** Exact command or action to run by hand; doctor never runs it. */
  readonly remediation: string;
  /**
   * True when `remediation` is a complete shell command that heals the
   * reported state without unknown inputs. False only when the command needs
   * a path doctor cannot know (a bundle) or is an action, not a command.
   */
  readonly remediationExecutable: boolean;
}

/**
 * Every problem ID `doctor` can emit, in probe order. The table-driven test
 * constructs each environment and executes its remediation, so a new ID
 * without a case fails the suite.
 */
export const DOCTOR_PROBLEM_IDS = Object.freeze([
  "NODE_UNSUPPORTED",
  "CONFIG_UNREADABLE",
  "CONFIG_SYMLINK",
  "CONFIG_NOT_REGULAR",
  "CONFIG_NOT_FOUND",
  "CONFIG_INVALID",
  "CONFIG_MISSING",
  "CONFIG_FILE_ABSENT",
  "CONFIG_READ_ONLY",
  "STORE_MISSING",
  "STORE_INVALID",
  "STORE_UNREADABLE",
  "STORE_READ_ONLY",
  "SESSION_MISSING",
  "SESSION_UNREADABLE",
  "SESSION_SYMLINK",
  "SESSION_STALE_PIN",
  "SESSION_INVALID",
  "SESSION_DIR_READ_ONLY",
  "SNAPSHOT_UNPINNED",
  "SNAPSHOT_MISSING",
  "SNAPSHOT_INVALID",
  "DOCS_PUBLIC_ABSENT",
  "DOCS_PUBLIC_INVALID",
  "DOCS_INTERNAL_ABSENT",
  "DOCS_INTERNAL_INVALID",
] as const);
export type DoctorProblemId = (typeof DOCTOR_PROBLEM_IDS)[number];

/** Deterministic doctor report. */
export interface DoctorData {
  readonly action: "doctor";
  readonly healthy: boolean;
  readonly node: DoctorNodeData;
  readonly config: DoctorConfigData;
  readonly store: DoctorStoreData;
  readonly session: DoctorSessionData;
  readonly snapshot: DoctorSnapshotData;
  readonly index: DoctorIndexData;
  readonly docs: readonly DoctorDocsData[];
  readonly paths: readonly DoctorPathData[];
  readonly problems: readonly DoctorProblem[];
}

/** Rendered outcome of `doctor`: a report plus the exit code of the diagnosis. */
export interface DoctorOutcome {
  readonly data: DoctorData;
  readonly exitCode: ExitCode;
  readonly human: string;
}

interface ClassifiedProblem {
  readonly problem: DoctorProblem;
  readonly exit: ExitCode;
}

/** Memoized result of verifying one snapshot. */
interface SnapshotProbe {
  readonly ok: boolean;
  readonly code: string | null;
  readonly path: string | null;
}

function errorCodeOf(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) return null;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

/** Core errors carry safe messages; anything else is summarized. */
function safeMessage(error: unknown, fallback: string): string {
  if (isConfigError(error) || isSessionError(error) || isSnapshotError(error)) {
    return error.message;
  }
  return fallback;
}

/** Quote a path for a copy-pasteable POSIX shell command. */
export function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function formatMode(mode: number): string {
  return (mode & 0o7777).toString(8).padStart(4, "0");
}

function canAccess(path: string, mode: number): boolean {
  try {
    accessSync(path, mode);
    return true;
  } catch {
    return false;
  }
}

/** True when the path exists and is a symbolic link (never followed). */
function isSymlink(path: string | null): boolean {
  if (path === null) return false;
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function probePath(path: string | null, role: DoctorPathRole): DoctorPathData {
  if (path === null) {
    return Object.freeze({
      role,
      path: null,
      kind: "absent",
      mode: null,
      readable: null,
      writable: null,
      executable: null,
    });
  }
  const display = toPosixPath(path);
  let stats;
  try {
    stats = lstatSync(path);
  } catch (error) {
    const code = errorCodeOf(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return Object.freeze({
        role,
        path: display,
        kind: "absent",
        mode: null,
        readable: null,
        writable: null,
        executable: null,
      });
    }
    return Object.freeze({
      role,
      path: display,
      kind: "other",
      mode: null,
      readable: canAccess(path, fsConstants.R_OK),
      writable: canAccess(path, fsConstants.W_OK),
      executable: canAccess(path, fsConstants.X_OK),
    });
  }
  const kind: DoctorPathKind = stats.isFile()
    ? "file"
    : stats.isDirectory()
      ? "directory"
      : "other";
  return Object.freeze({
    role,
    path: display,
    kind,
    mode: formatMode(stats.mode),
    readable: canAccess(path, fsConstants.R_OK),
    writable: canAccess(path, fsConstants.W_OK),
    executable: canAccess(path, fsConstants.X_OK),
  });
}

/** Best-effort session pin for the report, even when the document is invalid. */
function readRawSessionPin(path: string): string | null {
  try {
    const bytes = readFileNoFollow(path, SESSION_LIMITS.maxSessionBytes);
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (text.includes("\0")) return null;
    const parsed = parseJsonStrict(text, { maxBytes: SESSION_LIMITS.maxSessionBytes });
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const value = (parsed as Record<string, unknown>)["snapshotId"];
    return typeof value === "string" && SNAPSHOT_ID_PATTERN.test(value) ? value : null;
  } catch {
    return null;
  }
}

function docsState(root: string, relative: string): DoctorDocsData["state"] {
  try {
    const stats = lstatSync(join(root, relative));
    if (!stats.isDirectory()) return "invalid";
    try {
      return readdirSync(join(root, relative)).length > 0 ? "present" : "absent";
    } catch {
      return "invalid";
    }
  } catch {
    return "absent";
  }
}

/** Prefix that makes a project command resolve this project from any cwd. */
function cdPrefix(cwd: string): string {
  return `cd ${shellQuote(cwd)} && `;
}

/**
 * Command that makes `target` the effective pin. `snapshot activate` only
 * rewrites the session, so when a configuration pin exists the command must
 * rewrite both documents (`init --force`) or the next run fails with a
 * stale-pin mismatch; with no config pin the session alone is the pin.
 */
function pinRemediation(cwd: string, configPin: string | null, target: string): string {
  return configPin === null
    ? `${cdPrefix(cwd)}nuxt-skills snapshot activate ${target}`
    : initRemediation(cwd, target);
}

/** Initialize or realign the project pin; `--force` is a no-op when nothing exists. */
function initRemediation(cwd: string, target: string): string {
  return `${cdPrefix(cwd)}nuxt-skills init --force --snapshot ${target}`;
}

/** Init against an explicit configuration file, creating it first when it is gone. */
function initAtConfig(cwd: string, explicit: string | null, target: string): string {
  return explicit === null
    ? initRemediation(cwd, target)
    : `touch ${shellQuote(explicit)} && ${cdPrefix(cwd)}nuxt-skills init --config ${shellQuote(explicit)} --force --snapshot ${target}`;
}

/** Install a bundle and align the pin; `--activate` is enough without a config pin. */
function installRemediation(cwd: string, configPin: string | null, prefix = ""): string {
  const install = `${prefix}${cdPrefix(cwd)}nuxt-skills update --bundle <bundle-directory>`;
  return configPin === null
    ? `${install} --activate`
    : `${install} && ${initRemediation(cwd, "<snapshot-id>")}`;
}

/**
 * Store location derivable without reading a configuration document that may
 * be invalid: the resolved home plus the user config's `store` when present.
 */
function fallbackStorePath(parsed: ParsedArgs, cwd: string): string {
  const envHome = process.env["NUXT_SKILLS_HOME"];
  const home =
    parsed.options.home !== null
      ? resolve(cwd, parsed.options.home)
      : envHome !== undefined && envHome !== ""
        ? resolve(cwd, envHome)
        : join(homedir(), ".nuxt-skills");
  const userConfig = join(home, "config.toml");
  if (existsSync(userConfig)) {
    try {
      // Reading the user config alone bypasses the invalid project document.
      const resolved = resolveConfig({
        overrides: {
          ...(parsed.options.home === null ? {} : { home: parsed.options.home }),
          config: userConfig,
        },
        cwd,
        env: process.env,
      });
      return resolved.snapshotStore;
    } catch {
      // An invalid user config is not a better hint than the default.
    }
  }
  return join(home, "snapshots");
}

/** First snapshot in a store that fully verifies, or null; never throws. */
function firstVerifiedInStore(storeDir: string): string | null {
  try {
    for (const entry of listSnapshots(storeDir)) {
      try {
        verifySnapshot({ directory: entry.directory, expectedId: entry.id });
        return entry.id;
      } catch {
        // Keep looking for a verified alternative.
      }
    }
  } catch {
    // An unavailable store yields no hint.
  }
  return null;
}

function permissionLetters(entry: DoctorPathData): string {
  if (entry.kind === "absent" || entry.readable === null) return "---";
  return `${entry.readable ? "r" : "-"}${entry.writable ? "w" : "-"}${entry.executable ? "x" : "-"}`;
}

function diagnose(parsed: ParsedArgs): DoctorOutcome {
  if (parsed.positionals.length > 1) {
    throw new UsageError("USAGE_UNEXPECTED_ARGUMENT", "doctor does not accept positional arguments");
  }
  const cwd = process.cwd();
  const problems: ClassifiedProblem[] = [];
  const push = (
    id: DoctorProblemId,
    severity: DoctorProblem["severity"],
    exit: ExitCode,
    message: string,
    remediation: string,
    executable = true,
  ): void => {
    problems.push({
      problem: Object.freeze({ id, severity, message, remediation, remediationExecutable: executable }),
      exit,
    });
  };

  // Node ---------------------------------------------------------------
  const major = Number.parseInt(process.version.replace(/^v/, ""), 10);
  const node: DoctorNodeData = Object.freeze({
    version: process.version,
    major: Number.isNaN(major) ? 0 : major,
    supported: !Number.isNaN(major) && major >= 22,
    required: DOCTOR_REQUIRED_NODE,
  });
  if (!node.supported) {
    push(
      "NODE_UNSUPPORTED",
      "error",
      EXIT_CODES.UNAVAILABLE,
      `Node ${node.version} does not satisfy ${node.required}`,
      "install Node.js 22 or newer from https://nodejs.org",
    );
  }

  // Configuration ------------------------------------------------------
  let config: ResolvedConfig | null = null;
  let configError: unknown = null;
  try {
    config = resolveConfig({ overrides: configOverridesFor(parsed), cwd });
  } catch (error) {
    configError = error;
  }
  const configHint =
    parsed.options.config !== null
      ? resolve(cwd, parsed.options.config)
      : join(cwd, PROJECT_CONFIG_FILE);
  const configProbe = probePath(config?.configPath ?? config?.projectConfigPath ?? configHint, "config");
  const configPin = config?.snapshotId ?? null;
  // Pushed after the store is known so the remediation can name a real snapshot.
  const configMissing =
    config !== null && configError === null && config.configPath === null && configPin === null;

  if (configError !== null) {
    const code = errorCodeOf(configError) ?? "INTERNAL_ERROR";
    const target = configProbe.path ?? configHint;
    const explicit = parsed.options.config === null ? null : resolve(cwd, parsed.options.config);
    const hint = firstVerifiedInStore(fallbackStorePath(parsed, cwd));
    const named = hint ?? "<snapshot-id>";
    if (code === "CONFIG_SYMLINK_NOT_ALLOWED") {
      push(
        "CONFIG_SYMLINK",
        "error",
        EXIT_CODES.UNAVAILABLE,
        safeMessage(configError, "the configuration is a symbolic link"),
        `rm ${shellQuote(target)} && ${initAtConfig(cwd, explicit, named)}`,
        hint !== null,
      );
    } else if (code === "CONFIG_NOT_REGULAR_FILE") {
      push(
        "CONFIG_NOT_REGULAR",
        "error",
        EXIT_CODES.UNAVAILABLE,
        safeMessage(configError, "the configuration is not a regular file"),
        `mv ${shellQuote(target)} ${shellQuote(`${target}.invalid`)} && ${initAtConfig(cwd, explicit, named)}`,
        hint !== null,
      );
    } else if (code === "CONFIG_NOT_FOUND") {
      push(
        "CONFIG_NOT_FOUND",
        "error",
        EXIT_CODES.UNAVAILABLE,
        safeMessage(configError, "the configuration file does not exist"),
        initAtConfig(cwd, explicit, named),
        hint !== null,
      );
    } else if (configProbe.kind !== "absent" && configProbe.readable === false && configProbe.path !== null) {
      push(
        "CONFIG_UNREADABLE",
        "error",
        EXIT_CODES.UNAVAILABLE,
        "the configuration file is not readable",
        `chmod 644 ${shellQuote(configProbe.path)}`,
      );
    } else {
      push(
        "CONFIG_INVALID",
        "error",
        EXIT_CODES.UNAVAILABLE,
        safeMessage(configError, "the configuration could not be resolved"),
        `mv ${shellQuote(target)} ${shellQuote(`${target}.invalid`)} && ${initAtConfig(cwd, explicit, named)}`,
        hint !== null,
      );
    }
  } else if (config !== null && config.configPath === null && configPin !== null) {
    push(
      "CONFIG_FILE_ABSENT",
      "warning",
      EXIT_CODES.OK,
      "no project configuration file exists; the pin was supplied by an environment variable or an argument",
      initRemediation(cwd, configPin),
    );
  }
  if (config !== null && configProbe.kind === "file" && configProbe.readable === true && configProbe.writable === false && configProbe.path !== null) {
    push(
      "CONFIG_READ_ONLY",
      "warning",
      EXIT_CODES.OK,
      "the configuration file is read-only; init --force cannot rewrite it",
      `chmod u+w ${shellQuote(configProbe.path)}`,
    );
  }

  // Store --------------------------------------------------------------
  const storePath = config?.snapshotStore ?? null;
  const storeProbe = probePath(storePath, "store");
  let stored: readonly StoredSnapshot[] = [];
  let storeError: unknown = null;
  if (config !== null) {
    try {
      stored = listSnapshots(config.snapshotStore);
    } catch (error) {
      storeError = error;
    }
  }
  const storeAccessible =
    storeProbe.kind === "directory" && storeProbe.readable === true && storeProbe.executable === true;
  const storeListable = storeError === null && storeProbe.kind !== "absent";
  const store: DoctorStoreData = Object.freeze({
    path: storePath === null ? null : toPosixPath(storePath),
    exists: storeProbe.kind !== "absent",
    readable: storeListable,
    valid: storeError === null,
    snapshotCount: storeError === null ? stored.length : null,
    errorCode: storeError === null ? null : errorCodeOf(storeError),
  });

  if (config !== null) {
    if (storeProbe.kind === "absent") {
      push(
        "STORE_MISSING",
        "error",
        EXIT_CODES.UNAVAILABLE,
        "the snapshot store does not exist",
        installRemediation(cwd, configPin),
        false,
      );
    } else if (storeError !== null && storeProbe.kind !== "directory" && storeProbe.path !== null) {
      push(
        "STORE_INVALID",
        "error",
        EXIT_CODES.UNAVAILABLE,
        "the snapshot store path is not a directory",
        `mv ${shellQuote(storeProbe.path)} ${shellQuote(`${storeProbe.path}.invalid`)} && ${installRemediation(cwd, configPin)}`,
        false,
      );
    } else if (storeError !== null && !storeAccessible && storeProbe.path !== null) {
      push(
        "STORE_UNREADABLE",
        "error",
        EXIT_CODES.UNAVAILABLE,
        "the snapshot store is not readable",
        `chmod 755 ${shellQuote(storeProbe.path)}`,
      );
    } else if (storeError !== null && storeProbe.path !== null) {
      const code = errorCodeOf(storeError);
      const integrity = code !== "SNAPSHOT_STORE_INVALID";
      push(
        "STORE_INVALID",
        "error",
        integrity ? EXIT_CODES.INTEGRITY : EXIT_CODES.UNAVAILABLE,
        safeMessage(storeError, "the snapshot store is invalid"),
        `mv ${shellQuote(storeProbe.path)} ${shellQuote(`${storeProbe.path}.invalid`)} && ${installRemediation(cwd, configPin)}`,
        false,
      );
    } else if (storeProbe.kind === "directory" && storeProbe.writable === false && storeProbe.path !== null) {
      push(
        "STORE_READ_ONLY",
        "warning",
        EXIT_CODES.OK,
        "the snapshot store is read-only; update cannot install snapshots",
        `chmod u+w ${shellQuote(storeProbe.path)}`,
      );
    }
  }

  // Session ------------------------------------------------------------
  const sessionPath = config?.sessionFile ?? null;
  const sessionDir = sessionPath === null ? null : dirname(sessionPath);
  const sessionProbe = probePath(sessionPath, "session");
  const sessionDirProbe = probePath(sessionDir, "sessionDirectory");
  let session: Session | null = null;
  let sessionError: unknown = null;
  if (config !== null) {
    try {
      session = loadSession(config);
    } catch (error) {
      sessionError = error;
    }
  }
  const rawSessionPin = sessionPath === null ? null : readRawSessionPin(sessionPath);
  const sessionPin = session?.snapshotId ?? rawSessionPin;
  const sessionData: DoctorSessionData = Object.freeze({
    path: sessionPath === null ? null : toPosixPath(sessionPath),
    exists: sessionProbe.kind === "file",
    valid: session !== null,
    snapshotId: sessionPin,
    errorCode: sessionError === null ? null : errorCodeOf(sessionError),
  });
  // Memoized probes shared by the hint below and the snapshot section, so a
  // candidate is verified at most once and its exact error is preserved.
  const probes = new Map<string, SnapshotProbe>();
  const probeSnapshot = (id: string, directory: string): SnapshotProbe => {
    const cached = probes.get(id);
    if (cached !== undefined) return cached;
    let probe: SnapshotProbe;
    try {
      verifySnapshot({ directory, expectedId: id });
      probe = { ok: true, code: null, path: null };
    } catch (error) {
      probe = isSnapshotError(error)
        ? { ok: false, code: error.code, path: error.path }
        : { ok: false, code: errorCodeOf(error) ?? "INTERNAL_ERROR", path: null };
    }
    probes.set(id, probe);
    return probe;
  };
  /** First installed snapshot that verifies: session pin, config pin, then store order. */
  const verifiedHint = (): string | null => {
    for (const candidate of [sessionPin, configPin, ...stored.map((entry) => entry.id)]) {
      if (candidate === null) continue;
      const entry = stored.find((item) => item.id === candidate);
      if (entry !== undefined && probeSnapshot(candidate, entry.directory).ok) return candidate;
    }
    return null;
  };

  // Symlinks are classified by lstat before readability: a dangling link is
  // an integrity problem (4), exactly as verify reports it, not "unreadable".
  const sessionLink = isSymlink(sessionPath);
  const directoryLink = isSymlink(sessionDir);
  const sessionUnreadable =
    !sessionLink &&
    !directoryLink &&
    ((sessionProbe.kind !== "absent" && sessionProbe.readable === false) ||
      (sessionDirProbe.kind !== "absent" &&
        (sessionDirProbe.readable === false || sessionDirProbe.executable === false)));

  if (config !== null) {
    if (sessionLink || directoryLink) {
      const target = sessionLink ? (sessionPath as string) : (sessionDir as string);
      const noun = sessionLink ? "file" : "directory";
      const hint = verifiedHint();
      push(
        "SESSION_SYMLINK",
        "error",
        EXIT_CODES.INTEGRITY,
        `the session ${noun} is a symbolic link`,
        `rm ${shellQuote(target)} && ${initRemediation(cwd, hint ?? "<snapshot-id>")}`,
        hint !== null,
      );
    } else if (sessionProbe.kind === "absent") {
      const hint = verifiedHint();
      const activate = configPin !== null && hint === configPin;
      push(
        "SESSION_MISSING",
        "error",
        EXIT_CODES.UNAVAILABLE,
        "no project session is pinned",
        hint === null
          ? initRemediation(cwd, "<snapshot-id>")
          : activate
            ? `${cdPrefix(cwd)}nuxt-skills snapshot activate ${configPin}`
            : initRemediation(cwd, hint),
        hint !== null,
      );
    } else if (sessionUnreadable) {
      const target = sessionDirProbe.path ?? sessionProbe.path ?? "<session-directory>";
      push(
        "SESSION_UNREADABLE",
        "error",
        EXIT_CODES.UNAVAILABLE,
        "the session file or its directory is not readable",
        sessionDirProbe.path === null || sessionDirProbe.readable !== false
          ? `chmod 600 ${shellQuote(sessionProbe.path ?? target)}`
          : `chmod 700 ${shellQuote(target)}`,
      );
    } else if (sessionError !== null) {
      const code = errorCodeOf(sessionError);
      if (code === "SESSION_SNAPSHOT_UNAVAILABLE") {
        // Reported by the snapshot section below.
      } else if (code === "SESSION_SYMLINK_NOT_ALLOWED") {
        // A symlink in a parent the two probes above did not classify. The
        // store is checked first: the session error always names the session
        // path, even when the store is the offending entry (API §11.8).
        const target = isSymlink(storePath)
          ? (storePath as string)
          : (sessionDirProbe.path ?? sessionPath ?? "<path>");
        const hint = verifiedHint();
        push(
          "SESSION_SYMLINK",
          "error",
          EXIT_CODES.INTEGRITY,
          safeMessage(sessionError, "a session path is a symbolic link"),
          `rm ${shellQuote(target)} && ${initRemediation(cwd, hint ?? "<snapshot-id>")}`,
          hint !== null,
        );
      } else if (code === "SESSION_SNAPSHOT_MISMATCH" || code === "SESSION_CONFIG_MISMATCH") {
        // Prefer a pin that is actually installed and verified (LOW-1).
        const hint = verifiedHint();
        push(
          "SESSION_STALE_PIN",
          "error",
          EXIT_CODES.INTEGRITY,
          safeMessage(sessionError, "the session pin is inconsistent"),
          initRemediation(cwd, hint ?? "<snapshot-id>"),
          hint !== null,
        );
      } else {
        const hint = verifiedHint();
        const activate = configPin !== null && hint === configPin;
        push(
          "SESSION_INVALID",
          "error",
          EXIT_CODES.INTEGRITY,
          safeMessage(sessionError, "the session is invalid"),
          hint === null
            ? initRemediation(cwd, "<snapshot-id>")
            : activate
              ? `${cdPrefix(cwd)}nuxt-skills snapshot activate ${configPin}`
              : initRemediation(cwd, hint),
          hint !== null,
        );
      }
    }
    if (
      sessionDirProbe.kind === "directory" &&
      sessionDirProbe.writable === false &&
      sessionDirProbe.path !== null
    ) {
      push(
        "SESSION_DIR_READ_ONLY",
        "warning",
        EXIT_CODES.OK,
        "the session directory is read-only; activation cannot write the pin",
        `chmod u+w ${shellQuote(sessionDirProbe.path)}`,
      );
    }
  }

  // Pinned snapshot ----------------------------------------------------
  const pinned = sessionPin ?? configPin;
  const source: DoctorSnapshotData["source"] =
    sessionPin !== null ? "session" : configPin !== null ? "config" : "none";
  let installed = false;
  let verified = false;
  let snapshotErrorCode: string | null = null;
  let unitPath: string | null = null;
  let snapshotDirectory: string | null = null;
  if (config !== null && pinned !== null) {
    snapshotDirectory = resolveSnapshotDirectory(config.snapshotStore, pinned);
    installed = stored.some((entry) => entry.id === pinned);
    if (storeError !== null) {
      snapshotErrorCode = errorCodeOf(storeError);
    } else if (installed) {
      const probe = probeSnapshot(pinned, snapshotDirectory);
      verified = probe.ok;
      snapshotErrorCode = probe.code;
      unitPath = probe.path;
    } else {
      snapshotErrorCode = "SNAPSHOT_NOT_FOUND";
    }
  }
  const snapshot: DoctorSnapshotData = Object.freeze({
    pinned,
    source,
    installed,
    verified,
    errorCode: snapshotErrorCode,
    unitPath,
  });

  // One verified alternative, reused by every remediation below.
  const hintId = verified ? pinned : verifiedHint();
  const other = verified ? null : hintId;
  if (configMissing) {
    push(
      "CONFIG_MISSING",
      "error",
      EXIT_CODES.UNAVAILABLE,
      "no configuration file pins a snapshot",
      initRemediation(cwd, hintId ?? "<snapshot-id>"),
      hintId !== null,
    );
  }
  if (config !== null && pinned === null) {
    push(
      "SNAPSHOT_UNPINNED",
      "error",
      EXIT_CODES.UNAVAILABLE,
      "no snapshot is pinned by the session or the configuration",
      initRemediation(cwd, hintId ?? "<snapshot-id>"),
      hintId !== null,
    );
  } else if (config !== null && pinned !== null && storeError === null && !installed) {
    push(
      "SNAPSHOT_MISSING",
      "error",
      EXIT_CODES.UNAVAILABLE,
      `the pinned snapshot is not installed: ${pinned}`,
      other === null ? installRemediation(cwd, configPin) : pinRemediation(cwd, configPin, other),
      other !== null,
    );
  } else if (config !== null && pinned !== null && storeError === null && !verified) {
    const code = snapshotErrorCode ?? "SNAPSHOT_INVALID";
    const where = unitPath === null ? "" : ` at ${unitPath}`;
    push(
      "SNAPSHOT_INVALID",
      "error",
      EXIT_CODES.INTEGRITY,
      `the pinned snapshot failed verification: ${code}${where}`,
      other !== null
        ? pinRemediation(cwd, configPin, other)
        : installRemediation(
            cwd,
            configPin,
            snapshotDirectory === null ? "" : `rm -rf ${shellQuote(snapshotDirectory)} && `,
          ),
      other !== null,
    );
  }

  // Index --------------------------------------------------------------
  const index: DoctorIndexData = Object.freeze({
    persisted: false,
    available: verified,
    state: verified ? "ready" : installed ? "invalid" : "unavailable",
    reason: verified ? null : snapshotErrorCode,
  });

  // Docs submodules ----------------------------------------------------
  // They belong to the product checkout, not to a user's project: checking
  // them anywhere else would warn about files the user never had.
  const projectRoot = config?.projectRoot ?? cwd;
  const productCheckout = isProductCheckout(projectRoot);
  const docs: DoctorDocsData[] = DOCTOR_DOCS_PATHS.map((entry) => {
    if (!productCheckout) {
      return Object.freeze({ name: entry.name, path: entry.path, state: "not-applicable" as const });
    }
    const state = docsState(projectRoot, entry.path);
    if (state !== "present") {
      const id: DoctorProblemId =
        entry.name === "public"
          ? state === "absent"
            ? "DOCS_PUBLIC_ABSENT"
            : "DOCS_PUBLIC_INVALID"
          : state === "absent"
            ? "DOCS_INTERNAL_ABSENT"
            : "DOCS_INTERNAL_INVALID";
      const target = join(projectRoot, entry.path);
      push(
        id,
        "warning",
        EXIT_CODES.OK,
        `${entry.path} is ${state === "absent" ? "not checked out" : "not a readable directory"}`,
        state === "absent"
          ? `${cdPrefix(cwd)}git submodule update --init ${entry.path}`
          : `mv ${shellQuote(target)} ${shellQuote(`${target}.invalid`)} && ${cdPrefix(cwd)}git submodule update --init ${entry.path}`,
      );
    }
    return Object.freeze({ name: entry.name, path: entry.path, state });
  });

  // Paths --------------------------------------------------------------
  const paths: readonly DoctorPathData[] = Object.freeze([
    configProbe,
    sessionProbe,
    storeProbe,
    sessionDirProbe,
  ]);

  const configData: DoctorConfigData = Object.freeze({
    resolved: config !== null,
    home: config === null ? null : toPosixPath(config.home),
    projectRoot: toPosixPath(projectRoot),
    userConfigFile: config === null ? null : toPosixPath(config.userConfigPath),
    projectConfigFile: config === null ? null : toPosixPath(config.projectConfigPath),
    configFile: config?.configPath === null || config?.configPath === undefined ? null : toPosixPath(config.configPath),
    sessionFile: config === null ? null : toPosixPath(config.sessionFile),
    snapshotStore: config === null ? null : toPosixPath(config.snapshotStore),
    configuredSnapshot: configPin,
    origins:
      config === null
        ? null
        : Object.freeze({
            home: config.origins.home,
            config: config.origins.config,
            snapshot: config.origins.snapshot,
            store: config.origins.store,
          }),
    errorCode: configError === null ? null : (errorCodeOf(configError) ?? "INTERNAL_ERROR"),
  });

  const problemList = Object.freeze(problems.map((entry) => entry.problem));
  const exitCode: ExitCode = problems.some((entry) => entry.exit === EXIT_CODES.INTEGRITY)
    ? EXIT_CODES.INTEGRITY
    : problems.some((entry) => entry.exit === EXIT_CODES.UNAVAILABLE)
      ? EXIT_CODES.UNAVAILABLE
      : EXIT_CODES.OK;
  const data: DoctorData = Object.freeze({
    action: "doctor",
    healthy: !problems.some((entry) => entry.problem.severity === "error"),
    node,
    config: configData,
    store,
    session: sessionData,
    snapshot,
    index,
    docs: Object.freeze(docs),
    paths,
    problems: problemList,
  });
  return Object.freeze({ data, exitCode, human: renderDoctorHuman(data) });
}

/** Human rendering of the same report the JSON envelope carries. */
export function renderDoctorHuman(data: DoctorData): string {
  const lines: string[] = ["nuxt-skills doctor"];
  lines.push(
    `node: ${data.node.version} (${data.node.supported ? "supported" : "unsupported"}, requires ${data.node.required})`,
  );
  if (data.config.resolved) {
    lines.push(`config: ${data.config.configFile ?? "(none)"}`);
    lines.push(`  home: ${data.config.home ?? ""}`);
    lines.push(`  project: ${data.config.projectRoot}`);
    lines.push(`  session: ${data.config.sessionFile ?? ""}`);
    lines.push(`  store: ${data.config.snapshotStore ?? ""}`);
  } else {
    lines.push(`config: unresolved (${data.config.errorCode ?? "INTERNAL_ERROR"})`);
  }
  lines.push(
    data.store.errorCode === null
      ? `store: ${data.store.snapshotCount ?? 0} snapshot(s)`
      : `store: ${data.store.errorCode}`,
  );
  lines.push(
    `session: ${data.session.snapshotId ?? "(none)"} (${data.session.valid ? "valid" : (data.session.errorCode ?? "missing")})`,
  );
  lines.push(
    `snapshot: ${data.snapshot.pinned ?? "(none)"} (${data.snapshot.verified ? "verified" : (data.snapshot.errorCode ?? "not pinned")}, pinned by ${data.snapshot.source})`,
  );
  lines.push(
    `index: ${data.index.state}${data.index.persisted ? "" : " (derived in memory; nothing is persisted in this build)"}`,
  );
  if (data.docs.some((entry) => entry.state !== "not-applicable")) {
    lines.push(`docs: ${data.docs.map((entry) => `${entry.name} ${entry.state}`).join(", ")}`);
  }
  lines.push("paths:");
  for (const entry of data.paths) {
    lines.push(
      `  ${entry.role.padEnd(16)} ${entry.path ?? "(unresolved)"}  ${entry.kind}  ${entry.mode ?? "----"}  ${permissionLetters(entry)}`,
    );
  }
  if (data.problems.length === 0) {
    lines.push("problems: none");
  } else {
    lines.push("problems:");
    for (const problem of data.problems) {
      lines.push(`  ${problem.id} (${problem.severity}): ${problem.message}`);
      lines.push(`    fix: ${problem.remediation}`);
    }
  }
  return lines.join("\n") + "\n";
}

/**
 * Run `doctor` for one parsed invocation. Expected broken environments are
 * fully reported; only an unexpected failure becomes a clean `InternalError`.
 */
export function runDoctorCommand(parsed: ParsedArgs): DoctorOutcome {
  try {
    return diagnose(parsed);
  } catch (error) {
    if (error instanceof UsageError) throw error;
    if (error instanceof InternalError) throw error;
    throw new InternalError("DOCTOR_FAILED", "the diagnostic could not complete");
  }
}
