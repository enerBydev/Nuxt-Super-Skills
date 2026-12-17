/**
 * `snapshot_info`: summary of the pinned snapshot.
 *
 * Contract (docs/public/API.md section 5.2): takes no arguments and returns
 * the snapshot ID, schema name and version, source count, unit count, total
 * bytes and retrievable document count. It deliberately exposes no path at
 * all - not even a snapshot-relative one - so a host can never learn a host
 * filesystem location from it.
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

function runSnapshotInfo(args: ToolArguments, runtime: ToolRuntime): ToolCallResult {
  requireNoArguments(args);
  const session = runtime.session;
  if (!session.ok) {
    return toolFailure(session.error.code, session.error.message, session.error.details ?? {});
  }
  const context = session.context;
  let byteCount = 0;
  for (const unit of context.manifest.units) byteCount += unit.bytes;
  const structured: JsonValue = Object.freeze({
    snapshotId: context.snapshotId,
    schema: Object.freeze({
      name: context.manifest.schema.name,
      version: context.manifest.schema.version,
    }),
    sourceCount: context.manifest.sources.length,
    unitCount: context.manifest.units.length,
    byteCount,
    documentCount: context.documents.length,
  });
  return toolSuccess(
    structured,
    `snapshot: ${context.snapshotId}  schema=${context.manifest.schema.name}/${context.manifest.schema.version}  sources=${context.manifest.sources.length}  units=${context.manifest.units.length}  bytes=${byteCount}  documents=${context.documents.length}`,
  );
}

/** The `snapshot_info` tool definition. */
export const snapshotInfoTool: McpToolDefinition = Object.freeze({
  name: "snapshot_info",
  title: "Describe the pinned snapshot",
  description:
    "Describe the session-pinned snapshot: snapshot ID, schema name and version, source count, unit count, total bytes and retrievable document count. It returns no filesystem path. Takes no arguments.",
  inputSchema: Object.freeze({
    type: "object",
    properties: Object.freeze({}),
    additionalProperties: false,
  }),
  annotations: READ_ONLY_ANNOTATIONS,
  call(args: ToolArguments, runtime: ToolRuntime): ToolCallResult {
    return guardTool(() => runSnapshotInfo(args, runtime));
  },
});
