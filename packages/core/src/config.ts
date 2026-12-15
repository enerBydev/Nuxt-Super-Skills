/**
 * Deterministic configuration resolution for the Nuxt Skills runtime.
 *
 * ## Precedence
 *
 * Highest first, per value:
 *
 * 1. explicit overrides (the flags `--home`, `--config`, `--snapshot`);
 * 2. environment (`NUXT_SKILLS_HOME`, `NUXT_SKILLS_SNAPSHOT`);
 * 3. project config `<project>/nuxt-skills.toml`;
 * 4. user config `<home>/config.toml`;
 * 5. defaults.
 *
 * An explicit `config` override replaces the project and user config files
 * (it is the only config file read); environment values still override values
 * read from it, and explicit override values override the environment. This
 * module never parses argv: the CLI owns argument parsing and passes a plain
 * record.
 *
 * ## Paths
 *
 * | Value | Default |
 * | --- | --- |
 * | home | `<OS user home>/.nuxt-skills` |
 * | user config | `<home>/config.toml` |
 * | project config | `<project>/nuxt-skills.toml` |
 * | session file | `<project>/.nuxt-skills/session.json` |
 * | snapshot store | `<home>/snapshots` |
 *
 * Paths are absolute after resolution and are serialized with `/` separators
 * on every OS (`toPosixPath`), so JSON output does not depend on the host
 * separator. The user home and the project directory are inputs: the same
 * inputs always produce the same output.
 *
 * ## Config file subset
 *
 * Config files are strict UTF-8, at most 64 KiB and 512 lines, with LF, CRLF
 * or CR line endings and one optional leading BOM. Exactly this TOML subset is
 * supported:
 *
 * - blank lines and `#` comments (full-line or trailing, outside strings);
 * - `key = "value"` with a double-quoted basic string and no escapes;
 * - keys matching `[A-Za-z][A-Za-z0-9_-]*`.
 *
 * Fields: `snapshot` (a `sha256:<64 hex>` snapshot ID) and `store` (a POSIX
 * relative directory under the home root, default `snapshots`). Tables, array
 * of tables, arrays, inline tables, dotted or quoted keys, booleans, numbers,
 * literal or multi-line strings and escapes are rejected as unsupported.
 * Duplicate keys, unknown fields, prototype keys (`__proto__`, `constructor`,
 * `prototype`) and unsafe paths are rejected with a stable code.
 *
 * ## Why a second TOML reader
 *
 * `registry.ts` has its own TOML subset reader, but it only accepts
 * `[[source]]` tables, is coupled to `RegistryError` and to the registry field
 * grammar, and is exercised by the registry contract. Generalizing it would
 * change a verified module's behavior for a two-field flat document. The
 * reader below is the smallest strict parser for this document and keeps the
 * two contracts independent.
 *
 * No function here performs network access.
 */
import { Buffer } from "node:buffer";
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { TextDecoder } from "node:util";
import {
  FsSafeError,
  assertPosixRelativePath,
  hasControlCharacter,
  readFileNoFollow,
  resolveConfined,
} from "./fs-safe.js";
import { sha256 } from "./hash.js";
import { canonicalJson } from "./json.js";
import { SNAPSHOT_ID_PATTERN } from "./snapshot.js";

/** Config schema version understood by this build. */
export const CONFIG_SCHEMA_VERSION = 1 as const;

/** Project configuration file name. */
export const PROJECT_CONFIG_FILE = "nuxt-skills.toml" as const;

/** User configuration file name, inside the home root. */
export const USER_CONFIG_FILE = "config.toml" as const;

/** Default home directory name under the OS user home. */
export const DEFAULT_HOME_DIRECTORY = ".nuxt-skills" as const;

/** Default snapshot store directory, relative to the home root. */
export const DEFAULT_SNAPSHOT_STORE = "snapshots" as const;

/** Project-local session directory name. */
export const SESSION_DIRECTORY_NAME = ".nuxt-skills" as const;

/** Session document file name inside the session directory. */
export const SESSION_FILE_NAME = "session.json" as const;

/** POSIX path of the session document relative to the project root. */
export const SESSION_RELATIVE_PATH = `${SESSION_DIRECTORY_NAME}/${SESSION_FILE_NAME}` as const;

/**
 * Exit code for every configuration error. API section 2 maps "invalid
 * config" to `USAGE` (2).
 */
export const CONFIG_EXIT_CODE = 2 as const;

/** Hard limits applied to configuration documents. */
export const CONFIG_LIMITS = Object.freeze({
  maxConfigBytes: 64 * 1024,
  maxConfigLines: 512,
  maxStringLength: 4096,
  maxPathLength: 4096,
});

/** Stable configuration error codes. */
export const CONFIG_ERROR_CODES = Object.freeze([
  "CONFIG_INVALID_VALUE",
  "CONFIG_READ_FAILED",
  "CONFIG_NOT_FOUND",
  "CONFIG_TOO_LARGE",
  "CONFIG_INVALID_ENCODING",
  "CONFIG_SYMLINK_NOT_ALLOWED",
  "CONFIG_NOT_REGULAR_FILE",
  "CONFIG_MALFORMED",
  "CONFIG_UNSUPPORTED_SYNTAX",
  "CONFIG_DUPLICATE_KEY",
  "CONFIG_UNKNOWN_FIELD",
  "CONFIG_FORBIDDEN_KEY",
  "CONFIG_UNSAFE_PATH",
] as const);

/** Union of the stable configuration error codes. */
export type ConfigErrorCode = (typeof CONFIG_ERROR_CODES)[number];

/** Logical origin of a configuration value or error. */
export type ConfigSource = "flag" | "environment" | "project" | "user";

/** Value allowed in configuration error details. */
export type ConfigErrorDetailValue = string | number | readonly string[];

/** Machine-readable configuration error details. */
export type ConfigErrorDetails = Readonly<Record<string, ConfigErrorDetailValue>>;

/** Optional location and details attached to a configuration error. */
export interface ConfigErrorContext {
  /** Logical source, never a host path. */
  readonly source?: ConfigSource | null;
  /** One-based line in the config file, when applicable. */
  readonly line?: number | null;
  /** Field involved, when applicable. */
  readonly field?: string | null;
  readonly details?: ConfigErrorDetails;
}

/**
 * Typed error raised for every rejected configuration value or document.
 * Consumers match on `code`, never on the message. The message never contains
 * an absolute host path.
 */
export class ConfigError extends Error {
  readonly code: ConfigErrorCode;
  readonly source: ConfigSource | null;
  readonly line: number | null;
  readonly field: string | null;
  readonly details: ConfigErrorDetails;

  constructor(code: ConfigErrorCode, message: string, context: ConfigErrorContext = {}) {
    const source = context.source ?? null;
    const line = context.line ?? null;
    const where = source === null ? "" : ` in ${source} config${line === null ? "" : `:${line}`}`;
    super(`${code}${where}: ${message}`);
    this.name = "ConfigError";
    this.code = code;
    this.source = source;
    this.line = line;
    this.field = context.field ?? null;
    this.details = Object.freeze({ ...(context.details ?? {}) });
  }
}

/** Narrow an unknown value to a `ConfigError`. */
export function isConfigError(value: unknown): value is ConfigError {
  return value instanceof ConfigError;
}

/** Explicit overrides, normally produced by CLI flags. */
export interface ConfigOverrides {
  readonly home?: string;
  readonly config?: string;
  readonly snapshot?: string;
}

/** Origin of each resolved value. */
export interface ConfigOrigins {
  readonly home: "flag" | "environment" | "default";
  readonly config: "flag" | "project" | "user" | "none";
  readonly snapshot: "flag" | "environment" | "explicit-config" | "project" | "user" | "none";
  readonly store: "explicit-config" | "project" | "user" | "default";
}

/** Fully resolved, immutable configuration. */
export interface ResolvedConfig {
  readonly schemaVersion: typeof CONFIG_SCHEMA_VERSION;
  /** Home root: user config, snapshot store and other local state. */
  readonly home: string;
  /** Project root (the working directory unless overridden). */
  readonly projectRoot: string;
  readonly userConfigPath: string;
  readonly projectConfigPath: string;
  /** Config file actually read, or null when none exists. */
  readonly configPath: string | null;
  /** Project-local session document. */
  readonly sessionFile: string;
  readonly snapshotStore: string;
  /** Configured snapshot pin, or null when nothing pins one. */
  readonly snapshotId: string | null;
  readonly origins: ConfigOrigins;
  /** SHA-256 of the storage identity (see `configHash`). */
  readonly configHash: string;
}

/** Options for `resolveConfig`. */
export interface ResolveConfigOptions {
  readonly overrides?: ConfigOverrides;
  /** Environment record; defaults to `process.env`. Never mutated. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Project root; defaults to `process.cwd()`. */
  readonly cwd?: string;
  /** OS user home used for the default home; defaults to `os.homedir()`. */
  readonly homeDirectory?: string;
}

/** Parsed fields of one config file. */
export interface ConfigFileValues {
  readonly snapshot: string | null;
  readonly store: string | null;
}

const CONFIG_FIELDS = ["snapshot", "store"] as const;
const CONFIG_FIELD_SET: ReadonlySet<string> = new Set(CONFIG_FIELDS);
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

function errorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) return null;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

function invalidValue(message: string, field: string, source: ConfigSource | null = null): never {
  throw new ConfigError("CONFIG_INVALID_VALUE", message, { field, source });
}

function pathValue(value: unknown, field: string, source: ConfigSource | null): string {
  if (typeof value !== "string" || value.length === 0 || value.length > CONFIG_LIMITS.maxPathLength) {
    invalidValue(`${field} must be a non-empty path of at most ${CONFIG_LIMITS.maxPathLength} characters`, field, source);
  }
  if (value.includes("\0") || hasControlCharacter(value)) {
    invalidValue(`${field} must not contain NUL or control characters`, field, source);
  }
  return value;
}

function envValue(
  env: Readonly<Record<string, string | undefined>>,
  name: "NUXT_SKILLS_HOME" | "NUXT_SKILLS_SNAPSHOT",
): string | null {
  const raw = env[name];
  // An empty environment variable is treated as unset, like most CLIs do.
  if (raw === undefined || raw === "") return null;
  if (typeof raw !== "string") invalidValue(`${name} must be a string`, name);
  return raw;
}

function validateSnapshotId(value: unknown, source: ConfigSource | null, line: number | null = null): string {
  if (typeof value !== "string" || !SNAPSHOT_ID_PATTERN.test(value)) {
    throw new ConfigError(
      "CONFIG_INVALID_VALUE",
      'snapshot must be "sha256:" followed by 64 lowercase hexadecimal characters',
      { source, line, field: "snapshot" },
    );
  }
  return value;
}

function validateStoreValue(value: string, source: ConfigSource, line: number): string {
  try {
    assertPosixRelativePath(value, { maxLength: 512, allowHiddenSegments: true });
  } catch (error) {
    if (error instanceof FsSafeError) {
      throw new ConfigError(
        "CONFIG_UNSAFE_PATH",
        "store must be a POSIX-relative directory without empty, current or parent segments",
        { source, line, field: "store", details: { reason: error.code } },
      );
    }
    throw error;
  }
  return value;
}

/**
 * Split a line into code and comment, honoring double-quoted strings.
 * Escapes are not part of the subset, so a quote always opens or closes.
 */
function stripComment(line: string): string {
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

function parseTomlString(raw: string, source: ConfigSource, line: number, field: string): string {
  const value = raw.trim();
  if (value.startsWith('"""') || value.startsWith("'''")) {
    throw new ConfigError("CONFIG_UNSUPPORTED_SYNTAX", "multi-line strings are not supported", {
      source,
      line,
      field,
    });
  }
  if (value.startsWith("'")) {
    throw new ConfigError("CONFIG_UNSUPPORTED_SYNTAX", "literal strings are not supported; use double quotes", {
      source,
      line,
      field,
    });
  }
  if (value.startsWith("[")) {
    throw new ConfigError("CONFIG_UNSUPPORTED_SYNTAX", "arrays are not supported", { source, line, field });
  }
  if (value.startsWith("{")) {
    throw new ConfigError("CONFIG_UNSUPPORTED_SYNTAX", "inline tables are not supported", { source, line, field });
  }
  if (value === "true" || value === "false") {
    throw new ConfigError("CONFIG_UNSUPPORTED_SYNTAX", "booleans are not supported", { source, line, field });
  }
  if (/^[+-]?\d/.test(value)) {
    throw new ConfigError("CONFIG_UNSUPPORTED_SYNTAX", "numbers are not supported", { source, line, field });
  }
  if (!value.startsWith('"')) {
    throw new ConfigError("CONFIG_MALFORMED", "values must be double-quoted strings", {
      source,
      line,
      field,
    });
  }
  if (value.length < 2 || !value.endsWith('"')) {
    throw new ConfigError("CONFIG_MALFORMED", "quoted value is not terminated", { source, line, field });
  }
  const inner = value.slice(1, -1);
  if (inner.includes('"')) {
    throw new ConfigError("CONFIG_MALFORMED", "embedded quotes are not supported", { source, line, field });
  }
  if (inner.includes("\\")) {
    throw new ConfigError("CONFIG_UNSUPPORTED_SYNTAX", "escapes are not supported", { source, line, field });
  }
  if (inner.includes("\0") || hasControlCharacter(inner)) {
    throw new ConfigError("CONFIG_MALFORMED", "values must not contain control characters", {
      source,
      line,
      field,
    });
  }
  if (inner.length > CONFIG_LIMITS.maxStringLength) {
    throw new ConfigError("CONFIG_INVALID_VALUE", "value is too long", {
      source,
      line,
      field,
      details: { maxLength: CONFIG_LIMITS.maxStringLength },
    });
  }
  return inner;
}

/**
 * Parse the documented TOML subset of one config document.
 *
 * The whole document is validated before any value is returned; a malformed
 * or unsupported line fails the parse instead of being skipped.
 */
export function parseConfigToml(text: string, source: ConfigSource = "project"): ConfigFileValues {
  if (typeof text !== "string") {
    throw new ConfigError("CONFIG_MALFORMED", "config must be text", { source });
  }
  if (Buffer.byteLength(text, "utf8") > CONFIG_LIMITS.maxConfigBytes) {
    throw new ConfigError("CONFIG_TOO_LARGE", "config exceeds the supported size limit", {
      source,
      details: { maxBytes: CONFIG_LIMITS.maxConfigBytes },
    });
  }
  if (text.includes("\0")) {
    throw new ConfigError("CONFIG_INVALID_ENCODING", "config contains a NUL byte", { source });
  }
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > CONFIG_LIMITS.maxConfigLines) {
    throw new ConfigError("CONFIG_TOO_LARGE", "config exceeds the supported line limit", {
      source,
      details: { maxLines: CONFIG_LIMITS.maxConfigLines },
    });
  }

  const values = new Map<string, string>();
  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const rawLine = lines[index] ?? "";
    if (rawLine.includes("\t")) {
      throw new ConfigError("CONFIG_MALFORMED", "tabs are not supported; use spaces", {
        source,
        line: lineNumber,
      });
    }
    const line = stripComment(rawLine).trim();
    if (line.length === 0) continue;

    if (line.startsWith("[")) {
      throw new ConfigError("CONFIG_UNSUPPORTED_SYNTAX", "tables are not supported", {
        source,
        line: lineNumber,
      });
    }
    const equals = line.indexOf("=");
    if (equals <= 0) {
      throw new ConfigError("CONFIG_MALFORMED", "line is not a key = value entry", {
        source,
        line: lineNumber,
      });
    }
    const key = line.slice(0, equals).trim();
    const rawValue = line.slice(equals + 1);

    if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key) && FORBIDDEN_KEYS.has(key)) {
      throw new ConfigError("CONFIG_FORBIDDEN_KEY", `field ${JSON.stringify(key)} is not allowed`, {
        source,
        line: lineNumber,
        field: key,
      });
    }
    if (/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/.test(key)) {
      throw new ConfigError("CONFIG_UNSUPPORTED_SYNTAX", "dotted keys are not supported", {
        source,
        line: lineNumber,
      });
    }
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(key)) {
      throw new ConfigError("CONFIG_MALFORMED", "keys must match [A-Za-z][A-Za-z0-9_-]*", {
        source,
        line: lineNumber,
      });
    }
    if (values.has(key)) {
      throw new ConfigError("CONFIG_DUPLICATE_KEY", `field ${JSON.stringify(key)} is declared twice`, {
        source,
        line: lineNumber,
        field: key,
      });
    }
    if (!CONFIG_FIELD_SET.has(key)) {
      throw new ConfigError("CONFIG_UNKNOWN_FIELD", `field ${JSON.stringify(key)} is not supported`, {
        source,
        line: lineNumber,
        field: key,
      });
    }
    const parsed = parseTomlString(rawValue, source, lineNumber, key);
    if (key === "snapshot") {
      validateSnapshotId(parsed, source, lineNumber);
    } else {
      validateStoreValue(parsed, source, lineNumber);
    }
    values.set(key, parsed);
  }

  return Object.freeze({
    snapshot: values.get("snapshot") ?? null,
    store: values.get("store") ?? null,
  });
}

interface ReadConfigOptions {
  readonly path: string;
  readonly source: ConfigSource;
  readonly required: boolean;
}

function readConfigFile(options: ReadConfigOptions): ConfigFileValues | null {
  const { path, source, required } = options;
  let stats;
  try {
    stats = lstatSync(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      if (!required) return null;
      throw new ConfigError("CONFIG_NOT_FOUND", "config file does not exist", { source });
    }
    throw new ConfigError("CONFIG_READ_FAILED", "config file cannot be inspected", { source });
  }
  if (stats.isSymbolicLink()) {
    throw new ConfigError("CONFIG_SYMLINK_NOT_ALLOWED", "config file must not be a symbolic link", {
      source,
    });
  }
  if (!stats.isFile()) {
    throw new ConfigError("CONFIG_NOT_REGULAR_FILE", "config path must be a regular file", { source });
  }
  let bytes: Uint8Array;
  try {
    bytes = readFileNoFollow(path, CONFIG_LIMITS.maxConfigBytes);
  } catch (error) {
    if (error instanceof FsSafeError) {
      switch (error.code) {
        case "NOT_FOUND":
          if (!required) return null;
          throw new ConfigError("CONFIG_NOT_FOUND", "config file does not exist", { source });
        case "SYMLINK_NOT_ALLOWED":
          throw new ConfigError("CONFIG_SYMLINK_NOT_ALLOWED", "config file must not be a symbolic link", {
            source,
          });
        case "TOO_LARGE":
          throw new ConfigError("CONFIG_TOO_LARGE", "config exceeds the supported size limit", {
            source,
            details: { maxBytes: CONFIG_LIMITS.maxConfigBytes },
          });
        default:
          throw new ConfigError("CONFIG_READ_FAILED", "config file cannot be read", { source });
      }
    }
    throw new ConfigError("CONFIG_READ_FAILED", "config file cannot be read", { source });
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ConfigError("CONFIG_INVALID_ENCODING", "config is not valid UTF-8", { source });
  }
  if (text.includes("\0")) {
    throw new ConfigError("CONFIG_INVALID_ENCODING", "config contains a NUL byte", { source });
  }
  return parseConfigToml(text, source);
}

/**
 * Convert a host path to its serialized POSIX form.
 *
 * Backslashes become `/`; every other character is preserved. This is the
 * only path transformation applied to serialized configuration, so output is
 * identical across operating systems for the same logical path.
 */
export function toPosixPath(path: string): string {
  if (typeof path !== "string" || path.length === 0) {
    throw new ConfigError("CONFIG_INVALID_VALUE", "path must be a non-empty string", { field: "path" });
  }
  return path.replace(/\\/g, "/");
}

/** Inputs of the deterministic configuration hash. */
export interface ConfigHashInput {
  readonly home: string;
  readonly snapshotStore: string;
  readonly sessionFile: string;
}

function absoluteHashPath(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    throw new ConfigError("CONFIG_INVALID_VALUE", `${field} must be a non-empty path`, { field });
  }
  if (!isAbsolute(value)) {
    throw new ConfigError("CONFIG_INVALID_VALUE", `${field} must be an absolute path`, { field });
  }
  return toPosixPath(resolve(value));
}

/**
 * SHA-256 of the canonical storage identity.
 *
 * The identity is `{ schemaVersion, home, snapshotStore, sessionFile }` with
 * POSIX paths. The pinned snapshot is deliberately excluded: the session
 * document is the pin and is checked against an explicit snapshot override
 * separately. Insertion order and environment do not affect the hash.
 */
export function configHash(input: ConfigHashInput): string {
  const home = absoluteHashPath(input.home, "home");
  const snapshotStore = absoluteHashPath(input.snapshotStore, "snapshotStore");
  const sessionFile = absoluteHashPath(input.sessionFile, "sessionFile");
  return sha256(
    canonicalJson({
      schemaVersion: CONFIG_SCHEMA_VERSION,
      home,
      snapshotStore,
      sessionFile,
    }),
  );
}

/**
 * Resolve the configuration from explicit overrides, the environment, the
 * project and user config files and the documented defaults.
 *
 * The function is pure with respect to its inputs: it reads local files and
 * never mutates `env`, the overrides or any module state. Missing default
 * config files are not an error; an explicit config file must exist.
 */
export function resolveConfig(options: ResolveConfigOptions = {}): ResolvedConfig {
  if (typeof options !== "object" || options === null) {
    throw new ConfigError("CONFIG_INVALID_VALUE", "options must be an object", { field: "options" });
  }
  const env = options.env ?? process.env;
  if (typeof env !== "object" || env === null) {
    throw new ConfigError("CONFIG_INVALID_VALUE", "env must be a record", { field: "env" });
  }
  if (options.overrides !== undefined && (typeof options.overrides !== "object" || options.overrides === null)) {
    throw new ConfigError("CONFIG_INVALID_VALUE", "overrides must be a record", { field: "overrides" });
  }
  const cwd = resolve(pathValue(options.cwd ?? process.cwd(), "cwd", null));
  const overrides = options.overrides ?? {};
  const homeDirectory = pathValue(options.homeDirectory ?? homedir(), "homeDirectory", null);

  const homeOverride = overrides.home;
  const envHome = envValue(env, "NUXT_SKILLS_HOME");
  let home: string;
  let homeOrigin: ConfigOrigins["home"];
  if (homeOverride !== undefined) {
    home = resolve(cwd, pathValue(homeOverride, "home", "flag"));
    homeOrigin = "flag";
  } else if (envHome !== null) {
    home = resolve(cwd, pathValue(envHome, "NUXT_SKILLS_HOME", "environment"));
    homeOrigin = "environment";
  } else {
    home = resolve(join(homeDirectory, DEFAULT_HOME_DIRECTORY));
    homeOrigin = "default";
  }

  const projectRoot = cwd;
  const userConfigPath = join(home, USER_CONFIG_FILE);
  const projectConfigPath = join(projectRoot, PROJECT_CONFIG_FILE);

  const layers: { origin: "explicit-config" | "project" | "user"; values: ConfigFileValues }[] = [];
  let configPath: string | null = null;
  let configOrigin: ConfigOrigins["config"] = "none";
  if (overrides.config !== undefined) {
    configPath = resolve(cwd, pathValue(overrides.config, "config", "flag"));
    const values = readConfigFile({ path: configPath, source: "flag", required: true });
    if (values !== null) layers.push({ origin: "explicit-config", values });
    configOrigin = "flag";
  } else {
    const projectValues = readConfigFile({ path: projectConfigPath, source: "project", required: false });
    const userValues = readConfigFile({ path: userConfigPath, source: "user", required: false });
    if (projectValues !== null) {
      layers.push({ origin: "project", values: projectValues });
      configPath = projectConfigPath;
      configOrigin = "project";
    }
    if (userValues !== null) {
      layers.push({ origin: "user", values: userValues });
      if (configPath === null) {
        configPath = userConfigPath;
        configOrigin = "user";
      }
    }
  }

  const snapshotLayer = layers.find((layer) => layer.values.snapshot !== null) ?? null;
  const storeLayer = layers.find((layer) => layer.values.store !== null) ?? null;

  const snapshotOverride = overrides.snapshot;
  const envSnapshot = envValue(env, "NUXT_SKILLS_SNAPSHOT");
  let snapshotId: string | null;
  let snapshotOrigin: ConfigOrigins["snapshot"];
  if (snapshotOverride !== undefined) {
    snapshotId = validateSnapshotId(snapshotOverride, "flag");
    snapshotOrigin = "flag";
  } else if (envSnapshot !== null) {
    snapshotId = validateSnapshotId(envSnapshot, "environment");
    snapshotOrigin = "environment";
  } else if (snapshotLayer !== null) {
    snapshotId = snapshotLayer.values.snapshot;
    snapshotOrigin = snapshotLayer.origin;
  } else {
    snapshotId = null;
    snapshotOrigin = "none";
  }

  const storeValue = storeLayer?.values.store ?? DEFAULT_SNAPSHOT_STORE;
  const storeOrigin: ConfigOrigins["store"] = storeLayer?.origin ?? "default";
  let snapshotStore: string;
  try {
    snapshotStore = resolveConfined(home, storeValue, { allowHiddenSegments: true });
  } catch (error) {
    if (error instanceof FsSafeError) {
      const source: ConfigSource | null =
        storeLayer?.origin === "project"
          ? "project"
          : storeLayer?.origin === "user"
            ? "user"
            : storeLayer?.origin === "explicit-config"
              ? "flag"
              : null;
      throw new ConfigError("CONFIG_UNSAFE_PATH", "store must stay inside the home root", {
        source,
        field: "store",
        details: { reason: error.code },
      });
    }
    throw error;
  }

  const sessionFile = join(projectRoot, SESSION_DIRECTORY_NAME, SESSION_FILE_NAME);
  const origins: ConfigOrigins = Object.freeze({
    home: homeOrigin,
    config: configOrigin,
    snapshot: snapshotOrigin,
    store: storeOrigin,
  });

  return Object.freeze({
    schemaVersion: CONFIG_SCHEMA_VERSION,
    home,
    projectRoot,
    userConfigPath,
    projectConfigPath,
    configPath,
    sessionFile,
    snapshotStore,
    snapshotId,
    origins,
    configHash: configHash({ home, snapshotStore, sessionFile }),
  });
}

/**
 * Serialize a resolved config as canonical JSON with POSIX paths.
 *
 * Every path is absolute and normalized, so the only host-dependent part is
 * the prefix the caller supplied (user home, project directory). Separators
 * are always `/`.
 */
export function serializeConfig(config: ResolvedConfig): string {
  return canonicalJson({
    schemaVersion: CONFIG_SCHEMA_VERSION,
    home: toPosixPath(config.home),
    projectRoot: toPosixPath(config.projectRoot),
    userConfigPath: toPosixPath(config.userConfigPath),
    projectConfigPath: toPosixPath(config.projectConfigPath),
    configPath: config.configPath === null ? null : toPosixPath(config.configPath),
    sessionFile: toPosixPath(config.sessionFile),
    snapshotStore: toPosixPath(config.snapshotStore),
    snapshotId: config.snapshotId,
    origins: {
      home: config.origins.home,
      config: config.origins.config,
      snapshot: config.origins.snapshot,
      store: config.origins.store,
    },
    configHash: config.configHash,
  });
}