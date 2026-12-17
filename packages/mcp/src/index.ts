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
  PROTOCOL_ERROR_DATA,
  SERVER_ERROR_RANGE,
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
