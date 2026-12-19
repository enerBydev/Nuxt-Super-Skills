/**
 * Shared plumbing for the snapshot-backed read commands (`list`, `get`,
 * `search`, `source`).
 *
 * The context itself - resolving the session pin, opening exactly the pinned
 * snapshot, verifying it, cataloguing its documents, reading units with hash
 * and size re-validation and loading its registry - lives in
 * `@nuxt-skills/core` (`snapshot-context`) so the MCP server uses the same
 * code. This module only adds the CLI layer: turn parsed global flags into
 * configuration overrides, map core failures to the CLI error classes so the
 * exit-code table stays the only source of numeric codes, and validate
 * filter flags.
 */
import {
  hasControlCharacter,
  isConfigError,
  isContentError,
  isFsSafeError,
  isIndexError,
  isJsonError,
  isPackError,
  isProvenanceError,
  isQueryError,
  isRankingError,
  isRegistryError,
  isSessionError,
  isSnapshotContextError,
  isSnapshotError,
  openPinnedSnapshot as openCorePinnedSnapshot,
  openSnapshotContext as openCoreSnapshotContext,
  provenanceExitCode,
  sessionExitCode,
  type ConfigOverrides,
  type PinnedSnapshot,
  type SnapshotContext,
} from "@nuxt-skills/core";
import { isUnsafeDisplayCodePoint, type ParsedArgs } from "../args.js";
import {
  CliError,
  IntegrityError,
  InternalError,
  UnavailableError,
  UsageError,
} from "../exit-codes.js";

export {
  documentIdOf,
  loadSnapshotRegistry,
  readDocumentText,
  readUnitText,
} from "@nuxt-skills/core";
export type {
  PinnedSnapshot,
  SnapshotContext,
  SnapshotDocument,
  SnapshotDocumentKind,
} from "@nuxt-skills/core";

/** Resolve the global `--home`, `--config` and `--snapshot` flags into core overrides. */
export function configOverridesFor(parsed: ParsedArgs): ConfigOverrides {
  const overrides: { home?: string; config?: string; snapshot?: string } = {};
  if (parsed.options.home !== null) overrides.home = parsed.options.home;
  if (parsed.options.config !== null) overrides.config = parsed.options.config;
  if (parsed.options.snapshot !== null) overrides.snapshot = parsed.options.snapshot;
  return overrides;
}

/**
 * Resolve the session pin and open exactly that snapshot.
 *
 * A missing session or snapshot is exit 5, a corrupt session or snapshot is
 * exit 4 and a `--snapshot` that disagrees with the pin is refused by
 * `loadSession` (never silently switched).
 */
export function openPinnedSnapshot(parsed: ParsedArgs): PinnedSnapshot {
  return openCorePinnedSnapshot({ overrides: configOverridesFor(parsed), cwd: process.cwd() });
}

/** Open the pinned snapshot and build its deterministic document catalogue. */
export function openSnapshotContext(parsed: ParsedArgs): SnapshotContext {
  return openCoreSnapshotContext({ overrides: configOverridesFor(parsed), cwd: process.cwd() });
}

/** Narrow a core or filesystem failure to the CLI error class of its code. */
export function mapSnapshotError(error: unknown): unknown {
  if (error instanceof CliError) return error;
  if (isSnapshotContextError(error)) {
    if (error.code === "SNAPSHOT_DOCUMENT_DUPLICATE" || error.code === "SNAPSHOT_DOCUMENT_ID_INVALID") {
      return error.code === "SNAPSHOT_DOCUMENT_ID_INVALID"
        ? new UsageError(error.code, error.message)
        : new InternalError(error.code, error.message);
    }
    return new IntegrityError(error.code, error.message);
  }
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
    if (error.code === "SNAPSHOT_WRITE_FAILED") return new InternalError(error.code, error.message);
    return new IntegrityError(error.code, error.message);
  }
  if (isQueryError(error)) return new UsageError(error.code, error.message);
  if (isProvenanceError(error)) {
    switch (provenanceExitCode(error)) {
      case 2:
        return new UsageError(error.code, error.message);
      case 4:
        return new IntegrityError(error.code, error.message);
      default:
        return new InternalError(error.code, error.message);
    }
  }
  if (isRankingError(error)) {
    if (error.code === "RANKING_INPUT_INVALID") return new UsageError(error.code, error.message);
    return new InternalError(error.code, error.message);
  }
  if (isPackError(error)) {
    if (error.code === "PACK_BUDGET_INVALID" || error.code === "PACK_INPUT_INVALID") {
      return new UsageError(error.code, error.message);
    }
    return new InternalError(error.code, error.message);
  }
  if (isIndexError(error)) return new UsageError(error.code, error.message);
  if (isRegistryError(error)) return new IntegrityError(error.code, error.message);
  if (isContentError(error)) return new IntegrityError(error.code, error.message);
  if (isJsonError(error)) return new IntegrityError(error.code, error.message);
  if (isFsSafeError(error)) return new IntegrityError(error.code, error.message);
  return error;
}

/** Reject a filter value the ranking layer would refuse, as a usage error. */
export function requireFilter(value: string | null, field: string): string | null {
  if (value === null) return null;
  let unsafe = false;
  for (const character of value) {
    if (isUnsafeDisplayCodePoint(character.codePointAt(0) ?? 0)) unsafe = true;
  }
  if (
    value.length === 0 ||
    value.length > 512 ||
    value.trim() !== value ||
    hasControlCharacter(value) ||
    unsafe
  ) {
    throw new UsageError(
      "USAGE_INVALID_FILTER",
      `--${field} must be a non-empty label of 1-512 printable characters`,
    );
  }
  return value;
}
