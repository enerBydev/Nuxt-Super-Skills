/**
 * Session-pinned snapshot context shared by the CLI and the MCP server.
 *
 * This module owns the plumbing both read-only front ends need: it resolves
 * the configuration and the project session, opens exactly the snapshot the
 * session pins (never another one), fully verifies it, builds the
 * deterministic document catalogue and reads units with their hash and size
 * re-checked against the verified manifest. It also loads the registry and
 * lockfile stored inside the snapshot so provenance can be resolved without
 * trusting anything outside it.
 *
 * The catalogue is derived from the verified manifest: a unit of kind
 * `skill`, `reference` or `source` that is strict UTF-8 text becomes one
 * document. Public document IDs are corpus-relative POSIX paths: the
 * `content/` prefix of authored units is dropped, so a skill is
 * `skills/<name>/SKILL.md` and a locked upstream file keeps its
 * `sources/content/<source>/...` path. Registry and lockfile units are
 * plumbing, not knowledge, and binary units are not retrievable text; both are
 * excluded.
 *
 * The pin is read once per `open...` call. A host that opens the context at
 * startup and keeps it for its lifetime therefore never switches snapshots
 * per request; a `--snapshot` override that disagrees with the pin is refused
 * by `loadSession` instead of silently replacing it.
 */
import { parseSkill } from "./content.js";
import { resolveConfig } from "./config.js";
import type { ConfigOverrides, ResolvedConfig } from "./config.js";
import { assertPosixRelativePath, inspectConfinedPath, readFileNoFollow } from "./fs-safe.js";
import { sha256 } from "./hash.js";
import { parseLockfile, parseRegistry } from "./registry.js";
import type { SourceRegistryBundle } from "./registry.js";
import { loadSession } from "./session.js";
import type { Session } from "./session.js";
import {
  SNAPSHOT_LIMITS,
  resolveSnapshotDirectory,
  verifySnapshot,
} from "./snapshot.js";
import type { SnapshotManifest, SnapshotUnit } from "./snapshot.js";

/* ------------------------------------------------------------------ */
/* Error taxonomy                                                      */
/* ------------------------------------------------------------------ */

/** Every snapshot-context error code understood by this build. */
export const SNAPSHOT_CONTEXT_ERROR_CODES = Object.freeze([
  "SNAPSHOT_UNIT_ENCODING",
  "SNAPSHOT_UNIT_CHANGED",
  "SNAPSHOT_REGISTRY_MISSING",
  "SNAPSHOT_DOCUMENT_DUPLICATE",
  "SNAPSHOT_DOCUMENT_ID_INVALID",
] as const);

/** Union of the stable snapshot-context error codes. */
export type SnapshotContextErrorCode = (typeof SNAPSHOT_CONTEXT_ERROR_CODES)[number];

/** Primitive values allowed in error details. */
export type SnapshotContextErrorDetailValue = string | number;

/** Machine-readable error details. */
export type SnapshotContextErrorDetails = Readonly<
  Record<string, SnapshotContextErrorDetailValue>
>;

/** Optional location and details attached to a snapshot-context error. */
export interface SnapshotContextErrorContext {
  /** Snapshot-relative POSIX path, never an absolute filesystem path. */
  readonly path?: string | null;
  /** Field involved, when applicable. */
  readonly field?: string | null;
  readonly details?: SnapshotContextErrorDetails;
}

/**
 * Typed error raised for a snapshot unit that changed after verification, a
 * malformed catalogue entry or an invalid document ID.
 *
 * Consumers match on `code`, never on the message. Messages carry only
 * snapshot-relative POSIX paths and IDs.
 */
export class SnapshotContextError extends Error {
  readonly code: SnapshotContextErrorCode;
  readonly path: string | null;
  readonly field: string | null;
  readonly details: SnapshotContextErrorDetails;

  constructor(
    code: SnapshotContextErrorCode,
    message: string,
    context: SnapshotContextErrorContext = {},
  ) {
    const path = context.path ?? null;
    super(path === null ? `${code}: ${message}` : `${code} at ${path}: ${message}`);
    this.name = "SnapshotContextError";
    this.code = code;
    this.path = path;
    this.field = context.field ?? null;
    this.details = Object.freeze({ ...(context.details ?? {}) });
  }
}

/** Narrow an unknown value to a `SnapshotContextError`. */
export function isSnapshotContextError(value: unknown): value is SnapshotContextError {
  return value instanceof SnapshotContextError;
}

/* ------------------------------------------------------------------ */
/* Domain types                                                        */
/* ------------------------------------------------------------------ */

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
export interface PinnedSnapshot {
  readonly config: ResolvedConfig;
  readonly session: Session;
  readonly snapshotId: string;
  /** Real path of the verified snapshot directory. */
  readonly directory: string;
  readonly manifest: SnapshotManifest;
}

/** Verified view of the pinned snapshot plus its document catalogue. */
export interface SnapshotContext extends PinnedSnapshot, SnapshotCatalogue {}

/**
 * Retrievable documents of one verified snapshot directory, sorted by ID
 * (UTF-16 code unit order), with a reader that re-checks each unit against
 * the verified manifest.
 *
 * It is the catalogue half of `openSnapshotContext` without a session or a
 * configuration: the evaluation harness and the benchmark build a snapshot
 * themselves and must index exactly the documents the CLI and the MCP server
 * would serve.
 */
export interface SnapshotCatalogue {
  /** Retrievable documents sorted by ID (UTF-16 code unit order). */
  readonly documents: readonly SnapshotDocument[];
  readonly byId: ReadonlyMap<string, SnapshotDocument>;
  /** Read one catalogued document; hash and byte length are re-checked. */
  readText(document: SnapshotDocument): string;
}

/** Options for `openPinnedSnapshot` and `openSnapshotContext`. */
export interface OpenSnapshotOptions {
  /** Global `--home`, `--config` and `--snapshot` equivalents. */
  readonly overrides?: ConfigOverrides;
  /** Directory project configuration is resolved from; defaults to `process.cwd()`. */
  readonly cwd?: string;
}

/** A validated document or chunk ID. */
export interface ParsedSnapshotDocumentId {
  readonly raw: string;
  readonly documentId: string;
  /** Canonical chunk ID, or null when the argument names a document. */
  readonly chunkId: string | null;
  readonly ordinal: number | null;
}

/** Longest accepted document or chunk ID: the path limit plus `#` and an ordinal. */
export const SNAPSHOT_DOCUMENT_ID_MAX_LENGTH = 512 + 1 + 16;

/* ------------------------------------------------------------------ */
/* Catalogue                                                           */
/* ------------------------------------------------------------------ */

/** Prefix of authored units inside a snapshot. */
const CONTENT_PREFIX = "content/";

/** Registry and lockfile unit paths inside a snapshot (API section 10.2). */
const REGISTRY_UNIT = "sources/registry.toml";
const LOCK_UNIT = "sources/registry.lock.json";

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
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
    throw new SnapshotContextError("SNAPSHOT_UNIT_ENCODING", "snapshot unit is not valid UTF-8", {
      path,
    });
  }
  if (text.includes("\0")) {
    throw new SnapshotContextError("SNAPSHOT_UNIT_ENCODING", "snapshot unit contains a NUL byte", {
      path,
    });
  }
  return text;
}

/**
 * Read one verified unit as text and re-check its hash and size against the
 * manifest, so a unit swapped after verification is refused instead of
 * served. The path is confined to the snapshot root and opened without
 * following symbolic links.
 */
export function readUnitText(directory: string, unit: SnapshotUnit): string {
  const absolute = inspectConfinedPath(directory, unit.path, "file");
  const bytes: Uint8Array = readFileNoFollow(absolute, SNAPSHOT_LIMITS.maxUnitBytes);
  if (bytes.byteLength !== unit.bytes || sha256(bytes) !== unit.sha256) {
    throw new SnapshotContextError(
      "SNAPSHOT_UNIT_CHANGED",
      "snapshot unit changed after verification",
      { path: unit.path },
    );
  }
  return decodeUnitText(bytes, unit.path);
}

/** The manifest unit a catalogued document was derived from. */
function unitOfDocument(document: SnapshotDocument): SnapshotUnit {
  return {
    path: document.unitPath,
    kind: document.kind,
    sha256: document.sha256,
    bytes: document.bytes,
    text: true,
    sourceIds: document.sourceIds,
    license: document.licence,
  };
}

/** Read one catalogued document as text. */
export function readDocumentText(context: SnapshotContext, document: SnapshotDocument): string {
  return readUnitText(context.directory, unitOfDocument(document));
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
    throw new SnapshotContextError(
      "SNAPSHOT_REGISTRY_MISSING",
      "the snapshot has no registry or lockfile unit",
    );
  }
  const registry = parseRegistry(readUnitText(context.directory, registryUnit));
  const lock = parseLockfile(readUnitText(context.directory, lockUnit), registry);
  return Object.freeze({ registry, lock });
}

/* ------------------------------------------------------------------ */
/* Opening the pinned snapshot                                        */
/* ------------------------------------------------------------------ */

/**
 * Resolve the session pin and open exactly that snapshot.
 *
 * A missing session or snapshot is a `SESSION_NOT_FOUND` /
 * `SNAPSHOT_NOT_FOUND` error, a corrupt session or snapshot is its own typed
 * error, and a `--snapshot` override that disagrees with the pin is refused by
 * `loadSession` (never silently switched).
 */
export function openPinnedSnapshot(options: OpenSnapshotOptions = {}): PinnedSnapshot {
  const config = resolveConfig({
    ...(options.overrides === undefined ? {} : { overrides: options.overrides }),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
  });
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
 * Build the deterministic document catalogue of one verified snapshot.
 *
 * The directory and manifest are trusted only because the caller verified
 * them (`verifySnapshot`); every read still re-checks the unit hash and byte
 * length against the manifest.
 */
export function catalogueSnapshot(directory: string, manifest: SnapshotManifest): SnapshotCatalogue {
  if (typeof directory !== "string" || directory.length === 0) {
    throw new TypeError("catalogueSnapshot directory must be a non-empty string");
  }
  if (typeof manifest !== "object" || manifest === null || !Array.isArray(manifest.units)) {
    throw new TypeError("catalogueSnapshot manifest must be a verified snapshot manifest");
  }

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
        skill:
          kind === "skill"
            ? (skillNames.get(unit.path) ?? null)
            : kind === "reference"
              ? referenceSkill(id)
              : null,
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
      throw new SnapshotContextError(
        "SNAPSHOT_DOCUMENT_DUPLICATE",
        `two snapshot units share the ID ${JSON.stringify(document.id)}`,
        { path: document.unitPath },
      );
    }
    byId.set(document.id, document);
  }

  return Object.freeze({
    documents: Object.freeze(documents),
    byId,
    readText(document: SnapshotDocument): string {
      return readUnitText(directory, unitOfDocument(document));
    },
  });
}

/**
 * Open the pinned snapshot and build its deterministic document catalogue.
 */
export function openSnapshotContext(options: OpenSnapshotOptions = {}): SnapshotContext {
  const pinned = openPinnedSnapshot(options);
  const catalogue = catalogueSnapshot(pinned.directory, pinned.manifest);
  return Object.freeze({ ...pinned, ...catalogue });
}

/* ------------------------------------------------------------------ */
/* Document and chunk IDs                                              */
/* ------------------------------------------------------------------ */

const CHUNK_ORDINAL = /^(?:0|[1-9][0-9]*)$/;

function invalidDocumentId(raw: string, reason: string): never {
  throw new SnapshotContextError(
    "SNAPSHOT_DOCUMENT_ID_INVALID",
    `invalid document or chunk ID ${JSON.stringify(raw)}: ${reason}`,
    { field: "id" },
  );
}

/**
 * Parse and validate a document or chunk ID.
 *
 * The document part follows the snapshot path grammar (relative POSIX, safe
 * ASCII segments, at most 512 characters); the ordinal is canonical decimal
 * without a sign or leading zeros and must fit a safe integer.
 */
export function parseSnapshotDocumentId(raw: string): ParsedSnapshotDocumentId {
  if (typeof raw !== "string" || raw.length === 0) invalidDocumentId(String(raw), "it is empty");
  if (raw.length > SNAPSHOT_DOCUMENT_ID_MAX_LENGTH) {
    invalidDocumentId(raw, `it exceeds ${SNAPSHOT_DOCUMENT_ID_MAX_LENGTH} characters`);
  }
  const hash = raw.indexOf("#");
  const documentPart = hash === -1 ? raw : raw.slice(0, hash);
  const ordinalText = hash === -1 ? null : raw.slice(hash + 1);
  if (ordinalText !== null && ordinalText.includes("#")) {
    invalidDocumentId(raw, "it contains more than one '#'");
  }
  if (ordinalText !== null && !CHUNK_ORDINAL.test(ordinalText)) {
    invalidDocumentId(
      raw,
      "the chunk ordinal must be a non-negative decimal integer without leading zeros",
    );
  }
  const ordinal = ordinalText === null ? null : Number(ordinalText);
  if (ordinal !== null && !Number.isSafeInteger(ordinal)) {
    invalidDocumentId(raw, "the chunk ordinal is too large");
  }
  try {
    assertPosixRelativePath(documentPart, { allowHiddenSegments: true, maxLength: 512 });
  } catch {
    invalidDocumentId(raw, "the document part is not a relative POSIX snapshot path");
  }
  return Object.freeze({
    raw,
    documentId: documentPart,
    chunkId: ordinal === null ? null : `${documentPart}#${ordinal}`,
    ordinal,
  });
}
