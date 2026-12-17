/**
 * `list_sources`: deterministic listing of the pinned upstream sources.
 *
 * Contract (docs/public/API.md section 5.2): takes no arguments and returns,
 * sorted by source ID, each source's ID, URL, version, commit, licence,
 * retrieval date, content hash, attributed unit count and canonical
 * citation. The record is resolved from the snapshot's own registry and
 * manifest pins, never from the network.
 */
import type { JsonValue } from "../protocol.js";
import {
  READ_ONLY_ANNOTATIONS,
  guardTool,
  requireNoArguments,
  toolFailure,
  toolSuccess,
  type McpToolDefinition,
  type ToolArguments,
  type ToolCallResult,
  type ToolRuntime,
} from "./context.js";

function runListSources(args: ToolArguments, runtime: ToolRuntime): ToolCallResult {
  requireNoArguments(args);
  const session = runtime.session;
  if (!session.ok) {
    return toolFailure(session.error.code, session.error.message, session.error.details ?? {});
  }
  const context = session.context;
  const units = new Map<string, number>();
  for (const unit of context.manifest.units) {
    if (unit.kind !== "source") continue;
    for (const sourceId of unit.sourceIds) units.set(sourceId, (units.get(sourceId) ?? 0) + 1);
  }
  const sources: JsonValue[] = [...context.manifest.sources]
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
    .map((source) => {
      const provenance = runtime.provenance(source.id);
      return Object.freeze({
        id: source.id,
        title: provenance.title,
        url: source.url,
        version: source.version,
        commit: source.commit,
        licence: provenance.licence,
        retrievedAt: source.retrievedAt,
        contentSha256: source.contentSha256,
        units: units.get(source.id) ?? 0,
        citation: runtime.citations([source.id])[0] ?? "",
      });
    });
  const structured: JsonValue = Object.freeze({
    snapshotId: context.snapshotId,
    total: sources.length,
    sources: Object.freeze(sources),
  });
  const lines = sources.map((entry) => {
    const item = entry as { id: string; version: string; licence: string; units: number; url: string };
    return `${item.id}  ${item.version}  ${item.licence}  units=${item.units}  ${item.url}`;
  });
  return toolSuccess(structured, ["sources: " + String(sources.length), ...lines].join("\n"));
}

/** The `list_sources` tool definition. */
export const listSourcesTool: McpToolDefinition = Object.freeze({
  name: "list_sources",
  title: "List pinned sources",
  description:
    "List the upstream sources pinned in the session-pinned snapshot: source ID, title, URL, version, commit, licence, retrieval date, content hash, attributed unit count and canonical citation, sorted by source ID. Takes no arguments.",
  inputSchema: Object.freeze({
    type: "object",
    properties: Object.freeze({}),
    additionalProperties: false,
  }),
  annotations: READ_ONLY_ANNOTATIONS,
  call(args: ToolArguments, runtime: ToolRuntime): ToolCallResult {
    return guardTool(() => runListSources(args, runtime));
  },
});
