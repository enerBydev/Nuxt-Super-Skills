/**
 * `source`: show the provenance record of one source and the units derived
 * from it in the session-pinned snapshot.
 *
 * Contract (docs/public/API.md §4.5):
 *
 * - the argument is one source ID: a lowercase slug of at most
 *   `PROVENANCE_LIMITS.maxIdLength` characters;
 * - the record is resolved by the core from the snapshot's own registry and
 *   its manifest source pins, so it is exactly the pinned declaration: title,
 *   URL, version, commit, licence, retrieval date and content hash;
 * - the derived units are the manifest units attributed to the source, sorted
 *   by path, with their kind, byte length, hash and text flag;
 * - an unknown (well-formed) source is exit 3 and the message carries the
 *   offending ID; a malformed ID is exit 2. The core maps an unknown source
 *   to exit 4, so this command deliberately re-maps that one code to the CLI
 *   contract's "unknown source" class.
 */
import {
  PROVENANCE_LIMITS,
  formatSourceCitation,
  isProvenanceError,
  resolveSource,
  type SnapshotUnitKind,
  type SourceProvenance,
} from "@nuxt-skills/core";
import { quoteForDisplay, type ParsedArgs } from "../args.js";
import { CliError, IntegrityError, NotFoundError, UsageError } from "../exit-codes.js";
import {
  loadSnapshotRegistry,
  mapSnapshotError,
  openSnapshotContext,
  type SnapshotContext,
} from "./snapshot-context.js";

/** One manifest unit attributed to the source. */
export interface SourceUnitItem {
  /** POSIX path relative to the snapshot root. */
  readonly path: string;
  readonly kind: SnapshotUnitKind;
  readonly bytes: number;
  readonly sha256: string;
  /** True when the stored bytes are strict UTF-8 text without NUL. */
  readonly text: boolean;
}

/** JSON payload of a successful `source`. */
export interface SourceData {
  /** Canonical eight-field provenance record. */
  readonly provenance: SourceProvenance;
  /** Canonical one-line citation of the record. */
  readonly citation: string;
  /** Units derived from the source in the pinned snapshot, sorted by path. */
  readonly units: readonly SourceUnitItem[];
}

/** Rendered outcome of a successful `source`. */
export interface SourceOutcome {
  readonly data: SourceData;
  readonly snapshotId: string;
  readonly human: string;
}

const SOURCE_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * Validate one source ID argument against the documented grammar.
 *
 * The core re-validates it during resolution; this check only lets a malformed
 * argument fail with exit 2 before any file is opened.
 */
export function parseSourceId(raw: string): string {
  if (
    raw.length === 0 ||
    raw.length > PROVENANCE_LIMITS.maxIdLength ||
    !SOURCE_ID_PATTERN.test(raw)
  ) {
    throw new UsageError(
      "USAGE_SOURCE_ID_INVALID",
      `invalid source ID ${quoteForDisplay(raw)}: it must be a lowercase slug of at most ${PROVENANCE_LIMITS.maxIdLength} characters`,
    );
  }
  return raw;
}

function sourceUnits(context: SnapshotContext, sourceId: string): readonly SourceUnitItem[] {
  const units: SourceUnitItem[] = [];
  for (const unit of context.manifest.units) {
    if (!unit.sourceIds.includes(sourceId)) continue;
    units.push(
      Object.freeze({
        path: unit.path,
        kind: unit.kind,
        bytes: unit.bytes,
        sha256: unit.sha256,
        text: unit.text,
      }),
    );
  }
  units.sort((left, right) => compareStrings(left.path, right.path));
  return Object.freeze(units);
}

function renderSource(data: SourceData): string {
  const record = data.provenance;
  const lines = [
    record.id,
    `title: ${record.title}`,
    `url: ${record.url}`,
    `version: ${record.version}`,
    `commit: ${record.commit ?? "none"}`,
    `licence: ${record.licence}`,
    `retrieved: ${record.retrievedAt}`,
    `content: sha256:${record.contentSha256}`,
    `citation: ${data.citation}`,
    `units (${data.units.length}):`,
  ];
  for (const unit of data.units) {
    lines.push(`  ${unit.path}  ${unit.bytes} bytes  ${unit.text ? "text" : "binary"}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Run `source` for one parsed invocation. */
export function runSourceCommand(parsed: ParsedArgs): SourceOutcome {
  try {
    if (parsed.positionals.length < 2) {
      throw new UsageError("USAGE_SOURCE_ID_REQUIRED", "source requires a source ID");
    }
    if (parsed.positionals.length > 2) {
      throw new UsageError("USAGE_UNEXPECTED_ARGUMENT", "source accepts exactly one ID");
    }
    const id = parseSourceId(parsed.positionals[1] ?? "");
    const context = openSnapshotContext(parsed);
    const bundle = loadSnapshotRegistry(context);

    let provenance: SourceProvenance;
    try {
      provenance = resolveSource(id, { registry: bundle.registry, pins: context.manifest.sources });
    } catch (error) {
      if (isProvenanceError(error) && error.code === "PROVENANCE_SOURCE_UNKNOWN") {
        throw new NotFoundError("NOT_FOUND_SOURCE", `unknown source: ${quoteForDisplay(id)}`);
      }
      throw error;
    }
    const data: SourceData = Object.freeze({
      provenance,
      citation: formatSourceCitation(provenance),
      units: sourceUnits(context, id),
    });
    return Object.freeze({
      data,
      snapshotId: context.snapshotId,
      human: renderSource(data),
    });
  } catch (error) {
    throw mapSourceError(error);
  }
}

/** Map a core or filesystem failure to the CLI error class of its code. */
export function mapSourceError(error: unknown): unknown {
  if (error instanceof CliError) return error;
  if (isProvenanceError(error)) {
    switch (error.code) {
      case "PROVENANCE_INPUT_INVALID":
      case "PROVENANCE_CONTENT_INVALID":
      case "PROVENANCE_CONTENT_TOO_LARGE":
        return new UsageError(error.code, error.message);
      case "PROVENANCE_SOURCE_UNKNOWN":
        return new NotFoundError("NOT_FOUND_SOURCE", `unknown source: ${quoteForDisplay(String(error.details["id"] ?? ""))}`);
      default:
        return new IntegrityError(error.code, error.message);
    }
  }
  return mapSnapshotError(error);
}
