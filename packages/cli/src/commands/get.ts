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
  assertPosixRelativePath,
  classifyLicense,
  formatSourceCitation,
  resolveSource,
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
export const GET_ID_MAX_LENGTH = 512 + 1 + 16;

/** A validated `get` argument. */
export interface ParsedGetId {
  readonly raw: string;
  readonly documentId: string;
  /** Canonical chunk ID, or null when the argument names a document. */
  readonly chunkId: string | null;
  readonly ordinal: number | null;
}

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

const CHUNK_ORDINAL = /^(?:0|[1-9][0-9]*)$/;

function invalidId(raw: string, reason: string): never {
  throw new UsageError(
    "USAGE_GET_ID_INVALID",
    `invalid document or chunk ID ${quoteForDisplay(raw)}: ${reason}`,
  );
}

/**
 * Parse and validate a document or chunk ID.
 *
 * The document part follows the snapshot path grammar (relative POSIX, safe
 * ASCII segments, at most 512 characters); the ordinal is canonical decimal
 * without a sign or leading zeros and must fit a safe integer.
 */
export function parseGetId(raw: string): ParsedGetId {
  if (typeof raw !== "string" || raw.length === 0) invalidId(String(raw), "it is empty");
  if (raw.length > GET_ID_MAX_LENGTH) invalidId(raw, `it exceeds ${GET_ID_MAX_LENGTH} characters`);
  const hash = raw.indexOf("#");
  const documentPart = hash === -1 ? raw : raw.slice(0, hash);
  const ordinalText = hash === -1 ? null : raw.slice(hash + 1);
  if (ordinalText !== null && ordinalText.includes("#")) {
    invalidId(raw, "it contains more than one '#'");
  }
  if (ordinalText !== null && !CHUNK_ORDINAL.test(ordinalText)) {
    invalidId(raw, "the chunk ordinal must be a non-negative decimal integer without leading zeros");
  }
  const ordinal = ordinalText === null ? null : Number(ordinalText);
  if (ordinal !== null && !Number.isSafeInteger(ordinal)) {
    invalidId(raw, "the chunk ordinal is too large");
  }
  try {
    assertPosixRelativePath(documentPart, { allowHiddenSegments: true, maxLength: 512 });
  } catch {
    invalidId(raw, "the document part is not a relative POSIX snapshot path");
  }
  return Object.freeze({
    raw,
    documentId: documentPart,
    chunkId: ordinal === null ? null : `${documentPart}#${ordinal}`,
    ordinal,
  });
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
