/**
 * `init`: create the project configuration and activate the initial session.
 *
 * Contract (docs/public/API.md §4.1):
 *
 * - `nuxt-skills.toml` is created in the project root, or at an explicit
 *   `--config` path that must already exist;
 * - the session pin is the `--snapshot` value, else the configured one; when
 *   neither exists, the bundle from `--bundle` or the installed
 *   `@nuxt-skills/content` package is verified, installed into the snapshot
 *   store and pinned;
 * - the snapshot is fully verified before anything is written, so a missing
 *   snapshot (exit 5) or a corrupt one (exit 4) leaves the project untouched;
 * - an existing configuration or session is refused with exit 2 unless
 *   `--force` is given;
 * - `--force` rewrites only the managed `snapshot` assignment and preserves
 *   every other byte of the configuration document;
 * - the command is offline: it only reads and writes local files.
 *
 * Managed content is exactly the `snapshot` key. A line is managed when its
 * code (comment stripped outside double quotes) is a top-level
 * `snapshot = ...` assignment. On `--force` the first managed line is
 * replaced in place by `snapshot = "<id>"` (same leading space, line
 * terminator and trailing comment), extra managed lines are removed and, when none exists, one
 * canonical line is appended. Comments, blank lines, unmanaged keys, key
 * order, BOM and line endings are preserved byte for byte. The document must
 * already be valid under the core config subset: an invalid document is
 * refused with exit 2 and left byte-identical, never rewritten to fit.
 */
import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { TextDecoder } from "node:util";
import {
  CONFIG_LIMITS,
  activateSession,
  createSession,
  isConfigError,
  isSessionError,
  isSnapshotError,
  loadSession,
  parseConfigToml,
  resolveConfig,
  sessionExitCode,
  toPosixPath,
  type ConfigOverrides,
  type ConfigSource,
} from "@nuxt-skills/core";
import type { ParsedArgs } from "../args.js";
import {
  CliError,
  IntegrityError,
  InternalError,
  UnavailableError,
  UsageError,
} from "../exit-codes.js";
import { bundleDirectory, installBundle } from "./bundle.js";
import { bundledContentDirectory } from "./content-bundle.js";

/** Header written when `init` creates the project configuration. */
export const INIT_CONFIG_HEADER: readonly string[] = Object.freeze([
  "# Nuxt Skills project configuration, created by `nuxt-skills init`.",
  "# The `snapshot` assignment is managed; other keys and comments are preserved.",
]);

/** Canonical fresh configuration for one snapshot pin. */
export function freshConfigText(snapshotId: string): string {
  return `${[...INIT_CONFIG_HEADER, `snapshot = "${snapshotId}"`].join("\n")}\n`;
}

/** What `init` did to each file. */
export type InitAction = "created" | "updated" | "unchanged";

/** JSON payload of a successful `init`. */
export interface InitData {
  readonly configFile: string;
  readonly sessionFile: string;
  readonly home: string;
  readonly snapshotStore: string;
  readonly snapshotId: string;
  readonly configAction: InitAction;
  readonly sessionAction: "created" | "replaced" | "unchanged";
}

/** Rendered outcome of a successful `init`. */
export interface InitOutcome {
  readonly data: InitData;
  readonly snapshotId: string;
  readonly human: string;
}

/** Options for `runInitCommand`; `toolVersion` is supplied by the binary. */
export interface InitOptions {
  readonly toolVersion?: string;
}

interface ConfigLine {
  content: string;
  terminator: string;
}

interface MergeResult {
  readonly text: string;
  readonly changed: boolean;
}

function errorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) return null;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

/**
 * Map a core or filesystem failure to the CLI error class that carries the
 * documented exit code. The message is the core message (never a host path).
 */
export function initErrorFor(error: unknown): unknown {
  if (error instanceof CliError) return error;
  if (isConfigError(error)) return new UsageError(error.code, error.message);
  if (isSessionError(error)) {
    switch (sessionExitCode(error)) {
      case 2:
        return new UsageError(error.code, error.message);
      case 4:
        return new IntegrityError(error.code, error.message);
      case 5:
        return new UnavailableError(error.code, error.message);
      default:
        return new InternalError(error.code, error.message);
    }
  }
  if (isSnapshotError(error)) {
    if (error.code === "SNAPSHOT_NOT_FOUND" || error.code === "SNAPSHOT_STORE_INVALID") {
      return new UnavailableError(error.code, error.message);
    }
    if (error.code === "SNAPSHOT_WRITE_FAILED") {
      return new InternalError(error.code, error.message);
    }
    return new IntegrityError(error.code, error.message);
  }
  return error;
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

/** Split text into lines that keep their exact terminator. */
function splitLines(text: string): ConfigLine[] {
  const lines: ConfigLine[] = [];
  let index = 0;
  while (index < text.length) {
    let end = index;
    while (end < text.length && text[end] !== "\n" && text[end] !== "\r") end += 1;
    let terminator = "";
    if (text[end] === "\r") terminator = text[end + 1] === "\n" ? "\r\n" : "\r";
    else if (text[end] === "\n") terminator = "\n";
    lines.push({ content: text.slice(index, end), terminator });
    index = end + terminator.length;
  }
  return lines;
}

/** Code part of a line: an unquoted `#` starts a comment. */
function codePart(line: string): string {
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

/** True when the line is a top-level `snapshot` assignment. */
export function isManagedSnapshotLine(content: string): boolean {
  const code = codePart(content).trim();
  const equals = code.indexOf("=");
  if (equals <= 0) return false;
  return code.slice(0, equals).trim() === "snapshot";
}

/**
 * Rewrite only the managed `snapshot` assignment of a configuration document.
 *
 * Exported for the exact managed-block tests; `--force` uses it. A leading
 * BOM, every unmanaged line and every line terminator are preserved.
 */
export function mergeManagedSnapshot(text: string, snapshotId: string): MergeResult {
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const lines = splitLines(text.slice(bom.length));
  const managed: number[] = [];
  lines.forEach((line, index) => {
    if (isManagedSnapshotLine(line.content)) managed.push(index);
  });
  const canonical = `snapshot = "${snapshotId}"`;

  if (managed.length === 0) {
    const terminator = lines.find((line) => line.terminator !== "")?.terminator ?? "\n";
    if (lines.length === 0) {
      lines.push({ content: canonical, terminator });
    } else {
      const last = lines[lines.length - 1] as ConfigLine;
      if (last.terminator === "") last.terminator = terminator;
      lines.push({ content: canonical, terminator });
    }
  } else {
    const first = managed[0] as number;
    const firstLine = lines[first] as ConfigLine;
    // A trailing comment on the managed line belongs to the user: keep it.
    const comment = firstLine.content.slice(codePart(firstLine.content).length);
    const leading = /^\s*/.exec(firstLine.content)?.[0] ?? "";
    const replacement = `${leading}${canonical}${comment.length > 0 ? ` ${comment}` : ""}`;
    lines[first] = { content: replacement, terminator: firstLine.terminator };
    for (let index = managed.length - 1; index >= 1; index -= 1) {
      lines.splice(managed[index] as number, 1);
    }
  }

  const merged = bom + lines.map((line) => line.content + line.terminator).join("");
  return Object.freeze({ text: merged, changed: merged !== text });
}

/** Bounded, no-follow, strict UTF-8 read of an existing configuration. */
function readConfigText(path: string): string {
  const stats = lstatSync(path);
  if (stats.isSymbolicLink()) {
    throw new UsageError("CONFIG_SYMLINK_NOT_ALLOWED", "configuration must not be a symbolic link");
  }
  if (!stats.isFile()) {
    throw new UsageError("CONFIG_NOT_REGULAR_FILE", "configuration must be a regular file");
  }
  const descriptor = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const buffer = Buffer.alloc(CONFIG_LIMITS.maxConfigBytes + 1);
    let total = 0;
    for (;;) {
      const read = readSync(descriptor, buffer, total, buffer.length - total, null);
      if (read === 0) break;
      total += read;
      if (total > CONFIG_LIMITS.maxConfigBytes) {
        throw new UsageError("CONFIG_TOO_LARGE", "configuration exceeds the supported size limit");
      }
    }
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, total));
  } finally {
    closeSync(descriptor);
  }
}

function writeAll(descriptor: number, text: string): void {
  const bytes = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < bytes.length) {
    offset += writeSync(descriptor, bytes, offset, bytes.length - offset);
  }
}

function fsyncDirectory(directory: string): void {
  let descriptor = -1;
  try {
    descriptor = openSync(directory, fsConstants.O_RDONLY);
    fsyncSync(descriptor);
  } catch {
    // Directory fsync is not supported everywhere; the file fsync already ran.
  } finally {
    if (descriptor >= 0) closeSync(descriptor);
  }
}

/** Atomically replace `target` with `text` (temporary file, fsync, rename). */
function writeConfigAtomic(target: string, text: string, mode: number): void {
  const directory = dirname(target);
  const tempPath = join(
    directory,
    `.${basename(target)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
  );
  let descriptor = -1;
  try {
    descriptor = openSync(tempPath, "wx", mode);
    writeAll(descriptor, text);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = -1;
    renameSync(tempPath, target);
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
      unlinkSync(tempPath);
    } catch {
      // The temporary file may never have been created.
    }
    throw error;
  }
}

/** Create `target` exclusively; a failure removes the partial file. */
function createConfigExclusive(target: string, text: string): void {
  let descriptor = -1;
  let created = false;
  try {
    descriptor = openSync(target, "wx", 0o644);
    created = true;
    writeAll(descriptor, text);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = -1;
    fsyncDirectory(dirname(target));
  } catch (error) {
    if (descriptor >= 0) {
      try {
        closeSync(descriptor);
      } catch {
        // The original failure is the one that matters.
      }
    }
    if (created) {
      try {
        unlinkSync(target);
      } catch {
        // Best effort: report the original failure.
      }
    }
    throw error;
  }
}

function restoreConfig(target: string, originalText: string | null, existed: boolean): void {
  try {
    if (existed && originalText !== null) writeConfigAtomic(target, originalText, 0o644);
    else if (!existed) unlinkSync(target);
  } catch {
    // Rollback is best effort; the activation error is the reported one.
  }
}

function resolveOverrides(parsed: ParsedArgs): ConfigOverrides {
  const overrides: { home?: string; config?: string; snapshot?: string } = {};
  if (parsed.options.home !== null) overrides.home = parsed.options.home;
  if (parsed.options.config !== null) overrides.config = parsed.options.config;
  if (parsed.options.snapshot !== null) overrides.snapshot = parsed.options.snapshot;
  return overrides;
}

function configSourceFor(parsed: ParsedArgs): ConfigSource {
  return parsed.options.config === null ? "project" : "flag";
}

function preflightConfigTarget(path: string): void {
  const stats = lstatSync(path);
  if (stats.isSymbolicLink()) {
    throw new UsageError("CONFIG_SYMLINK_NOT_ALLOWED", "configuration must not be a symbolic link");
  }
  if (!stats.isFile()) {
    throw new UsageError("CONFIG_NOT_REGULAR_FILE", "configuration must be a regular file");
  }
}

function preflightSessionTarget(path: string): void {
  const stats = lstatSync(path);
  if (stats.isSymbolicLink()) {
    throw new IntegrityError("SESSION_SYMLINK_NOT_ALLOWED", "session file must not be a symbolic link");
  }
  if (!stats.isFile()) {
    throw new IntegrityError("SESSION_NOT_REGULAR", "session must be a regular file");
  }
}

function init(parsed: ParsedArgs, options: InitOptions): InitOutcome {
  if (parsed.positionals.length > 1) {
    throw new UsageError("USAGE_UNEXPECTED_ARGUMENT", "init does not accept positional arguments");
  }
  const toolVersion = options.toolVersion ?? "0.0.0";
  const config = resolveConfig({
    overrides: resolveOverrides(parsed),
    cwd: process.cwd(),
    env: process.env,
  });
  const targetConfigPath = parsed.options.config === null ? config.projectConfigPath : config.configPath;
  if (targetConfigPath === null) {
    throw new InternalError("INIT_CONFIG_PATH", "configuration path could not be resolved");
  }

  const configExisted = pathExists(targetConfigPath);
  const sessionExisted = pathExists(config.sessionFile);
  if (!parsed.options.force && (configExisted || sessionExisted)) {
    throw new UsageError(
      "USAGE_INIT_ALREADY_CONFIGURED",
      "configuration already exists; use --force to update the managed content",
    );
  }
  // An explicit --bundle always installs; the bundled content is the default
  // only when no pin is configured. Both are verified before the first write.
  let bundlePath: string | null = null;
  if (parsed.options.bundle !== null) bundlePath = bundleDirectory(parsed.options.bundle);
  else if (config.snapshotId === null) bundlePath = bundledContentDirectory();
  const installed =
    bundlePath === null
      ? null
      : installBundle({
          bundlePath,
          snapshotStore: config.snapshotStore,
          toolVersion,
          expectedId: config.snapshotId,
        });
  const snapshotId = installed === null ? config.snapshotId : installed.id;
  if (snapshotId === null) {
    throw new UsageError(
      "USAGE_SNAPSHOT_REQUIRED",
      "no snapshot is configured or bundled; pass --snapshot <id>, --bundle <path> or set snapshot in the configuration",
    );
  }

  // Full verification happens before the first write; createSession only
  // returns after verifySnapshot succeeded for the pinned snapshot.
  const verified = createSession({ config, snapshotId, toolVersion });

  if (configExisted) preflightConfigTarget(targetConfigPath);
  if (sessionExisted) preflightSessionTarget(config.sessionFile);

  let originalConfigText: string | null = null;
  let configAction: InitAction;
  let configWritten = false;
  if (!configExisted) {
    createConfigExclusive(targetConfigPath, freshConfigText(snapshotId));
    configAction = "created";
    configWritten = true;
  } else {
    originalConfigText = readConfigText(targetConfigPath);
    const merged = mergeManagedSnapshot(originalConfigText, snapshotId);
    parseConfigToml(merged.text, configSourceFor(parsed));
    if (merged.changed) {
      writeConfigAtomic(targetConfigPath, merged.text, 0o644);
      configAction = "updated";
      configWritten = true;
    } else {
      configAction = "unchanged";
    }
  }

  let sessionAction: InitData["sessionAction"];
  try {
    if (!sessionExisted) {
      activateSession({ config, snapshotId, toolVersion, createdAt: verified.createdAt });
      sessionAction = "created";
    } else {
      let current: { snapshotId: string } | null = null;
      try {
        current = loadSession(config);
      } catch {
        current = null;
      }
      if (current !== null && current.snapshotId === snapshotId) {
        sessionAction = "unchanged";
      } else {
        activateSession({ config, snapshotId, toolVersion, createdAt: verified.createdAt });
        sessionAction = "replaced";
      }
    }
  } catch (error) {
    if (configWritten) restoreConfig(targetConfigPath, originalConfigText, configExisted);
    throw error;
  }

  const data: InitData = Object.freeze({
    configFile: toPosixPath(targetConfigPath),
    sessionFile: toPosixPath(config.sessionFile),
    home: toPosixPath(config.home),
    snapshotStore: toPosixPath(config.snapshotStore),
    snapshotId,
    configAction,
    sessionAction,
  });
  const human = [
    "initialized Nuxt Skills project",
    `  config:   ${data.configFile} (${data.configAction})`,
    `  session:  ${data.sessionFile} (${data.sessionAction})`,
    `  snapshot: ${data.snapshotId}`,
  ].join("\n") + "\n";
  return Object.freeze({ data, snapshotId, human });
}

/**
 * Run `init` for one parsed invocation. Every core or filesystem failure is
 * mapped to a `CliError` carrying the documented exit code.
 */
export function runInitCommand(parsed: ParsedArgs, options: InitOptions = {}): InitOutcome {
  try {
    return init(parsed, options);
  } catch (error) {
    throw initErrorFor(error);
  }
}
