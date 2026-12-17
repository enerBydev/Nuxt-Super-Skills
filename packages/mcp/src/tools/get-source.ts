/**
 * `get_source`: full provenance record and derived units of one source.
 *
 * Contract (docs/public/API.md section 5.2):
 *
 * - `sourceId` is one lowercase slug of at most 64 characters;
 * - the record is resolved by the core from the snapshot's own registry and
 *   manifest pins: title, URL, version, commit, licence, retrieval date and
 *   content hash, plus the canonical one-line citation;
 * - the derived units are the manifest units attributed to the source,
 *   sorted by path, with their kind, byte length, hash and text flag;
 * - an unknown source is a stable tool error carrying the ID; the tool never
 *   consults the network.
 */
import { isProvenanceError } from "@nuxt-skills/core";
import type { JsonValue } from "../protocol.js";
import {
  READ_ONLY_ANNOTATIONS,
  TOOL_ERROR_CODES,
  TOOL_LIMITS,
  guardTool,
  requireKnownFields,
  requireString,
  toolFailure,
  toolSuccess,
  type McpToolDefinition,
  type ToolArguments,
  type ToolCallResult,
  type ToolRuntime,
} from "./context.js";

/** Fields accepted by `get_source`. */
export const GET_SOURCE_FIELDS = Object.freeze(["sourceId"]);

/** Grammar of a source ID (lowercase slug). */
export const SOURCE_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function runGetSource(args: ToolArguments, runtime: ToolRuntime): ToolCallResult {
  requireKnownFields(args, GET_SOURCE_FIELDS);
  const sourceId = requireString(args, "sourceId", {
    minLength: 1,
    maxLength: TOOL_LIMITS.maxSourceIdLength,
    pattern: SOURCE_ID_PATTERN,
  });
  const session = runtime.session;
  if (!session.ok) {
    return toolFailure(session.error.code, session.error.message, session.error.details ?? {});
  }
  const context = session.context;
  let provenance;
  try {
    provenance = runtime.provenance(sourceId);
  } catch (error) {
    if (isProvenanceError(error) && error.code === "PROVENANCE_SOURCE_UNKNOWN") {
      return toolFailure(TOOL_ERROR_CODES.NOT_FOUND_SOURCE, `unknown source: ${sourceId}`, {
        id: sourceId,
      });
    }
    throw error;
  }
  const units: JsonValue[] = context.manifest.units
    .filter((unit) => unit.sourceIds.includes(sourceId))
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
    .map((unit) =>
      Object.freeze({
        path: unit.path,
        kind: unit.kind,
        bytes: unit.bytes,
        sha256: unit.sha256,
        text: unit.text,
      }),
    );
  const citation = runtime.citations([sourceId])[0] ?? "";
  const structured: JsonValue = Object.freeze({
    snapshotId: context.snapshotId,
    provenance: Object.freeze({
      id: provenance.id,
      title: provenance.title,
      url: provenance.url,
      version: provenance.version,
      commit: provenance.commit,
      licence: provenance.licence,
      retrievedAt: provenance.retrievedAt,
      contentSha256: provenance.contentSha256,
    }),
    citation,
    units: Object.freeze(units),
  });
  const lines = [
    provenance.id,
    `title: ${provenance.title}`,
    `url: ${provenance.url}`,
    `version: ${provenance.version}`,
    `commit: ${provenance.commit ?? "none"}`,
    `licence: ${provenance.licence}`,
    `retrieved: ${provenance.retrievedAt}`,
    `citation: ${citation}`,
    `units (${units.length}):`,
  ];
  for (const entry of units) {
    const unit = entry as { path: string; bytes: number; text: boolean };
    lines.push(`  ${unit.path}  ${unit.bytes} bytes  ${unit.text ? "text" : "binary"}`);
  }
  return toolSuccess(structured, lines.join("\n"));
}

/** The `get_source` tool definition. */
export const getSourceTool: McpToolDefinition = Object.freeze({
  name: "get_source",
  title: "Get a source's provenance",
  description:
    "Return the full provenance record of one pinned source (title, URL, version, commit, licence, retrieval date, content hash), its canonical citation and the snapshot units derived from it, sorted by path. An unknown source is a stable tool error naming the ID.",
  inputSchema: Object.freeze({
    type: "object",
    properties: Object.freeze({
      sourceId: Object.freeze({
        type: "string",
        minLength: 1,
        maxLength: TOOL_LIMITS.maxSourceIdLength,
        pattern: SOURCE_ID_PATTERN.source,
        description: "Source ID: lowercase slug (for example nuxt-docs).",
      }),
    }),
    required: Object.freeze(["sourceId"]),
    additionalProperties: false,
  }),
  annotations: READ_ONLY_ANNOTATIONS,
  call(args: ToolArguments, runtime: ToolRuntime): ToolCallResult {
    return guardTool(() => runGetSource(args, runtime));
  },
});
