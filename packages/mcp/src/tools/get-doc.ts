/**
 * `get_doc`: return one document or chunk of the pinned snapshot.
 *
 * Contract (docs/public/API.md section 5.2):
 *
 * - `id` is a document ID (`skills/<name>/SKILL.md`,
 *   `references/<domain>/<topic>.md`, `sources/content/<source>/...`) or a
 *   chunk ID `<document-id>#<ordinal>`;
 * - until the core exposes heading-aware chunking, every document is one
 *   chunk with ordinal 0;
 * - a well-formed but unknown document or chunk is a stable tool error that
 *   carries the offending ID; a malformed ID is an argument error;
 * - `maxTokens` bounds the content tokens: a document over the budget is
 *   refused whole (`DOCUMENT_TOO_LARGE`), never truncated;
 * - the serialized result is bounded by `MAX_RESPONSE_BYTES`: a document that
 *   would exceed it is refused whole (`DOCUMENT_TOO_LARGE`), never truncated;
 * - the content is returned exactly once, in `structuredContent.content`; the
 *   text block is a summary (id, chunk, kind, licence, size, citations), never
 *   a second copy of the document;
 * - the content carries its provenance (source IDs, licence and citation per
 *   source ID) and is read only from the pinned snapshot.
 */
import {
  classifyLicense,
  isSnapshotContextError,
  isTokenizerError,
  parseSnapshotDocumentId,
  readDocumentText,
  tokenize,
  type ParsedSnapshotDocumentId,
} from "@nuxt-skills/core";
import { MAX_RESPONSE_BYTES } from "../limits.js";
import type { JsonValue } from "../protocol.js";
import {
  READ_ONLY_ANNOTATIONS,
  TOOL_ERROR_CODES,
  TOOL_LIMITS,
  TOOL_PARAMS_ERROR_CODES,
  ToolInputError,
  guardTool,
  optionalInteger,
  requireKnownFields,
  requireString,
  toolFailure,
  toolSuccess,
  type McpToolDefinition,
  type ToolArguments,
  type ToolCallResult,
  type ToolRuntime,
} from "./context.js";

/** Fields accepted by `get_doc`. */
export const GET_DOC_FIELDS = Object.freeze(["id", "maxTokens"]);

function runGetDoc(args: ToolArguments, runtime: ToolRuntime): ToolCallResult {
  requireKnownFields(args, GET_DOC_FIELDS);
  const rawId = requireString(args, "id", {
    minLength: 1,
    maxLength: TOOL_LIMITS.maxDocumentIdLength,
  });
  const maxTokens = optionalInteger(args, "maxTokens", {
    minimum: TOOL_LIMITS.minPackTokens,
    maximum: TOOL_LIMITS.maxPackTokens,
  });
  let id: ParsedSnapshotDocumentId;
  try {
    id = parseSnapshotDocumentId(rawId);
  } catch (error) {
    if (isSnapshotContextError(error) && error.code === "SNAPSHOT_DOCUMENT_ID_INVALID") {
      throw new ToolInputError(
        TOOL_PARAMS_ERROR_CODES.TOOL_ARGUMENT_INVALID,
        error.message,
        "id",
      );
    }
    throw error;
  }

  const session = runtime.session;
  if (!session.ok) {
    return toolFailure(session.error.code, session.error.message, session.error.details ?? {});
  }
  const context = session.context;
  const document = context.byId.get(id.documentId);
  if (document === undefined) {
    return id.ordinal === null
      ? toolFailure(TOOL_ERROR_CODES.NOT_FOUND_DOCUMENT, `unknown document: ${rawId}`, {
          id: rawId,
        })
      : toolFailure(
          TOOL_ERROR_CODES.NOT_FOUND_CHUNK,
          `unknown chunk: ${rawId} (its document is not in the snapshot)`,
          { id: rawId },
        );
  }
  if (id.ordinal !== null && id.ordinal !== 0) {
    return toolFailure(
      TOOL_ERROR_CODES.NOT_FOUND_CHUNK,
      `unknown chunk: ${rawId} (its document has 1 chunk)`,
      { id: rawId },
    );
  }
  const licence = document.licence;
  if (licence === null || licence.trim().length === 0) {
    return toolFailure(
      TOOL_ERROR_CODES.PROVENANCE_LICENCE_MISSING,
      `document ${document.id} has no licence`,
      { id: document.id },
    );
  }
  if (classifyLicense(licence) === "blocked") {
    return toolFailure(
      TOOL_ERROR_CODES.PROVENANCE_LICENCE_BLOCKED,
      `document ${document.id} has a blocked licence`,
      { id: document.id },
    );
  }
  const content = readDocumentText(context, document);
  if (maxTokens !== null) {
    let contentTokens: number;
    try {
      contentTokens = tokenize(content, { mode: "index" }).length;
    } catch (error) {
      if (isTokenizerError(error)) {
        return toolFailure(
          TOOL_ERROR_CODES.DOCUMENT_TOO_LARGE,
          `document ${document.id} exceeds the ${maxTokens}-token budget`,
          { id: document.id, maxTokens, cause: error.code },
        );
      }
      throw error;
    }
    if (contentTokens > maxTokens) {
      return toolFailure(
        TOOL_ERROR_CODES.DOCUMENT_TOO_LARGE,
        `document ${document.id} needs ${contentTokens} content tokens, over the ${maxTokens} budget`,
        { id: document.id, contentTokens, maxTokens },
      );
    }
  }

  // The response bound is enforced on the serialized result: the content is
  // returned exactly once (structuredContent.content), never mirrored into the
  // text block, so a document is measured and sent once.
  const contentBytes = Buffer.byteLength(content, "utf8");
  if (contentBytes > MAX_RESPONSE_BYTES) {
    return documentTooLarge(document.id, contentBytes);
  }

  const citations = runtime.citations(document.sourceIds);
  const structured: JsonValue = Object.freeze({
    snapshotId: context.snapshotId,
    id: rawId,
    documentId: document.id,
    chunkId: id.chunkId,
    ordinal: id.ordinal,
    kind: document.kind,
    skill: document.skill,
    sourceIds: document.sourceIds,
    licence,
    citations,
    contentSha256: document.sha256,
    bytes: document.bytes,
    content,
  });
  const header = [document.id];
  if (id.chunkId !== null) header.push(`chunk: ${id.chunkId}`);
  header.push(`kind: ${document.kind}`, `licence: ${licence}`, `bytes: ${document.bytes}`);
  for (const citation of citations) header.push(`citation: ${citation}`);
  header.push(`content: ${contentBytes} bytes in structuredContent.content`);
  const result = toolSuccess(structured, header.join("\n"));
  const responseBytes = Buffer.byteLength(JSON.stringify(result), "utf8");
  if (responseBytes > MAX_RESPONSE_BYTES) {
    return documentTooLarge(document.id, responseBytes);
  }
  return result;
}

/** Stable refusal of a document that would exceed the response bound. */
function documentTooLarge(id: string, bytes: number): ToolCallResult {
  return toolFailure(
    TOOL_ERROR_CODES.DOCUMENT_TOO_LARGE,
    `document ${id} would produce a ${bytes}-byte response, over the ${MAX_RESPONSE_BYTES}-byte bound`,
    { id, bytes, limit: MAX_RESPONSE_BYTES },
  );
}

/** The `get_doc` tool definition. */
export const getDocTool: McpToolDefinition = Object.freeze({
  name: "get_doc",
  title: "Get a snapshot document or chunk",
  description:
    "Return one document or chunk of the session-pinned snapshot: a text summary (ID, chunk, kind, licence, byte size, canonical citations) and the full content exactly once in structuredContent.content. Unknown IDs are a stable tool error naming the ID; maxTokens or the 1 MiB response bound refuses an oversized document whole instead of truncating it.",
  inputSchema: Object.freeze({
    type: "object",
    properties: Object.freeze({
      id: Object.freeze({
        type: "string",
        minLength: 1,
        maxLength: TOOL_LIMITS.maxDocumentIdLength,
        description: "Document ID or chunk ID (<document-id>#<ordinal>).",
      }),
      maxTokens: Object.freeze({
        type: "integer",
        minimum: TOOL_LIMITS.minPackTokens,
        maximum: TOOL_LIMITS.maxPackTokens,
        description: "Maximum content tokens (64-32000); an oversized document is refused, not truncated.",
      }),
    }),
    required: Object.freeze(["id"]),
    additionalProperties: false,
  }),
  annotations: READ_ONLY_ANNOTATIONS,
  call(args: ToolArguments, runtime: ToolRuntime): ToolCallResult {
    return guardTool(() => runGetDoc(args, runtime));
  },
});
