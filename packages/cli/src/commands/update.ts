/**
 * `update`: install a verified snapshot from a local bundle.
 *
 * Contract (docs/public/API.md §4.7):
 *
 * - a bundle is one snapshot directory tree: `manifest.json`, the units it
 *   lists, `sources/registry.toml` + `sources/registry.lock.json` (and the
 *   locked source content they pin) and an optional canonical `meta.json`.
 *   Nothing else is accepted;
 * - the bundle is untrusted input. It is validated with the same walk,
 *   identity and provenance checks as an installed snapshot (`verifySnapshot`):
 *   no traversal, no symlinks or special files, no extra or missing entries,
 *   bounded manifest/unit sizes and every unit hash and byte length;
 * - installation stages the verified manifest under `<store>/.staging` with
 *   `stageSnapshot` (units are re-read from the bundle and re-hashed) and
 *   publishes it with `commitSnapshot`: an existing valid snapshot is
 *   reused, an existing invalid one is never overwritten and no partial
 *   snapshot ever appears under a final ID;
 * - without `--activate` the session is not touched. With `--activate` the
 *   new session pin is written only after the snapshot was fully verified and
 *   committed, by `activateSession` (which verifies again before its atomic
 *   rename);
 * - rollback is `snapshot activate <previous-id>`.
 *
 * Exit codes: 2 for invalid arguments or a conflicting `--snapshot`, 3 for
 * a bundle path that does not exist, 4 for an invalid or corrupt bundle, 5
 * for an unavailable store or session resource and 1 for an unexpected write
 * failure. A failed update leaves the previous session byte-identical.
 */
import { statSync } from "node:fs";
import { TextDecoder } from "node:util";
import {
  SNAPSHOT_LIMITS,
  SNAPSHOT_META_FILE,
  activateSession,
  canonicalJson,
  commitSnapshot,
  createSnapshotMeta,
  discardStagedSnapshot,
  inspectConfinedPath,
  isFsSafeError,
  isSnapshotError,
  parseJsonStrict,
  readFileNoFollow,
  resolveConfig,
  stageSnapshot,
  toPosixPath,
  verifySnapshot,
  type ActivateSessionResult,
  type SnapshotCommitResult,
  type SnapshotMetaInput,
  type SnapshotUnit,
} from "@nuxt-skills/core";
import type { ParsedArgs } from "../args.js";
import { CliError, IntegrityError, NotFoundError, UnavailableError, UsageError } from "../exit-codes.js";
import { configOverridesFor, mapSnapshotError } from "./snapshot-context.js";

/** JSON payload of a successful `update`. */
export interface UpdateData {
  readonly action: "update";
  /** ID of the installed snapshot. */
  readonly snapshotId: string;
  /** True when this run published the snapshot; false when it already existed. */
  readonly created: boolean;
  /** True when `--activate` wrote a session pin. */
  readonly activated: boolean;
  /** Pin replaced by `--activate`, or null. */
  readonly previousSnapshotId: string | null;
  /** Session document written by `--activate`, or null. */
  readonly sessionFile: string | null;
}

/** Rendered outcome of a successful `update`. */
export interface UpdateOutcome {
  readonly data: UpdateData;
  readonly snapshotId: string;
  readonly human: string;
}

/** Options for `runUpdateCommand`; the binary supplies its version. */
export interface UpdateOptions {
  readonly toolVersion?: string;
}

function errorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) return null;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

/**
 * Validate the `--bundle` argument before any file content is read.
 *
 * The path itself is untrusted argv: a NUL byte is refused as a usage error,
 * a path that does not exist is exit 3 and an existing non-directory is
 * exit 2. The bundle root is resolved like any other root (home, store); the
 * entries below it are checked without following links.
 */
function bundleDirectory(argument: string): string {
  if (argument.includes("\0")) {
    throw new UsageError("USAGE_BUNDLE_INVALID", "the bundle path must not contain a NUL byte");
  }
  let stats;
  try {
    stats = statSync(argument);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new NotFoundError("NOT_FOUND_BUNDLE", "the bundle directory does not exist");
    }
    if (code === "ENAMETOOLONG") {
      throw new UsageError("USAGE_BUNDLE_INVALID", "the bundle path is too long");
    }
    throw new UnavailableError("BUNDLE_UNAVAILABLE", "the bundle path cannot be inspected");
  }
  if (!stats.isDirectory()) {
    throw new UsageError("USAGE_BUNDLE_INVALID", "--bundle must name a directory");
  }
  return argument;
}

const META_FIELDS = ["createdAt", "schemaVersion", "toolVersion"] as const;

function metaInvalid(message: string): never {
  throw new IntegrityError("SNAPSHOT_META_INVALID", message);
}

/** Strict, canonical validation of an optional bundle `meta.json`. */
function parseBundleMeta(text: string): SnapshotMetaInput {
  let parsed: unknown;
  try {
    parsed = parseJsonStrict(text, { maxDepth: SNAPSHOT_LIMITS.maxJsonDepth });
  } catch {
    metaInvalid("meta.json is not valid strict JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    metaInvalid("meta.json must be a JSON object");
  }
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length !== META_FIELDS.length || keys.some((key, index) => key !== META_FIELDS[index])) {
    metaInvalid("meta.json must have exactly createdAt, schemaVersion and toolVersion");
  }
  if (record["schemaVersion"] !== 1) metaInvalid("meta.json schemaVersion must be 1");
  const createdAt = record["createdAt"];
  const toolVersion = record["toolVersion"];
  if (typeof createdAt !== "string") metaInvalid("meta.json createdAt must be a string");
  if (toolVersion !== null && typeof toolVersion !== "string") {
    metaInvalid("meta.json toolVersion must be a string or null");
  }
  const meta = createSnapshotMeta({ createdAt, toolVersion });
  if (canonicalJson(meta) !== text) metaInvalid("meta.json is not canonical JSON");
  return Object.freeze({ createdAt: meta.createdAt, toolVersion: meta.toolVersion });
}

/** Read and validate the optional bundle metadata; null when absent. */
function readBundleMeta(directory: string): SnapshotMetaInput | null {
  let bytes: Uint8Array;
  try {
    bytes = readFileNoFollow(
      `${directory}/${SNAPSHOT_META_FILE}`,
      SNAPSHOT_LIMITS.maxManifestBytes,
    );
  } catch (error) {
    if (isFsSafeError(error) && (error.code === "NOT_FOUND" || error.details["reason"] === "ENOENT")) {
      return null;
    }
    throw new IntegrityError("SNAPSHOT_META_INVALID", "meta.json cannot be read");
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new IntegrityError("SNAPSHOT_META_INVALID", "meta.json is not valid UTF-8");
  }
  if (text.includes("\0")) {
    throw new IntegrityError("SNAPSHOT_META_INVALID", "meta.json contains a NUL byte");
  }
  return parseBundleMeta(text);
}

/**
 * Read one bundle unit for staging. The path is walked component by component
 * without following symlinks and the read is bounded; `stageSnapshot`
 * re-checks the byte length and SHA-256 against the verified manifest, so a
 * unit swapped between verification and staging is refused.
 */
function readBundleUnit(directory: string, unit: SnapshotUnit): Uint8Array {
  const absolute = inspectConfinedPath(directory, unit.path, "file");
  return readFileNoFollow(absolute, SNAPSHOT_LIMITS.maxUnitBytes);
}

function update(parsed: ParsedArgs, options: UpdateOptions): UpdateOutcome {
  if (parsed.positionals.length > 1) {
    throw new UsageError("USAGE_UNEXPECTED_ARGUMENT", "update accepts no positional arguments");
  }
  const bundleArgument = parsed.options.bundle;
  if (bundleArgument === null) {
    throw new UsageError(
      "USAGE_BUNDLE_REQUIRED",
      "update requires --bundle <path>; installing from the package is not available in this build",
    );
  }
  const bundlePath = bundleDirectory(bundleArgument);
  const config = resolveConfig({ overrides: configOverridesFor(parsed), cwd: process.cwd() });

  // Identity, exact entry set, every unit and the registry/lock/corpus
  // provenance are checked before anything is written to the store.
  const verification = verifySnapshot({ directory: bundlePath });
  const id = verification.id;
  if (parsed.options.snapshot !== null && parsed.options.snapshot !== id) {
    throw new UsageError("USAGE_SNAPSHOT_CONFLICT", "--snapshot disagrees with the bundle snapshot");
  }

  const meta = readBundleMeta(verification.directory);
  const toolVersion = options.toolVersion ?? "0.0.0";
  const staged = stageSnapshot({
    storeDir: config.snapshotStore,
    manifest: verification.manifest,
    readUnit: (unit) => readBundleUnit(verification.directory, unit),
    ...(meta === null ? { meta: { toolVersion } } : { meta }),
  });
  let committed: SnapshotCommitResult;
  try {
    committed = commitSnapshot(staged);
  } catch (error) {
    try {
      // A failed commit never published anything; remove its staging tree.
      discardStagedSnapshot(staged);
    } catch {
      // Best effort: the commit failure is the reported one.
    }
    throw error;
  }

  let session: ActivateSessionResult | null = null;
  if (parsed.options.activate) {
    session = activateSession({ config, snapshotId: id, toolVersion });
  }

  const data: UpdateData = Object.freeze({
    action: "update",
    snapshotId: id,
    created: committed.created,
    activated: session !== null,
    previousSnapshotId: session === null ? null : session.previousSnapshotId,
    sessionFile: session === null ? null : toPosixPath(session.sessionFile),
  });
  const lines = [`installed ${id} (${committed.created ? "created" : "already installed"})`];
  if (session === null) {
    lines.push("session unchanged (pass --activate to pin it)");
  } else {
    lines.push(`activated ${id}`);
    lines.push(`  session: ${data.sessionFile ?? ""}`);
    lines.push(`  previous: ${data.previousSnapshotId ?? "none"}`);
  }
  return Object.freeze({ data, snapshotId: id, human: `${lines.join("\n")}\n` });
}

/**
 * Run `update` for one parsed invocation. Every core or filesystem failure is
 * mapped to a `CliError` carrying the documented exit code; a missing bundle
 * is "not found" (3), while an unavailable store or session resource is 5.
 */
export function runUpdateCommand(parsed: ParsedArgs, options: UpdateOptions = {}): UpdateOutcome {
  try {
    return update(parsed, options);
  } catch (error) {
    throw mapUpdateError(error);
  }
}

/** Map a core or filesystem failure to the CLI error class of its code. */
export function mapUpdateError(error: unknown): unknown {
  if (error instanceof CliError) return error;
  if (isSnapshotError(error) && error.code === "SNAPSHOT_NOT_FOUND") {
    // The bundle disappeared between the path check and verification.
    return new NotFoundError("NOT_FOUND_BUNDLE", "the bundle directory does not exist");
  }
  return mapSnapshotError(error);
}
