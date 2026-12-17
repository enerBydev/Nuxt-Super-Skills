/**
 * Shared plumbing for the snapshot-backed read commands (`list`, `get`,
 * `search`).
 *
 * It resolves the configuration and the project session, opens exactly the
 * snapshot the session pins (never another one), fully verifies it, and builds
 * the deterministic document catalogue the commands render. It also maps core
 * failures onto the CLI error classes so the exit-code table stays the only
 * source of numeric codes.
 *
 * The catalogue is derived from the verified manifest: a unit of kind
 * `skill`, `reference` or `source` that is strict UTF-8 text becomes one
 * document. Public document IDs are corpus-relative POSIX paths: the
 * `content/` prefix of authored units is dropped, so a skill is
 * `skills/<name>/SKILL.md` and a locked upstream file keeps its
 * `sources/content/<source>/...` path. Registry and lockfile units are
 * plumbing, not knowledge, and binary units are not retrievable text; both are
 * excluded.
 */
import {
  SNAPSHOT_LIMITS,
  hasControlCharacter,
  inspectConfinedPath,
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
  isSnapshotError,
  loadSession,
  parseLockfile,
  parseRegistry,
  parseSkill,
  provenanceExitCode,
  readFileNoFollow,
  resolveConfig,
  resolveSnapshotDirectory,
  sessionExitCode,
  sha256,
  verifySnapshot,
  type ConfigOverrides,
  type ResolvedConfig,
  type Session,
  type SnapshotManifest,
  type SnapshotUnit,
  type SourceRegistryBundle,
} from "@nuxt-skills/core";
import { isUnsafeDisplayCodePoint, quoteForDisplay, type ParsedArgs } from "../args.js";
import {
  CliError,
  IntegrityError,
  InternalError,
  UnavailableError,
  UsageError,
} from "../exit-codes.js";

/** Kind of a retrievable snapshot document. */
export type SnapshotDocumentKind = "skill" | "reference" | "source";

/** One retrievable text unit of the pinned snapshot. */
export interface SnapshotDocument {
  /** Public document ID: corpus-relative POSIX path. */
  readonly id: string;
  /** Path of the unit inside the snapshot directory. */
  readonly unitPath: string;
  readonly kind: SnapshotDocumentKind;
  /** Owning skill name, or null for upstream source excerpts. */
  readonly skill: string | null;
  /** Source IDs backing the unit, sorted and unique. */
  readonly sourceIds: readonly string[];
  /** Redistributed licence recorded in the manifest, or null. */
  readonly licence: string | null;
  /** SHA-256 of the exact stored bytes. */
  readonly sha256: string;
  /** Exact stored byte length. */
  readonly bytes: number;
}

/** Verified view of the snapshot pinned by the project session. */
export interface SnapshotContext {
  readonly config: ResolvedConfig;
  readonly session: Session;
  readonly snapshotId: string;
  /** Real path of the verified snapshot directory. */
  readonly directory: string;
  readonly manifest: SnapshotManifest;
  /** Retrievable documents sorted by ID (UTF-16 code unit order). */
  readonly documents: readonly SnapshotDocument[];
  readonly byId: ReadonlyMap<string, SnapshotDocument>;
}

/** Prefix of authored units inside a snapshot. */
const CONTENT_PREFIX = "content/";

/** Registry and lockfile unit paths inside a snapshot (API §10.2). */
const REGISTRY_UNIT = "sources/registry.toml";
const LOCK_UNIT = "sources/registry.lock.json";

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** Resolve the global `--home`, `--config` and `--snapshot` flags into core overrides. */
export function configOverridesFor(parsed: ParsedArgs): ConfigOverrides {
  const overrides: { home?: string; config?: string; snapshot?: string } = {};
  if (parsed.options.home !== null) overrides.home = parsed.options.home;
  if (parsed.options.config !== null) overrides.config = parsed.options.config;
  if (parsed.options.snapshot !== null) overrides.snapshot = parsed.options.snapshot;
  return overrides;
}

/** Public ID of a unit: drop the snapshot's `content/` prefix when present. */
export function documentIdOf(unitPath: string): string {
  return unitPath.startsWith(CONTENT_PREFIX) ? unitPath.slice(CONTENT_PREFIX.length) : unitPath;
}

/** Skill directory of a reference ID (`references/<domain>/<topic>.md`). */
function referenceSkill(id: string): string | null {
  const segments = id.split("/");
  return segments[0] === "references" && segments.length >= 2 ? (segments[1] ?? null) : null;
}

function unitKind(unit: SnapshotUnit): SnapshotDocumentKind | null {
  if (unit.kind === "skill" || unit.kind === "reference" || unit.kind === "source") return unit.kind;
  return null;
}

function decodeUnitText(bytes: Uint8Array, path: string): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new IntegrityError(
      "SNAPSHOT_UNIT_ENCODING",
      `snapshot unit is not valid UTF-8: ${quoteForDisplay(path)}`,
    );
  }
  if (text.includes("\0")) {
    throw new IntegrityError(
      "SNAPSHOT_UNIT_ENCODING",
      `snapshot unit contains a NUL byte: ${quoteForDisplay(path)}`,
    );
  }
  return text;
}

/**
 * Read one verified unit as text and re-check its hash and size against the
 * manifest, so a unit swapped after verification is refused instead of served.
 */
export function readUnitText(directory: string, unit: SnapshotUnit): string {
  const absolute = inspectConfinedPath(directory, unit.path, "file");
  let bytes: Uint8Array;
  try {
    bytes = readFileNoFollow(absolute, SNAPSHOT_LIMITS.maxUnitBytes);
  } catch (error) {
    throw mapSnapshotError(error);
  }
  if (bytes.byteLength !== unit.bytes || sha256(bytes) !== unit.sha256) {
    throw new IntegrityError(
      "SNAPSHOT_UNIT_CHANGED",
      `snapshot unit changed after verification: ${quoteForDisplay(unit.path)}`,
    );
  }
  return decodeUnitText(bytes, unit.path);
}

/** Read one catalogued document as text. */
export function readDocumentText(context: SnapshotContext, document: SnapshotDocument): string {
  const unit: SnapshotUnit = {
    path: document.unitPath,
    kind: document.kind,
    sha256: document.sha256,
    bytes: document.bytes,
    text: true,
    sourceIds: document.sourceIds,
    license: document.licence,
  };
  return readUnitText(context.directory, unit);
}

/**
 * Registry and lockfile of the pinned snapshot, parsed from its own units.
 *
 * Both units are read through `readUnitText`, which re-checks their byte
 * length and SHA-256 against the already verified manifest: a registry or
 * lockfile swapped after verification is refused instead of trusted.
 */
export function loadSnapshotRegistry(context: SnapshotContext): SourceRegistryBundle {
  const registryUnit = context.manifest.units.find((unit) => unit.path === REGISTRY_UNIT);
  const lockUnit = context.manifest.units.find((unit) => unit.path === LOCK_UNIT);
  if (registryUnit === undefined || lockUnit === undefined) {
    throw new IntegrityError(
      "SNAPSHOT_REGISTRY_MISSING",
      "the snapshot has no registry or lockfile unit",
    );
  }
  const registry = parseRegistry(readUnitText(context.directory, registryUnit));
  const lock = parseLockfile(readUnitText(context.directory, lockUnit), registry);
  return Object.freeze({ registry, lock });
}

/** Verified view of the snapshot pinned by the project session, without the catalogue. */
export interface PinnedSnapshot {
  readonly config: ResolvedConfig;
  readonly session: Session;
  readonly snapshotId: string;
  /** Real path of the verified snapshot directory. */
  readonly directory: string;
  readonly manifest: SnapshotManifest;
}

/**
 * Resolve the session pin and open exactly that snapshot.
 *
 * A missing session or snapshot is exit 5, a corrupt session or snapshot is
 * exit 4 and a `--snapshot` that disagrees with the pin is refused by
 * `loadSession` (never silently switched).
 */
export function openPinnedSnapshot(parsed: ParsedArgs): PinnedSnapshot {
  const config = resolveConfig({ overrides: configOverridesFor(parsed), cwd: process.cwd() });
  const session = loadSession(config);
  const directory = resolveSnapshotDirectory(config.snapshotStore, session.snapshotId);
  const verification = verifySnapshot({ directory, expectedId: session.snapshotId });
  return Object.freeze({
    config,
    session,
    snapshotId: session.snapshotId,
    directory: verification.directory,
    manifest: verification.manifest,
  });
}

/**
 * Open the pinned snapshot and build its deterministic document catalogue.
 * The verification itself lives in `openPinnedSnapshot`, shared with `verify`.
 */
export function openSnapshotContext(parsed: ParsedArgs): SnapshotContext {
  const { config, session, snapshotId, directory, manifest } = openPinnedSnapshot(parsed);

  const skillNames = new Map<string, string>();
  for (const unit of manifest.units) {
    if (unit.kind !== "skill" || !unit.text) continue;
    const text = readUnitText(directory, unit);
    skillNames.set(unit.path, parseSkill(text, documentIdOf(unit.path)).name);
  }

  const documents: SnapshotDocument[] = [];
  for (const unit of manifest.units) {
    const kind = unitKind(unit);
    if (kind === null || !unit.text) continue;
    const id = documentIdOf(unit.path);
    documents.push(
      Object.freeze({
        id,
        unitPath: unit.path,
        kind,
        skill: kind === "skill" ? (skillNames.get(unit.path) ?? null) : kind === "reference" ? referenceSkill(id) : null,
        sourceIds: unit.sourceIds,
        licence: unit.license,
        sha256: unit.sha256,
        bytes: unit.bytes,
      }),
    );
  }
  documents.sort((left, right) => compareStrings(left.id, right.id));
  const byId = new Map<string, SnapshotDocument>();
  for (const document of documents) {
    if (byId.has(document.id)) {
      throw new InternalError(
        "SNAPSHOT_DOCUMENT_DUPLICATE",
        `two snapshot units share the ID ${quoteForDisplay(document.id)}`,
      );
    }
    byId.set(document.id, document);
  }

  return Object.freeze({
    config,
    session,
    snapshotId,
    directory,
    manifest,
    documents: Object.freeze(documents),
    byId,
  });
}

/** Narrow a core or filesystem failure to the CLI error class of its code. */
export function mapSnapshotError(error: unknown): unknown {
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
