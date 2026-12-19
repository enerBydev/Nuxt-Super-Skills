/**
 * `get`: return one document or chunk of the session-pinned snapshot.
 *
 * Contract (docs/public/API.md §4.4):
 *
 * - the ID is a document ID (`skills/<name>/SKILL.md`,
 *   `references/<domain>/<topic>.md`, `sources/content/<source>/...`) or a
 *   chunk ID `<document-id>#<ordinal>`;
 * - until the core exposes heading-aware chunking, every document is one
 *   chunk with ordinal 0;
 * - a well-formed but unknown document or chunk is exit 3 and the message
 *   carries the offending ID; a malformed ID is exit 2 with a stable code;
 * - the content carries its provenance citations and licence, and is read
 *   only from the pinned snapshot.
 */
import {
  SNAPSHOT_DOCUMENT_ID_MAX_LENGTH,
  classifyLicense,
  formatSourceCitation,
  isSnapshotContextError,
  parseSnapshotDocumentId,
  resolveSource,
  type ParsedSnapshotDocumentId,
} from "@nuxt-skills/core";
import { quoteForDisplay, type ParsedArgs } from "../args.js";
import { IntegrityError, NotFoundError, UsageError } from "../exit-codes.js";
import {
  loadSnapshotRegistry,
  mapSnapshotError,
  openSnapshotContext,
  readDocumentText,
  type SnapshotDocumentKind,
} from "./snapshot-context.js";

/** Longest accepted ID: the document limit plus `#` and a safe ordinal. */
export const GET_ID_MAX_LENGTH = SNAPSHOT_DOCUMENT_ID_MAX_LENGTH;

/** A validated `get` argument. */
export type ParsedGetId = ParsedSnapshotDocumentId;

/** JSON payload of a successful `get`. */
export interface GetData {
  readonly id: string;
  readonly documentId: string;
  readonly chunkId: string | null;
  readonly ordinal: number | null;
  readonly kind: SnapshotDocumentKind;
  readonly sourceIds: readonly string[];
  readonly licence: string | null;
  /** Canonical citation per source ID, in source ID order. */
  readonly citations: readonly string[];
  readonly contentSha256: string;
  readonly content: string;
}

/** Rendered outcome of a successful `get`. */
export interface GetOutcome {
  readonly data: GetData;
  readonly snapshotId: string;
  readonly human: string;
}

/**
 * Parse and validate a document or chunk ID.
 *
 * The grammar is the core snapshot contract (relative POSIX document path,
 * canonical decimal ordinal); this wrapper only maps its stable error to the
 * CLI usage class so the exit-code table stays the only source of codes.
 */
export function parseGetId(raw: string): ParsedGetId {
  try {
    return parseSnapshotDocumentId(raw);
  } catch (error) {
    if (isSnapshotContextError(error) && error.code === "SNAPSHOT_DOCUMENT_ID_INVALID") {
      throw new UsageError("USAGE_GET_ID_INVALID", error.message);
    }
    throw error;
  }
}

function requireUsableLicence(licence: string | null, id: string): string {
  if (licence === null || licence.trim().length === 0) {
    throw new IntegrityError(
      "PROVENANCE_LICENCE_MISSING",
      `document ${quoteForDisplay(id)} has no licence`,
    );
  }
  if (classifyLicense(licence) === "blocked") {
    throw new IntegrityError(
      "PROVENANCE_LICENCE_BLOCKED",
      `document ${quoteForDisplay(id)} has a blocked licence`,
    );
  }
  return licence;
}

function renderGet(data: GetData): string {
  const lines = [data.documentId];
  if (data.chunkId !== null) lines.push(`chunk: ${data.chunkId}`);
  lines.push(`kind: ${data.kind}`, `licence: ${data.licence ?? "-"}`);
  for (const citation of data.citations) lines.push(`citation: ${citation}`);
  lines.push(`contentSha256: ${data.contentSha256}`, "---");
  return `${lines.join("\n")}\n${data.content}`;
}

/** Run `get` for one parsed invocation. */
export function runGetCommand(parsed: ParsedArgs): GetOutcome {
  try {
    if (parsed.positionals.length < 2) {
      throw new UsageError("USAGE_GET_ID_REQUIRED", "get requires a document or chunk ID");
    }
    if (parsed.positionals.length > 2) {
      throw new UsageError("USAGE_UNEXPECTED_ARGUMENT", "get accepts exactly one ID");
    }
    const id = parseGetId(parsed.positionals[1] ?? "");
    const context = openSnapshotContext(parsed);
    const document = context.byId.get(id.documentId);
    if (document === undefined) {
      if (id.ordinal === null) {
        throw new NotFoundError(
          "NOT_FOUND_DOCUMENT",
          `unknown document: ${quoteForDisplay(id.raw)}`,
        );
      }
      throw new NotFoundError(
        "NOT_FOUND_CHUNK",
        `unknown chunk: ${quoteForDisplay(id.raw)} (its document is not in the snapshot)`,
      );
    }
    if (id.ordinal !== null && id.ordinal !== 0) {
      throw new NotFoundError(
        "NOT_FOUND_CHUNK",
        `unknown chunk: ${quoteForDisplay(id.raw)} (its document has 1 chunk)`,
      );
    }
    const content = readDocumentText(context, document);
    const licence = requireUsableLicence(document.licence, document.id);
    const bundle = loadSnapshotRegistry(context);
    const citations = document.sourceIds.map((sourceId) =>
      formatSourceCitation(
        resolveSource(sourceId, { registry: bundle.registry, pins: context.manifest.sources }),
      ),
    );
    const data = Object.freeze({
      id: id.raw,
      documentId: document.id,
      chunkId: id.chunkId,
      ordinal: id.ordinal,
      kind: document.kind,
      sourceIds: document.sourceIds,
      licence,
      citations: Object.freeze(citations),
      contentSha256: document.sha256,
      content,
    });
    return Object.freeze({ data, snapshotId: context.snapshotId, human: renderGet(data) });
  } catch (error) {
    throw mapSnapshotError(error);
  }
}
