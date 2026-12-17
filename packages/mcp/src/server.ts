/**
 * Lifecycle, capabilities and dispatch of the MCP stdio server.
 *
 * Contract (docs/public/API.md §5): JSON-RPC 2.0 over stdio, newline-delimited
 * framing, `initialize` version negotiation, tools and resources capabilities
 * only, empty `tools/list` and `resources/list` before M3-002/003, `ping`,
 * and a clean shutdown on EOF or SIGTERM/SIGINT.
 *
 * The server is read-only and offline in this milestone: it declares no
 * prompt, sampling, elicitation, logging or experimental capability, opens no
 * file, opens no socket and writes nothing but protocol messages to stdout and
 * bounded diagnostics to stderr.
 */
import type { Readable, Writable } from "node:stream";
import {
  MAX_DIAGNOSTIC_LENGTH,
  MAX_IN_FLIGHT_REQUESTS,
  MAX_MESSAGE_BYTES,
  MAX_PROTOCOL_VERSION_LENGTH,
  REQUEST_TIMEOUT_MS,
  SHUTDOWN_GRACE_MS,
} from "./limits.js";
import {
  JSON_RPC_ERROR_CODES,
  PROTOCOL_ERROR_DATA,
  classifyMessage,
  internalError,
  invalidParams,
  invalidRequest,
  isJsonObject,
  methodNotFound,
  parseError,
  parseMessageLine,
  readLineFrames,
  serializeMessage,
  serverError,
  successResponse,
  type IncomingNotification,
  type IncomingRequest,
  type JsonRpcResponse,
  type JsonValue,
} from "./protocol.js";

/** Name reported in `initialize.serverInfo` and used as the MCP server name. */
export const MCP_SERVER_NAME = "nuxt-skills";

/** Version reported in `initialize.serverInfo`; kept equal to package.json by a test. */
export const MCP_SERVER_VERSION = "0.0.0";

/**
 * MCP protocol revisions this server implements. Both revisions share the
 * same lifecycle, capabilities and list methods used here; adding a revision
 * requires a compatibility note in docs/public/API.md §5.1 and a test.
 */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = Object.freeze([
  "2025-06-18",
  "2025-11-25",
]);

/** Preferred revision: the server echoes the client's supported revision. */
export const LATEST_PROTOCOL_VERSION = "2025-11-25";

export function isSupportedProtocolVersion(value: string): boolean {
  return SUPPORTED_PROTOCOL_VERSIONS.includes(value);
}

/**
 * Declared capabilities: tools and resources only. There is deliberately no
 * prompts, sampling, elicitation, logging or experimental member.
 */
export const MCP_CAPABILITIES = Object.freeze({
  tools: Object.freeze({ listChanged: false }),
  resources: Object.freeze({ subscribe: false, listChanged: false }),
} as const);

export interface InitializeResult {
  readonly protocolVersion: string;
  readonly capabilities: typeof MCP_CAPABILITIES;
  readonly serverInfo: Readonly<{ name: string; version: string }>;
}

/* ------------------------------------------------------------------ */
/* Handler types                                                       */
/* ------------------------------------------------------------------ */

export interface McpHandlerContext {
  /** Aborted when the request exceeds its timeout or the server shuts down. */
  readonly signal: AbortSignal;
}

export type McpHandler = (
  params: JsonValue | undefined,
  context: McpHandlerContext,
) => JsonValue | Promise<JsonValue>;

export interface McpServerOptions {
  /** Overrides `MCP_SERVER_VERSION` for an embedder that owns the version. */
  readonly serverVersion?: string;
  /** Overrides `REQUEST_TIMEOUT_MS` (tests and embedders only). */
  readonly requestTimeoutMs?: number;
  /** Overrides `MAX_IN_FLIGHT_REQUESTS` (tests and embedders only). */
  readonly maxInFlightRequests?: number;
  /** Additional handlers, used by embedders and tests; built-ins stay available. */
  readonly handlers?: Readonly<Record<string, McpHandler>>;
  /** Receives bounded diagnostics (never protocol output). */
  readonly onDiagnostic?: (line: string) => void;
}

export interface McpServer {
  /** Requests currently being dispatched. */
  readonly inFlight: number;
  /** Handle one parsed JSON value; returns the response or null for no response. */
  handleValue(value: unknown): Promise<JsonRpcResponse | null>;
  /** Parse and handle one line; returns the serialized response or null. */
  handleLine(line: string): Promise<string | null>;
  /** Wait until no request is in flight or the timeout expires; true if idle. */
  drain(timeoutMs: number): Promise<boolean>;
}

/* ------------------------------------------------------------------ */
/* Internal failure types                                              */
/* ------------------------------------------------------------------ */

class InvalidParamsFailure extends Error {
  readonly field: string | undefined;
  constructor(detail: string, field?: string) {
    super(detail);
    this.name = "InvalidParamsFailure";
    this.field = field;
  }
}

class ProtocolVersionFailure extends Error {
  readonly requested: string;
  constructor(requested: string) {
    super("unsupported protocol version");
    this.name = "ProtocolVersionFailure";
    this.requested = requested;
  }
}

class RequestTimeoutFailure extends Error {
  constructor() {
    super("request timeout");
    this.name = "RequestTimeoutFailure";
  }
}

/* ------------------------------------------------------------------ */
/* Handlers                                                            */
/* ------------------------------------------------------------------ */

function optionalObjectParam(
  params: { readonly [key: string]: unknown },
  name: string,
): void {
  const value = params[name];
  if (value !== undefined && !isJsonObject(value)) {
    throw new InvalidParamsFailure(`${name} must be an object`, name);
  }
}

function initializeResult(params: JsonValue | undefined, serverVersion: string): InitializeResult {
  if (!isJsonObject(params)) {
    throw new InvalidParamsFailure("params must be an object");
  }
  const version = params["protocolVersion"];
  if (typeof version !== "string") {
    throw new InvalidParamsFailure("protocolVersion must be a string", "protocolVersion");
  }
  if (version.length === 0 || version.length > MAX_PROTOCOL_VERSION_LENGTH) {
    throw new InvalidParamsFailure(
      `protocolVersion must be 1-${MAX_PROTOCOL_VERSION_LENGTH} characters`,
      "protocolVersion",
    );
  }
  if (!isSupportedProtocolVersion(version)) {
    throw new ProtocolVersionFailure(version);
  }
  optionalObjectParam(params, "capabilities");
  optionalObjectParam(params, "clientInfo");
  return {
    protocolVersion: version,
    capabilities: MCP_CAPABILITIES,
    serverInfo: Object.freeze({ name: MCP_SERVER_NAME, version: serverVersion }),
  };
}

function objectParamsOnly(params: JsonValue | undefined): void {
  if (params !== undefined && !isJsonObject(params)) {
    throw new InvalidParamsFailure("params must be an object");
  }
}

/* ------------------------------------------------------------------ */
/* Server                                                              */
/* ------------------------------------------------------------------ */

function runWithTimeout(
  operation: () => JsonValue | Promise<JsonValue>,
  timeoutMs: number,
  controller: AbortController,
): Promise<JsonValue> {
  return new Promise<JsonValue>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      controller.abort();
      reject(new RequestTimeoutFailure());
    }, timeoutMs);
    Promise.resolve()
      .then(operation)
      .then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error instanceof Error ? error : new Error("handler failed"));
        },
      );
  });
}

export function createMcpServer(options: McpServerOptions = {}): McpServer {
  const serverVersion = options.serverVersion ?? MCP_SERVER_VERSION;
  const requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const maxInFlight = options.maxInFlightRequests ?? MAX_IN_FLIGHT_REQUESTS;
  const diagnostic = options.onDiagnostic ?? (() => {});
  const handlers = new Map<string, McpHandler>([
    ["initialize", (params) => initializeResult(params, serverVersion)],
    ["ping", (params) => {
      objectParamsOnly(params);
      return {};
    }],
    ["tools/list", (params) => {
      objectParamsOnly(params);
      return { tools: [] };
    }],
    ["resources/list", (params) => {
      objectParamsOnly(params);
      return { resources: [] };
    }],
  ]);
  for (const [name, handler] of Object.entries(options.handlers ?? {})) {
    handlers.set(name, handler);
  }

  let inFlight = 0;
  const idleWaiters = new Set<() => void>();

  function notifyIdle(): void {
    if (inFlight !== 0) return;
    for (const waiter of idleWaiters) waiter();
    idleWaiters.clear();
  }

  async function dispatch(request: IncomingRequest): Promise<JsonRpcResponse> {
    if (inFlight >= maxInFlight) {
      return serverError(request.id, JSON_RPC_ERROR_CODES.BUSY, "Server busy", {
        code: PROTOCOL_ERROR_DATA.BUSY,
        limit: maxInFlight,
      });
    }
    inFlight += 1;
    const controller = new AbortController();
    try {
      const handler = handlers.get(request.method);
      if (handler === undefined) return methodNotFound(request.id, request.method);
      const result = await runWithTimeout(
        () => handler(request.params, { signal: controller.signal }),
        requestTimeoutMs,
        controller,
      );
      return successResponse(request.id, result);
    } catch (error) {
      if (error instanceof RequestTimeoutFailure) {
        return serverError(request.id, JSON_RPC_ERROR_CODES.TIMEOUT, "Request timeout", {
          code: PROTOCOL_ERROR_DATA.TIMEOUT,
          timeoutMs: requestTimeoutMs,
        });
      }
      if (error instanceof ProtocolVersionFailure) {
        return serverError(
          request.id,
          JSON_RPC_ERROR_CODES.PROTOCOL_VERSION_UNSUPPORTED,
          "Unsupported protocol version",
          {
            code: PROTOCOL_ERROR_DATA.PROTOCOL_VERSION_UNSUPPORTED,
            requested: error.requested,
            supported: [...SUPPORTED_PROTOCOL_VERSIONS],
          },
        );
      }
      if (error instanceof InvalidParamsFailure) {
        return error.field === undefined
          ? invalidParams(request.id, error.message)
          : invalidParams(request.id, error.message, error.field);
      }
      return internalError(request.id);
    } finally {
      inFlight -= 1;
      notifyIdle();
    }
  }

  function handleNotification(notification: IncomingNotification): void {
    // notifications/initialized completes the handshake; it has no response
    // by contract. Unknown notifications are ignored with a bounded
    // diagnostic: JSON-RPC forbids responding to a notification.
    if (notification.method !== "notifications/initialized") {
      diagnostic(`nuxt-skills mcp: ignoring notification: ${notification.method}`);
    }
  }

  async function handleValue(value: unknown): Promise<JsonRpcResponse | null> {
    const classification = classifyMessage(value);
    if (!classification.ok) {
      // A message with a method and no id is a notification by shape, and
      // JSON-RPC forbids replying to a notification even when it is
      // malformed: the error is diagnosed on stderr instead.
      if (isJsonObject(value) && Object.hasOwn(value, "method") && !Object.hasOwn(value, "id")) {
        diagnostic("nuxt-skills mcp: ignoring malformed notification");
        return null;
      }
      return classification.response;
    }
    const message = classification.message;
    if (message.kind === "notification") {
      handleNotification(message);
      return null;
    }
    if (message.kind === "response") {
      // The skeleton never sends server-initiated requests, so a response has
      // no matching id. It is ignored; there is nothing to respond to.
      diagnostic(`nuxt-skills mcp: ignoring response for unknown id: ${String(message.id)}`);
      return null;
    }
    return dispatch(message);
  }

  async function handleLine(line: string): Promise<string | null> {
    const parsed = parseMessageLine(line);
    if (!parsed.ok) return serializeMessage(parsed.response);
    const response = await handleValue(parsed.value);
    return response === null ? null : serializeMessage(response);
  }

  function drain(timeoutMs: number): Promise<boolean> {
    if (inFlight === 0) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const waiter = (): void => {
        clearTimeout(timer);
        idleWaiters.delete(waiter);
        resolve(true);
      };
      const timer = setTimeout(() => {
        idleWaiters.delete(waiter);
        resolve(false);
      }, timeoutMs);
      idleWaiters.add(waiter);
    });
  }

  return Object.freeze({
    get inFlight(): number {
      return inFlight;
    },
    handleValue,
    handleLine,
    drain,
  });
}

/* ------------------------------------------------------------------ */
/* Stdio runner                                                        */
/* ------------------------------------------------------------------ */

/** C0/C1 controls, DEL and line/paragraph separators never reach stderr raw. */
function isUnsafeDiagnosticCodePoint(codePoint: number): boolean {
  return (
    codePoint <= 0x1f ||
    (codePoint >= 0x7f && codePoint <= 0x9f) ||
    codePoint === 0x2028 ||
    codePoint === 0x2029
  );
}

/** Bound one diagnostic to a single printable line. */
export function boundDiagnostic(text: string): string {
  const oneLine = [...text]
    .map((character) =>
      isUnsafeDiagnosticCodePoint(character.codePointAt(0) ?? 0) ? " " : character,
    )
    .join("");
  return oneLine.length <= MAX_DIAGNOSTIC_LENGTH
    ? oneLine
    : `${oneLine.slice(0, MAX_DIAGNOSTIC_LENGTH - 1)}…`;
}

export interface McpServerIo {
  readonly stdin: Readable;
  readonly stdout: Writable;
  readonly stderr: Writable;
}

async function writeLine(stream: Writable, line: string): Promise<boolean> {
  try {
    if (stream.write(line)) return true;
    if (stream.destroyed || stream.writableEnded) return false;
    return await new Promise<boolean>((resolve) => {
      const cleanup = (): void => {
        stream.off("drain", onDrain);
        stream.off("error", onError);
        stream.off("close", onClose);
      };
      const onDrain = (): void => {
        cleanup();
        resolve(true);
      };
      const onError = (): void => {
        cleanup();
        resolve(false);
      };
      const onClose = (): void => {
        cleanup();
        resolve(false);
      };
      stream.once("drain", onDrain);
      stream.once("error", onError);
      stream.once("close", onClose);
    });
  } catch {
    return false;
  }
}

/**
 * Run the stdio server until EOF or a signal. Returns 0 for a clean shutdown,
 * 1 for a transport failure or an undrained request. Reads stdin only; writes
 * protocol messages to stdout and bounded diagnostics to stderr.
 */
export async function runMcpServer(io: McpServerIo, options: McpServerOptions = {}): Promise<number> {
  const diagnose = (line: string): void => {
    try {
      io.stderr.write(`${boundDiagnostic(line)}\n`);
    } catch {
      // stderr is gone: there is nowhere left to report.
    }
  };
  const server = createMcpServer({ ...options, onDiagnostic: diagnose });
  let signalled = false;
  let streamFailed = false;
  const onSignal = (): void => {
    signalled = true;
    io.stdin.destroy();
  };
  const onStreamError = (): void => {
    streamFailed = true;
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  io.stdout.on("error", onStreamError);
  io.stderr.on("error", onStreamError);

  try {
    for await (const frame of readLineFrames(io.stdin)) {
      if (frame.kind === "too-large") {
        const response = invalidRequest(null, {
          code: PROTOCOL_ERROR_DATA.REQUEST_TOO_LARGE,
          limit: MAX_MESSAGE_BYTES,
        });
        if (!(await writeLine(io.stdout, serializeMessage(response)))) return 1;
        continue;
      }
      if (frame.kind === "invalid-utf8") {
        if (!(await writeLine(io.stdout, serializeMessage(parseError())))) return 1;
        continue;
      }
      if (frame.text.trim() === "") continue;
      const response = await server.handleLine(frame.text);
      if (response !== null && !(await writeLine(io.stdout, response))) return 1;
      if (signalled) break;
    }
    const drained = await server.drain(SHUTDOWN_GRACE_MS);
    return drained && !streamFailed ? 0 : 1;
  } catch (error) {
    if (!signalled) {
      const detail = error instanceof Error ? error.message : "unknown transport error";
      diagnose(`nuxt-skills mcp: transport failure: ${detail}`);
      await server.drain(SHUTDOWN_GRACE_MS);
      return 1;
    }
    const drained = await server.drain(SHUTDOWN_GRACE_MS);
    return drained && !streamFailed ? 0 : 1;
  } finally {
    process.removeListener("SIGTERM", onSignal);
    process.removeListener("SIGINT", onSignal);
    io.stdout.removeListener("error", onStreamError);
    io.stderr.removeListener("error", onStreamError);
  }
}
