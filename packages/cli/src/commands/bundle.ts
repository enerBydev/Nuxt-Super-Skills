/**
 * Shared local-bundle handling for `init` and `update`.
 *
 * A bundle is one snapshot directory tree (manifest, optional meta, units,
 * sources registry/lock/content). It is untrusted input: every path, unit,
 * hash and provenance pin is validated by `verifySnapshot` before anything
 * is written, and `stageSnapshot` re-reads and re-hashes each unit while
 * installing it. The snapshot store commit is atomic, so no partial snapshot
 * ever appears under a final ID.
 */
import { statSync } from "node:fs";
import { TextDecoder } from "node:util";
import {
  SNAPSHOT_LIMITS,
  SNAPSHOT_META_FILE,
  canonicalJson,
  commitSnapshot,
  createSnapshotMeta,
  discardStagedSnapshot,
  inspectConfinedPath,
  isFsSafeError,
  parseJsonStrict,
  readFileNoFollow,
  stageSnapshot,
  verifySnapshot,
  type SnapshotMetaInput,
  type SnapshotUnit,
} from "@nuxt-skills/core";
import { IntegrityError, NotFoundError, UnavailableError, UsageError } from "../exit-codes.js";

/** Options for installing one verified bundle into the snapshot store. */
export interface BundleInstallOptions {
  readonly bundlePath: string;
  readonly snapshotStore: string;
  readonly toolVersion: string;
  /** When set, the verified bundle ID must equal it (`--snapshot`). */
  readonly expectedId?: string | null;
}

/** Result of a bundle installation. */
export interface BundleInstallResult {
  readonly id: string;
  readonly created: boolean;
  readonly directory: string;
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
 * exit 2.
 */
export function bundleDirectory(argument: string): string {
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
  if (toolVersion !== null && typeof toolVersion !== "string") metaInvalid("meta.json toolVersion must be a string or null");
  const meta = createSnapshotMeta({ createdAt, toolVersion });
  if (canonicalJson(meta) !== text) metaInvalid("meta.json is not canonical JSON");
  return Object.freeze({ createdAt: meta.createdAt, toolVersion: meta.toolVersion });
}

/** Read and validate the optional bundle metadata; null when absent. */
function readBundleMeta(directory: string): SnapshotMetaInput | null {
  let bytes: Uint8Array;
  try {
    bytes = readFileNoFollow(`${directory}/${SNAPSHOT_META_FILE}`, SNAPSHOT_LIMITS.maxManifestBytes);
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
 * re-checks the byte length and SHA-256 against the verified manifest.
 */
function readBundleUnit(directory: string, unit: SnapshotUnit): Uint8Array {
  const absolute = inspectConfinedPath(directory, unit.path, "file");
  return readFileNoFollow(absolute, SNAPSHOT_LIMITS.maxUnitBytes);
}

/**
 * Verify a bundle and install it into the store.
 *
 * `expectedId` is checked against the verified ID before staging, so a
 * `--snapshot` conflict writes nothing. An already-installed valid snapshot
 * is reused; an invalid directory under the same ID is never overwritten.
 */
export function installBundle(options: BundleInstallOptions): BundleInstallResult {
  const verification = verifySnapshot({ directory: options.bundlePath });
  const expectedId = options.expectedId ?? null;
  if (expectedId !== null && expectedId !== verification.id) {
    throw new UsageError("USAGE_SNAPSHOT_CONFLICT", "--snapshot disagrees with the bundle snapshot");
  }
  const meta = readBundleMeta(verification.directory);
  const staged = stageSnapshot({
    storeDir: options.snapshotStore,
    manifest: verification.manifest,
    readUnit: (unit) => readBundleUnit(verification.directory, unit),
    ...(meta === null ? { meta: { toolVersion: options.toolVersion } } : { meta }),
  });
  try {
    const committed = commitSnapshot(staged);
    return Object.freeze({ id: committed.id, created: committed.created, directory: committed.directory });
  } catch (error) {
    try {
      // A failed commit never published anything; remove its staging tree.
      discardStagedSnapshot(staged);
    } catch {
      // Best effort: the commit failure is the reported one.
    }
    throw error;
  }
}
