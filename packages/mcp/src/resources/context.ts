/**
 * Shared contract of the `nuxt-skills://` MCP resources (docs/public/API.md
 * §5.3): strict URI parsing, stable resource errors, MIME mapping and the
 * common shape of one read result.
 *
 * Grammar:
 *
 *   uri        = "nuxt-skills://" authority "/" path
 *   authority  = "skills" / "references" / "sources" / "snapshots"
 *   path       = segment *( "/" segment )
 *   segment    = 1*( %x21-7E except "/" "%" "?" "#" "\\" )
 *
 * The scheme and the authority are lowercase and case-sensitive. No
 * percent-decoding is performed: "%" is rejected everywhere, so an encoded
 * traversal ("%2e%2e", "%2f", "%00", a double-encoded "%252e") can never turn
 * into a path segment. Query ("?") and fragment ("#") components are
 * rejected. Non-ASCII code points are rejected instead of Unicode-normalized:
 * only ASCII names are addressable, so NFC and NFD spellings can never denote
 * the same resource. Control characters, spaces and backslashes are rejected.
 * Empty, "." and ".." segments are rejected; skill and reference paths then
 * go through the core POSIX-relative path rules - the same confinement used
 * for snapshot units - so a path that escapes the snapshot can never be
 * looked up, let alone read.
 *
 * Resolution is always against the pinned snapshot: the parsed path is a
 * document ID suffix, a source ID or the snapshot ID, and the caller looks it
 * up in the verified manifest/catalogue. The URI is never turned into a
 * filesystem path.
 */
import {
  PROVENANCE_LIMITS,
  SNAPSHOT_ID_PATTERN,
  assertPosixRelativePath,
  classifyLicense,
  isFsSafeError,
  isProvenanceError,
  isSnapshotContextError,
  readDocumentText,
} from "@nuxt-skills/core";
import type { SnapshotContext, SnapshotDocument } from "@nuxt-skills/core";
import { MAX_RESOURCE_URI_LENGTH } from "../limits.js";
import { truncateText, type JsonValue } from "../protocol.js";
import type { ToolRuntime } from "../tools/context.js";
import { SOURCE_ID_PATTERN } from "../tools/get-source.js";

/* ------------------------------------------------------------------ */
/* URI grammar                                                         */
/* ------------------------------------------------------------------ */

/** URI scheme of every MCP resource served here. */
export const RESOURCE_URI_SCHEME = "nuxt-skills";

/** Exact prefix of every resource URI: lowercase scheme plus "://". */
export const RESOURCE_URI_PREFIX = `${RESOURCE_URI_SCHEME}://`;

/** Every accepted authority, in documented order. */
export const RESOURCE_AUTHORITIES = Object.freeze([
  "skills",
  "references",
  "sources",
  "snapshots",
] as const);

/** Authority part of a resource URI. */
export type ResourceAuthority = (typeof RESOURCE_AUTHORITIES)[number];

/** Resource family selected by the authority. */
export type ResourceKind = "skill" | "reference" | "source" | "snapshot";

const KIND_BY_AUTHORITY: Readonly<Record<ResourceAuthority, ResourceKind>> = Object.freeze({
  skills: "skill",
  references: "reference",
  sources: "source",
  snapshots: "snapshot",
});

/** MIME type of each resource family. */
export const RESOURCE_MIME_TYPES: Readonly<Record<ResourceKind, string>> = Object.freeze({
  skill: "text/markdown",
  reference: "text/markdown",
  source: "application/json",
  snapshot: "application/json",
});

/** One strictly parsed resource URI. */
export interface ParsedResourceUri {
  /** The URI exactly as requested. */
  readonly raw: string;
  readonly authority: ResourceAuthority;
  readonly kind: ResourceKind;
  /**
   * Path after the authority: the document ID suffix for skills and
   * references (`skills/<path>` / `references/<path>`), the source ID for
   * sources, or the snapshot ID for snapshots.
   */
  readonly path: string;
}

/** Longest URI echoed back in an error; longer ones are truncated with "…". */
export const MAX_ECHOED_URI_LENGTH = 256;

function boundUri(uri: string): string {
  if (uri.length <= MAX_ECHOED_URI_LENGTH) return uri;
  // Same code-point-safe truncation as every other bounded echo: the URI is a
  // request-controlled string and may hold a surrogate pair at the cut.
  return `${truncateText(uri, MAX_ECHOED_URI_LENGTH - 1)}…`;
}

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

/** Stable resource error codes carried in `error.data.code`. */
export const RESOURCE_ERROR_CODES = Object.freeze({
  RESOURCE_URI_INVALID: "RESOURCE_URI_INVALID",
  RESOURCE_NOT_FOUND: "RESOURCE_NOT_FOUND",
  RESOURCE_TOO_LARGE: "RESOURCE_TOO_LARGE",
  SNAPSHOT_UNAVAILABLE: "SNAPSHOT_UNAVAILABLE",
  RESOURCE_READ_FAILED: "RESOURCE_READ_FAILED",
  PROVENANCE_LICENCE_MISSING: "PROVENANCE_LICENCE_MISSING",
  PROVENANCE_LICENCE_BLOCKED: "PROVENANCE_LICENCE_BLOCKED",
} as const);

/** Union of the stable resource error codes. */
export type ResourceErrorCode = (typeof RESOURCE_ERROR_CODES)[keyof typeof RESOURCE_ERROR_CODES];

/** JSON-RPC code of each resource error. */
const RPC_CODE_BY_RESOURCE_ERROR: Readonly<Record<ResourceErrorCode, number>> = Object.freeze({
  RESOURCE_URI_INVALID: -32602,
  RESOURCE_NOT_FOUND: -32002,
  RESOURCE_TOO_LARGE: -32603,
  SNAPSHOT_UNAVAILABLE: -32603,
  RESOURCE_READ_FAILED: -32603,
  PROVENANCE_LICENCE_MISSING: -32603,
  PROVENANCE_LICENCE_BLOCKED: -32603,
});

const RPC_MESSAGE_BY_RESOURCE_ERROR: Readonly<Record<ResourceErrorCode, string>> = Object.freeze({
  RESOURCE_URI_INVALID: "Invalid params",
  RESOURCE_NOT_FOUND: "Resource not found",
  RESOURCE_TOO_LARGE: "Internal error",
  SNAPSHOT_UNAVAILABLE: "Internal error",
  RESOURCE_READ_FAILED: "Internal error",
  PROVENANCE_LICENCE_MISSING: "Internal error",
  PROVENANCE_LICENCE_BLOCKED: "Internal error",
});

/**
 * A stable `resources/read` failure. The protocol layer maps it to its
 * JSON-RPC code and echoes `data.code` plus the (bounded) URI.
 *
 * `RESOURCE_NOT_FOUND` uses `-32002`, the resource-not-found code documented
 * by the MCP revisions this server implements (2025-06-18 and 2025-11-25).
 * That numeric code is also used by this server's `BUSY` guard; the
 * `data.code` member disambiguates them and the method identifies the
 * context.
 */
export class ResourceError extends Error {
  readonly code: ResourceErrorCode;
  /** Requested URI, bounded to 256 code units, or null when there is none. */
  readonly uri: string | null;
  readonly details: Readonly<Record<string, JsonValue>>;

  constructor(
    code: ResourceErrorCode,
    message: string,
    uri: string | null = null,
    details: Readonly<Record<string, JsonValue>> = {},
  ) {
    const bounded = uri === null ? null : boundUri(uri);
    super(
      bounded === null
        ? `${code}: ${message}`
        : `${code} for ${JSON.stringify(bounded)}: ${message}`,
    );
    this.name = "ResourceError";
    this.code = code;
    this.uri = bounded;
    this.details = Object.freeze({ ...details });
  }

  /** JSON-RPC error code of this failure. */
  get rpcCode(): number {
    return RPC_CODE_BY_RESOURCE_ERROR[this.code];
  }

  /** JSON-RPC error message of this failure. */
  get rpcMessage(): string {
    return RPC_MESSAGE_BY_RESOURCE_ERROR[this.code];
  }

  /** `error.data`: stable code, bounded URI and deterministic details. */
  data(): JsonValue {
    const data: Record<string, JsonValue> = { code: this.code };
    if (this.uri !== null) data["uri"] = this.uri;
    for (const [key, value] of Object.entries(this.details)) {
      if (key === "code" || key === "uri") continue;
      data[key] = value;
    }
    return Object.freeze(data);
  }
}

/** Narrow an unknown value to a `ResourceError`. */
export function isResourceError(value: unknown): value is ResourceError {
  return value instanceof ResourceError;
}

function invalidUri(uri: string, detail: string): ResourceError {
  return new ResourceError(
    RESOURCE_ERROR_CODES.RESOURCE_URI_INVALID,
    `invalid resource URI: ${detail}`,
    uri,
    { detail },
  );
}

/** A well-formed URI that names no available resource. */
export function resourceNotFound(uri: string, detail = "no resource matches the URI"): ResourceError {
  return new ResourceError(RESOURCE_ERROR_CODES.RESOURCE_NOT_FOUND, detail, uri);
}

/**
 * Parse one `nuxt-skills://` URI strictly. Throws `ResourceError` with
 * `RESOURCE_URI_INVALID` for anything that does not match the documented
 * grammar; never normalizes or decodes.
 */
export function parseResourceUri(raw: string): ParsedResourceUri {
  if (raw.length === 0) throw invalidUri(raw, "the URI is empty");
  if (raw.length > MAX_RESOURCE_URI_LENGTH) {
    throw invalidUri(raw, `the URI exceeds ${MAX_RESOURCE_URI_LENGTH} characters`);
  }
  if (!raw.startsWith(RESOURCE_URI_PREFIX)) {
    throw invalidUri(raw, `the scheme must be exactly "${RESOURCE_URI_PREFIX}" (lowercase)`);
  }
  const rest = raw.slice(RESOURCE_URI_PREFIX.length);
  if (rest.length === 0) throw invalidUri(raw, "the authority is missing");
  for (const character of rest) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint < 0x21 || codePoint > 0x7e) {
      throw invalidUri(raw, "it contains a non-ASCII, control or space character");
    }
  }
  if (rest.includes("%")) throw invalidUri(raw, "percent-encoding is not accepted");
  if (rest.includes("?")) throw invalidUri(raw, "a query component is not accepted");
  if (rest.includes("#")) throw invalidUri(raw, "a fragment component is not accepted");
  if (rest.includes("\\")) throw invalidUri(raw, "backslashes are not accepted");
  const slash = rest.indexOf("/");
  if (slash === -1) throw invalidUri(raw, "the path is missing");
  const authority = rest.slice(0, slash);
  const path = rest.slice(slash + 1);
  if (!(RESOURCE_AUTHORITIES as readonly string[]).includes(authority)) {
    throw invalidUri(raw, `unknown authority ${JSON.stringify(authority)}`);
  }
  if (path.length === 0) throw invalidUri(raw, "the path is empty");
  if (path.startsWith("/")) throw invalidUri(raw, "the path has an empty segment");
  if (path.endsWith("/")) throw invalidUri(raw, "the path ends with a separator");
  for (const segment of path.split("/")) {
    if (segment.length === 0) throw invalidUri(raw, "the path has an empty segment");
    if (segment === "." || segment === "..") {
      throw invalidUri(raw, "the path has a current or parent segment");
    }
  }
  const kind = KIND_BY_AUTHORITY[authority as ResourceAuthority];
  if (kind === "skill" || kind === "reference") {
    try {
      assertPosixRelativePath(path);
    } catch (error) {
      if (isFsSafeError(error)) {
        throw invalidUri(raw, "the path is not a safe relative POSIX path");
      }
      throw error;
    }
  } else if (kind === "source") {
    if (path.length > PROVENANCE_LIMITS.maxIdLength || !SOURCE_ID_PATTERN.test(path)) {
      throw invalidUri(
        raw,
        `the source ID must be a lowercase slug of at most ${PROVENANCE_LIMITS.maxIdLength} characters`,
      );
    }
  } else if (!SNAPSHOT_ID_PATTERN.test(path)) {
    throw invalidUri(raw, "the snapshot ID must be sha256:<64 lowercase hex>");
  }
  return Object.freeze({ raw, authority: authority as ResourceAuthority, kind, path });
}

/* ------------------------------------------------------------------ */
/* Read results                                                        */
/* ------------------------------------------------------------------ */

/** One entry of `resources/list`. */
export interface ResourceDescriptor {
  readonly uri: string;
  readonly name: string;
  readonly mimeType: string;
  readonly description: string;
}

/** Provenance attached to every returned content. */
export interface ResourceProvenance {
  readonly kind: ResourceKind;
  /** Document ID, source ID or snapshot ID of the resource. */
  readonly id: string;
  readonly sourceIds: readonly string[];
  readonly licence: string | null;
  readonly citations: readonly string[];
}

/** One entry of `resources/read` `contents`. */
export interface ResourceContent {
  readonly uri: string;
  readonly mimeType: string;
  readonly text: string;
  readonly _meta: Readonly<Record<string, JsonValue>>;
}

/** Result of `resources/read`. */
export interface ResourceReadResult {
  readonly contents: readonly ResourceContent[];
}

/** Effective resource bounds of one server. */
export interface ResourceLimits {
  readonly maxBytes: number;
}

/* ------------------------------------------------------------------ */
/* Shared resolution helpers                                           */
/* ------------------------------------------------------------------ */

/** The pinned snapshot, or the stable SNAPSHOT_UNAVAILABLE resource error. */
export function requireResourceContext(runtime: ToolRuntime, uri: string): SnapshotContext {
  const session = runtime.session;
  if (!session.ok) {
    throw new ResourceError(
      RESOURCE_ERROR_CODES.SNAPSHOT_UNAVAILABLE,
      session.error.message,
      uri,
      { cause: session.error.details?.["cause"] ?? session.error.code },
    );
  }
  return session.context;
}

/** Refuse a resource bigger than the limit; content is never truncated. */
export function assertResourceSize(size: number, limits: ResourceLimits, uri: string): void {
  if (size > limits.maxBytes) {
    throw new ResourceError(
      RESOURCE_ERROR_CODES.RESOURCE_TOO_LARGE,
      `the resource is ${size} bytes, over the ${limits.maxBytes}-byte limit`,
      uri,
      { limit: limits.maxBytes, size },
    );
  }
}

export function provenanceFailure(error: unknown, uri: string): ResourceError {
  if (isProvenanceError(error)) {
    return new ResourceError(
      RESOURCE_ERROR_CODES.RESOURCE_READ_FAILED,
      "the provenance of the resource could not be resolved",
      uri,
      { cause: error.code },
    );
  }
  if (isSnapshotContextError(error) || isFsSafeError(error)) {
    return new ResourceError(
      RESOURCE_ERROR_CODES.RESOURCE_READ_FAILED,
      "the pinned snapshot could not be read",
      uri,
      { cause: error.code },
    );
  }
  throw error;
}

/** Canonical citations of a document's sources, with stable error mapping. */
export function resourceCitations(
  runtime: ToolRuntime,
  sourceIds: readonly string[],
  uri: string,
): readonly string[] {
  try {
    return runtime.citations(sourceIds);
  } catch (error) {
    throw provenanceFailure(error, uri);
  }
}

function meta(input: {
  readonly snapshotId: string;
  readonly size: number;
  readonly sha256: string;
  readonly provenance: ResourceProvenance;
}): Readonly<Record<string, JsonValue>> {
  return Object.freeze({
    "nuxt-skills/snapshotId": input.snapshotId,
    "nuxt-skills/size": input.size,
    "nuxt-skills/sha256": input.sha256,
    "nuxt-skills/provenance": Object.freeze({
      kind: input.provenance.kind,
      id: input.provenance.id,
      sourceIds: Object.freeze([...input.provenance.sourceIds]),
      licence: input.provenance.licence,
      citations: Object.freeze([...input.provenance.citations]),
    }),
  });
}

/** Build one text content entry with its size, hash and provenance metadata. */
export function resourceContent(input: {
  readonly uri: string;
  readonly mimeType: string;
  readonly text: string;
  readonly sha256: string;
  readonly snapshotId: string;
  readonly provenance: ResourceProvenance;
}): ResourceContent {
  const size = Buffer.byteLength(input.text, "utf8");
  return Object.freeze({
    uri: input.uri,
    mimeType: input.mimeType,
    text: input.text,
    _meta: meta({
      snapshotId: input.snapshotId,
      size,
      sha256: input.sha256,
      provenance: input.provenance,
    }),
  });
}

/**
 * Read one catalogued skill/reference document: the size limit is checked
 * against the verified manifest before any file is opened, the licence must be
 * present and redistributable, the unit is read with its hash and size
 * re-checked, and the content carries its provenance.
 */
export function readTextDocumentResource(input: {
  readonly parsed: ParsedResourceUri;
  readonly document: SnapshotDocument;
  readonly runtime: ToolRuntime;
  readonly limits: ResourceLimits;
}): ResourceContent {
  const { parsed, document, runtime, limits } = input;
  const context = requireResourceContext(runtime, parsed.raw);
  assertResourceSize(document.bytes, limits, parsed.raw);
  const licence = document.licence;
  if (licence === null || licence.trim().length === 0) {
    throw new ResourceError(
      RESOURCE_ERROR_CODES.PROVENANCE_LICENCE_MISSING,
      `document ${document.id} has no licence`,
      parsed.raw,
      { id: document.id },
    );
  }
  if (classifyLicense(licence) === "blocked") {
    throw new ResourceError(
      RESOURCE_ERROR_CODES.PROVENANCE_LICENCE_BLOCKED,
      `document ${document.id} has a blocked licence`,
      parsed.raw,
      { id: document.id },
    );
  }
  let text: string;
  try {
    text = readDocumentText(context, document);
  } catch (error) {
    throw provenanceFailure(error, parsed.raw);
  }
  const citations = resourceCitations(runtime, document.sourceIds, parsed.raw);
  return resourceContent({
    uri: parsed.raw,
    mimeType: RESOURCE_MIME_TYPES[parsed.kind],
    text,
    sha256: document.sha256,
    snapshotId: context.snapshotId,
    provenance: {
      kind: parsed.kind,
      id: document.id,
      sourceIds: document.sourceIds,
      licence,
      citations,
    },
  });
}

/** UTF-16 code unit comparison: the deterministic order used everywhere. */
export function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}
