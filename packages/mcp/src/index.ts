/**
 * Public entry point of `@nuxt-skills/mcp`.
 *
 * Importing this module performs no I/O: the stdio server starts only when the
 * built module is executed directly (the `nuxt-skills mcp` dispatch imports
 * `runMcpServer` instead). The exports are the frozen names the CLI and hosts
 * embed: protocol framing/parsing, limits, the server factory and the runner.
 */
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runMcpServer } from "./server.js";

export {
  JSONRPC_VERSION,
  JSON_RPC_ERROR_CODES,
  MAX_ECHOED_NAME_LENGTH,
  PROTOCOL_ERROR_DATA,
  SERVER_ERROR_RANGE,
  boundEchoName,
  classifyMessage,
  errorResponse,
  internalError,
  invalidParams,
  invalidRequest,
  jsonDepth,
  methodNotFound,
  parseError,
  parseMessageLine,
  readLineFrames,
  serializeMessage,
  serverError,
  successResponse,
  type IncomingMessage,
  type IncomingNotification,
  type IncomingRequest,
  type IncomingResponse,
  type JsonRpcErrorCode,
  type JsonRpcErrorObject,
  type JsonRpcErrorResponse,
  type JsonRpcId,
  type JsonRpcResponse,
  type JsonRpcSuccessResponse,
  type JsonValue,
  type LineFrame,
  type MessageClassification,
  type ParsedLine,
  type ProtocolErrorDataCode,
} from "./protocol.js";

export {
  LIMITS,
  MAX_DIAGNOSTIC_LENGTH,
  MAX_ID_LENGTH,
  MAX_IN_FLIGHT_REQUESTS,
  MAX_LINE_BYTES,
  MAX_MESSAGE_BYTES,
  MAX_METHOD_LENGTH,
  MAX_NESTING_DEPTH,
  MAX_PROTOCOL_VERSION_LENGTH,
  MAX_RESOURCE_BYTES,
  MAX_RESOURCE_URI_LENGTH,
  MAX_RESPONSE_BYTES,
  REQUEST_TIMEOUT_MS,
  SHUTDOWN_GRACE_MS,
  type Limits,
} from "./limits.js";

export {
  LATEST_PROTOCOL_VERSION,
  MCP_CAPABILITIES,
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  boundDiagnostic,
  createMcpServer,
  isSupportedProtocolVersion,
  runMcpServer,
  type InitializeResult,
  type McpHandler,
  type McpHandlerContext,
  type McpServer,
  type McpServerIo,
  type McpServerOptions,
} from "./server.js";

export {
  MCP_TOOL_NAMES,
  MCP_TOOLS,
  findTool,
} from "./tools/index.js";

export {
  READ_ONLY_ANNOTATIONS,
  SEARCH_MIN_TOKENS,
  TOOL_ERROR_CODES,
  TOOL_LIMITS,
  TOOL_PARAMS_ERROR_CODES,
  ToolInputError,
  createToolRuntime,
  guardTool,
  openToolSession,
  toolFailure,
  toolSuccess,
  type McpToolDefinition,
  type ToolArguments,
  type ToolCallResult,
  type ToolFailure,
  type ToolParamsErrorCode,
  type ToolRuntime,
  type ToolSession,
  type ToolSessionFailure,
  type ToolSessionSuccess,
  type ToolTextContent,
} from "./tools/context.js";

export { searchDocsTool, SEARCH_DOCS_FIELDS, SEARCH_SOURCE_PRIORITY } from "./tools/search-docs.js";
export type { PackedSearchChunk, SearchPack } from "./tools/search-docs.js";
export { getDocTool, GET_DOC_FIELDS } from "./tools/get-doc.js";
export { listSkillsTool } from "./tools/list-skills.js";
export { listSourcesTool } from "./tools/list-sources.js";
export { getSourceTool, GET_SOURCE_FIELDS, SOURCE_ID_PATTERN } from "./tools/get-source.js";
export { snapshotInfoTool } from "./tools/snapshot-info.js";

export {
  MAX_ECHOED_URI_LENGTH,
  RESOURCE_AUTHORITIES,
  RESOURCE_ERROR_CODES,
  RESOURCE_MIME_TYPES,
  RESOURCE_URI_PREFIX,
  RESOURCE_URI_SCHEME,
  ResourceError,
  isResourceError,
  parseResourceUri,
  type ParsedResourceUri,
  type ResourceAuthority,
  type ResourceContent,
  type ResourceDescriptor,
  type ResourceErrorCode,
  type ResourceKind,
  type ResourceLimits,
  type ResourceProvenance,
  type ResourceReadResult,
} from "./resources/context.js";
export { listResources, readResource } from "./resources/index.js";
export { resolveReferenceResource } from "./resources/references.js";
export { resolveSkillResource } from "./resources/skills.js";
export { resolveSnapshotResource, resolveSourceResource } from "./resources/sources.js";

function isEntryPoint(): boolean {
  const invoked = process.argv[1];
  if (invoked === undefined) return false;
  try {
    return realpathSync(invoked) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  const exitCode = await runMcpServer({
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
  });
  process.exitCode = exitCode;
}
