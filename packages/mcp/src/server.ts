/**
 * Lifecycle, capabilities and dispatch of the MCP stdio server.
 *
 * Contract (docs/public/API.md §5): JSON-RPC 2.0 over stdio, newline-delimited
 * framing, `initialize` version negotiation, tools and resources capabilities
 * only, the six read-only tools of M3-002, the `nuxt-skills://` resources of
 * M3-003 (`resources/list` and `resources/read`), `ping`, and a clean
 * shutdown on EOF or SIGTERM/SIGINT.
 *
 * The server is read-only and offline: it declares no prompt, sampling,
 * elicitation, logging or experimental capability, opens no socket, writes
 * nothing but protocol messages to stdout and bounded diagnostics to stderr,
 * and only reads the configuration, session and pinned snapshot the tools
 * serve. The snapshot is pinned once when the server is created.
 */
import type { Readable, Writable } from "node:stream";
import {
  MAX_DIAGNOSTIC_LENGTH,
  MAX_IN_FLIGHT_REQUESTS,
  MAX_MESSAGE_BYTES,
  MAX_METHOD_LENGTH,
  MAX_PROTOCOL_VERSION_LENGTH,
  MAX_RESOURCE_BYTES,
  REQUEST_TIMEOUT_MS,
  SHUTDOWN_GRACE_MS,
} from "./limits.js";
import {
  JSON_RPC_ERROR_CODES,
  PROTOCOL_ERROR_DATA,
  boundEchoName,
  classifyMessage,
  errorResponse,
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
  truncateText,
  type IncomingNotification,
  type IncomingRequest,
  type JsonRpcId,
  type JsonRpcResponse,
  type JsonValue,
  type LineFrame,
} from "./protocol.js";
import type { Observability, OpenSnapshotOptions, SpanHandle } from "@nuxt-skills/core";
import {
  TOOL_PARAMS_ERROR_CODES,
  ToolInputError,
  createToolRuntime,
  openToolSession,
} from "./tools/context.js";
import { MCP_TOOLS, findTool } from "./tools/index.js";
import { ResourceError } from "./resources/context.js";
import { listResources, readResource } from "./resources/index.js";

/** Name reported in `initialize.serverInfo` and used as the MCP server name. */
export const MCP_SERVER_NAME = "nuxt-skills";

/** Version reported in `initialize.serverInfo`; kept equal to package.json by a test. */
export const MCP_SERVER_VERSION = "0.1.0";

/**
 * MCP protocol revisions this server implements. Both revisions share the
 * same lifecycle, capabilities and list methods used here; adding a revision
 * requires a compatibility note in docs/public/API.md §5.1 and a test.
 */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = Object.freeze([
  "2025-06-18",
  "2025-11-25",
]);

/**
 * Preferred revision. `initialize` echoes a requested revision it supports and
 * otherwise offers this one, as the MCP lifecycle requires ("If the server does
 * not support the requested version it MUST respond with another version it
 * supports"). Only a malformed `protocolVersion` value is an error.
 */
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

/** `tools/list` payload: metadata and input schema of every registered tool. */
const TOOL_LISTING: readonly JsonValue[] = Object.freeze(
  MCP_TOOLS.map((tool) =>
    Object.freeze({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: tool.annotations,
    }),
  ),
);

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** Methods that may appear in a span attribute; anything else is "unknown". */
const OBSERVED_METHODS: ReadonlySet<string> = new Set([
  "initialize",
  "ping",
  "tools/list",
  "tools/call",
  "resources/list",
  "resources/read",
]);

/** Bounded method label: a request-controlled method never reaches an attribute raw. */
function methodLabel(method: string): string {
  return OBSERVED_METHODS.has(method) ? method : "unknown";
}

/** Bounded tool label: a known tool name, "unknown" or null outside tools/call. */
function toolLabel(params: JsonValue | undefined): string | null {
  if (!isJsonObject(params)) return null;
  const name = params["name"];
  if (typeof name !== "string") return null;
  return findTool(name) === undefined ? "unknown" : name;
}

const STABLE_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** Stable code carried by a JSON-RPC error response, or "MCP_ERROR". */
function errorCodeOf(response: JsonRpcResponse | null): string {
  if (response === null || !("error" in response)) return "MCP_ERROR";
  const data = response.error.data;
  if (isJsonObject(data)) {
    const code = data["code"];
    if (typeof code === "string" && STABLE_ERROR_CODE.test(code)) return code;
  }
  return "MCP_ERROR";
}

/** Stable code of a thrown failure, bounded to the documented label shape. */
function stableErrorCode(error: unknown, fallback: string): string {
  if (error instanceof ToolInputError) return error.code;
  if (error instanceof ResourceError) return error.code;
  if (error !== null && typeof error === "object" && "code" in error) {
    const code: unknown = (error as { readonly code?: unknown }).code;
    if (typeof code === "string" && STABLE_ERROR_CODE.test(code)) return code;
  }
  return fallback;
}

export interface InitializeResult {
  readonly protocolVersion: string;
  readonly capabilities: typeof MCP_CAPABILITIES;
  readonly serverInfo: Readonly<{ name: string; version: string }>;
}

/* ------------------------------------------------------------------ */
/* Handler types                                                       */
/* ------------------------------------------------------------------ */

export interface McpHandlerContext {
  /**
   * Aborted when the request is cancelled by the client, exceeds its timeout,
   * or the server shuts down. A synchronous handler cannot observe it until it
   * yields; the timeout itself cannot preempt synchronous work (API §5.1).
   */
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
  /** Overrides `MAX_RESOURCE_BYTES` (tests and embedders only). */
  readonly maxResourceBytes?: number;
  /**
   * Where the tools pin their snapshot. Resolved once when the server is
   * created; a failure is captured and reported by every tool call instead of
   * being retried. Tests and embedders pass `cwd`/`overrides`; the CLI passes
   * the parsed global flags.
   */
  readonly snapshot?: OpenSnapshotOptions;
  /** Additional handlers, used by embedders and tests; built-ins stay available. */
  readonly handlers?: Readonly<Record<string, McpHandler>>;
  /** Receives bounded diagnostics (never protocol output). */
  readonly onDiagnostic?: (line: string) => void;
  /**
   * Optional local observability recorder. When absent the server records
   * nothing and behaves exactly as before; when present it emits only the
   * catalog events and spans of docs/public/OBSERVABILITY.md.
   */
  readonly observability?: Observability | null;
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
  /**
   * Abort every request currently in flight, clearing its request-timeout
   * timer. A handler that ignores the signal stays pending until it settles on
   * its own; the shutdown deadline in `runMcpServer` decides when to stop
   * waiting. Returns how many requests were aborted.
   */
  abortInFlight(): number;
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

class MalformedProtocolVersionFailure extends Error {
  readonly detail: string;
  constructor(detail: string) {
    super("invalid protocol version");
    this.name = "MalformedProtocolVersionFailure";
    this.detail = detail;
  }
}

class RequestCancelledFailure extends Error {
  constructor() {
    super("request cancelled");
    this.name = "RequestCancelledFailure";
  }
}

class ToolParamsFailure extends Error {
  readonly code: string;
  readonly field: string | null;
  readonly tool: string | null;
  constructor(code: string, detail: string, field: string | null, tool: string | null) {
    super(detail);
    this.name = "ToolParamsFailure";
    this.code = code;
    this.field = field;
    this.tool = tool;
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

/** Printable ASCII (0x20-0x7E): the only characters a version token may hold. */
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;

function initializeResult(params: JsonValue | undefined, serverVersion: string): InitializeResult {
  if (!isJsonObject(params)) {
    throw new InvalidParamsFailure("params must be an object");
  }
  const version = params["protocolVersion"];
  if (version === undefined) {
    throw new InvalidParamsFailure("protocolVersion is required", "protocolVersion");
  }
  if (typeof version !== "string") {
    throw new MalformedProtocolVersionFailure("protocolVersion must be a string");
  }
  if (version.length === 0 || version.length > MAX_PROTOCOL_VERSION_LENGTH) {
    throw new MalformedProtocolVersionFailure(
      `protocolVersion must be 1-${MAX_PROTOCOL_VERSION_LENGTH} characters`,
    );
  }
  if (!PRINTABLE_ASCII.test(version)) {
    throw new MalformedProtocolVersionFailure(
      "protocolVersion must be printable ASCII without control characters",
    );
  }
  optionalObjectParam(params, "capabilities");
  optionalObjectParam(params, "clientInfo");
  return {
    // The lifecycle MUST: echo a supported revision, otherwise offer the
    // latest one this server supports.
    protocolVersion: isSupportedProtocolVersion(version) ? version : LATEST_PROTOCOL_VERSION,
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
    const finish = (): void => {
      settled = true;
      clearTimeout(timer);
      controller.signal.removeEventListener("abort", onAbort);
    };
    // A cancellation aborts with its own reason: settle at once so the slot is
    // released and no response is written, even if the handler ignores the
    // signal. A shutdown abort has no reason: stop the request timer but leave
    // the handler pending, so the shutdown deadline decides whether to wait.
    // Settling there would report a successful drain for a stuck handler.
    function onAbort(): void {
      if (settled) return;
      const reason: unknown = controller.signal.reason;
      if (reason instanceof RequestCancelledFailure) {
        finish();
        reject(reason);
        return;
      }
      clearTimeout(timer);
    }
    controller.signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      if (settled) return;
      finish();
      controller.abort();
      reject(new RequestTimeoutFailure());
    }, timeoutMs);
    if (controller.signal.aborted) clearTimeout(timer);
    Promise.resolve()
      .then(operation)
      .then(
        (value) => {
          if (settled) return;
          finish();
          resolve(value);
        },
        (error: unknown) => {
          if (settled) return;
          finish();
          reject(error instanceof Error ? error : new Error("handler failed"));
        },
      );
  });
}

/** Stable map key of one JSON-RPC id: its type and its value both count. */
function requestKey(id: JsonRpcId): string {
  return typeof id === "number" ? `n:${id}` : `s:${id}`;
}

export function createMcpServer(options: McpServerOptions = {}): McpServer {
  const serverVersion = options.serverVersion ?? MCP_SERVER_VERSION;
  const requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const maxInFlight = options.maxInFlightRequests ?? MAX_IN_FLIGHT_REQUESTS;
  const maxResourceBytes = options.maxResourceBytes ?? MAX_RESOURCE_BYTES;
  const diagnostic = options.onDiagnostic ?? (() => {});
  const observability = options.observability ?? null;
  const toolRuntime = createToolRuntime(openToolSession(options.snapshot ?? {}));
  const handlers = new Map<string, McpHandler>([
    ["initialize", (params) => initializeResult(params, serverVersion)],
    ["ping", (params) => {
      objectParamsOnly(params);
      return {};
    }],
    ["tools/list", (params) => {
      objectParamsOnly(params);
      return { tools: TOOL_LISTING };
    }],
    ["tools/call", (params) => {
      if (!isJsonObject(params)) {
        throw new ToolParamsFailure(
          TOOL_PARAMS_ERROR_CODES.TOOL_ARGUMENT_INVALID,
          "params must be an object",
          "params",
          null,
        );
      }
      for (const key of Object.keys(params).sort(compareStrings)) {
        if (key !== "name" && key !== "arguments" && key !== "_meta") {
          // The key is request-controlled and unbounded: echo it bounded.
          const echoed = boundEchoName(key);
          throw new ToolParamsFailure(
            TOOL_PARAMS_ERROR_CODES.TOOL_ARGUMENT_INVALID,
            `unknown field ${JSON.stringify(echoed)}`,
            echoed,
            null,
          );
        }
      }
      if (params["_meta"] !== undefined && !isJsonObject(params["_meta"])) {
        throw new ToolParamsFailure(
          TOOL_PARAMS_ERROR_CODES.TOOL_ARGUMENT_INVALID,
          "_meta must be an object",
          "_meta",
          null,
        );
      }
      const name = params["name"];
      if (typeof name !== "string" || name.length === 0 || name.length > MAX_METHOD_LENGTH) {
        throw new ToolParamsFailure(
          TOOL_PARAMS_ERROR_CODES.TOOL_ARGUMENT_INVALID,
          `name must be a string of 1-${MAX_METHOD_LENGTH} characters`,
          "name",
          null,
        );
      }
      const tool = findTool(name);
      if (tool === undefined) {
        throw new ToolParamsFailure(
          TOOL_PARAMS_ERROR_CODES.TOOL_NOT_FOUND,
          `unknown tool: ${JSON.stringify(name)}`,
          "name",
          name,
        );
      }
      const rawArguments = params["arguments"];
      if (rawArguments !== undefined && !isJsonObject(rawArguments)) {
        throw new ToolParamsFailure(
          TOOL_PARAMS_ERROR_CODES.TOOL_ARGUMENT_INVALID,
          "arguments must be an object",
          "arguments",
          name,
        );
      }
      try {
        return tool.call(rawArguments ?? {}, toolRuntime) as unknown as JsonValue;
      } catch (error) {
        if (error instanceof ToolInputError) {
          throw new ToolParamsFailure(error.code, error.detail, error.field, name);
        }
        throw error;
      }
    }],
    ["resources/list", (params) => {
      objectParamsOnly(params);
      return { resources: listResources(toolRuntime) as unknown as JsonValue };
    }],
    ["resources/read", (params) => {
      if (!isJsonObject(params)) {
        throw new InvalidParamsFailure("params must be an object");
      }
      for (const key of Object.keys(params).sort(compareStrings)) {
        if (key !== "uri" && key !== "_meta") {
          // The key is request-controlled and unbounded: echo it bounded.
          const echoed = boundEchoName(key);
          throw new InvalidParamsFailure(`unknown field ${JSON.stringify(echoed)}`, echoed);
        }
      }
      if (params["_meta"] !== undefined && !isJsonObject(params["_meta"])) {
        throw new InvalidParamsFailure("_meta must be an object", "_meta");
      }
      const uri = params["uri"];
      if (typeof uri !== "string") {
        throw new InvalidParamsFailure("uri must be a string", "uri");
      }
      return readResource(uri, toolRuntime, {
        maxBytes: maxResourceBytes,
      }) as unknown as JsonValue;
    }],
  ]);
  for (const [name, handler] of Object.entries(options.handlers ?? {})) {
    handlers.set(name, handler);
  }

  let inFlight = 0;
  // Every in-flight controller (shutdown aborts all of them) plus the same
  // controllers keyed by JSON-RPC id, so a cancellation notification can find
  // exactly the request it names; a number 1 and a string "1" are different
  // ids. A duplicated id only ever replaces the cancellation entry, never the
  // shutdown set.
  const controllers = new Set<AbortController>();
  const controllerById = new Map<string, AbortController>();
  const idleWaiters = new Set<() => void>();

  function notifyIdle(): void {
    if (inFlight !== 0) return;
    for (const waiter of idleWaiters) waiter();
    idleWaiters.clear();
  }

  /**
   * One `mcp.request` root span per request plus its catalog events and
   * metrics. Concurrent requests are siblings: the span is passed explicitly
   * instead of relying on a stack. Telemetry never changes the response.
   */
  async function tracedDispatch(request: IncomingRequest): Promise<JsonRpcResponse | null> {
    const method = methodLabel(request.method);
    const tool = request.method === "tools/call" ? toolLabel(request.params) : null;
    let requestSpan: SpanHandle | null = null;
    if (observability !== null) {
      try {
        requestSpan = observability.startSpan("mcp.request", { method, tool }, { parent: null });
        observability.log("mcp.request.started", { method, tool }, { span: requestSpan });
      } catch {
        requestSpan = null;
      }
    }
    let response: JsonRpcResponse | null = null;
    try {
      response = await dispatch(request, requestSpan);
      return response;
    } finally {
      if (observability !== null) {
        try {
          const failed = response === null || "error" in response;
          const errorCode = failed ? errorCodeOf(response) : null;
          if (failed) {
            observability.log(
              "mcp.request.failed",
              { method, errorCode: errorCode ?? "MCP_ERROR" },
              { span: requestSpan },
            );
          } else {
            observability.log("mcp.request.completed", { method, tool }, { span: requestSpan });
          }
          if (requestSpan !== null) {
            const record = requestSpan.finish();
            if (tool !== null) {
              observability.count("nss_mcp_request_total", {
                tool,
                status: failed ? "error" : "ok",
              });
              observability.observe("nss_mcp_request_duration_ms", record.durationMs, { tool });
            }
          }
          if (failed) {
            observability.count("nss_error_total", { code: errorCode ?? "MCP_ERROR" });
          }
        } catch {
          // Telemetry never changes the protocol outcome.
        }
      }
    }
  }

  /** Finish one `mcp.tool` span and its catalog event; never throws. */
  function finishToolSpan(
    span: SpanHandle | null,
    tool: string | null,
    status: "ok" | "error",
    errorCode: string | null,
  ): void {
    if (observability === null || tool === null) return;
    try {
      if (status === "ok") {
        observability.log("mcp.tool.completed", { tool }, { span });
      } else {
        observability.log(
          "mcp.tool.failed",
          { tool, errorCode: errorCode ?? "MCP_TOOL_ERROR" },
          { span },
        );
      }
      span?.finish({ status });
    } catch {
      // Telemetry never changes the protocol outcome.
    }
  }

  async function dispatch(
    request: IncomingRequest,
    requestSpan: SpanHandle | null,
  ): Promise<JsonRpcResponse | null> {
    if (inFlight >= maxInFlight) {
      return serverError(request.id, JSON_RPC_ERROR_CODES.BUSY, "Server busy", {
        code: PROTOCOL_ERROR_DATA.BUSY,
        limit: maxInFlight,
      });
    }
    inFlight += 1;
    const controller = new AbortController();
    const key = requestKey(request.id);
    controllers.add(controller);
    controllerById.set(key, controller);
    try {
      const handler = handlers.get(request.method);
      if (handler === undefined) return methodNotFound(request.id, request.method);
      const tool = request.method === "tools/call" ? toolLabel(request.params) : null;
      let toolSpan: SpanHandle | null = null;
      if (observability !== null && tool !== null) {
        try {
          toolSpan = observability.startSpan("mcp.tool", { tool }, { parent: requestSpan });
        } catch {
          toolSpan = null;
        }
      }
      try {
        const result = await runWithTimeout(
          () => handler(request.params, { signal: controller.signal }),
          requestTimeoutMs,
          controller,
        );
        finishToolSpan(toolSpan, tool, "ok", null);
        return successResponse(request.id, result);
      } catch (error) {
        finishToolSpan(toolSpan, tool, "error", stableErrorCode(error, "MCP_TOOL_ERROR"));
        throw error;
      }
    } catch (error) {
      // A shutdown aborted this request: stay silent instead of reporting a
      // failure the client did not cause. A request timeout is still reported.
      if (controller.signal.aborted && !(error instanceof RequestTimeoutFailure)) {
        return null;
      }
      if (error instanceof RequestTimeoutFailure) {
        return serverError(request.id, JSON_RPC_ERROR_CODES.TIMEOUT, "Request timeout", {
          code: PROTOCOL_ERROR_DATA.TIMEOUT,
          timeoutMs: requestTimeoutMs,
        });
      }
      if (error instanceof MalformedProtocolVersionFailure) {
        return serverError(
          request.id,
          JSON_RPC_ERROR_CODES.PROTOCOL_VERSION_UNSUPPORTED,
          "Invalid protocol version",
          {
            code: PROTOCOL_ERROR_DATA.PROTOCOL_VERSION_INVALID,
            field: "protocolVersion",
            detail: error.detail,
            supported: [...SUPPORTED_PROTOCOL_VERSIONS],
          },
        );
      }
      if (error instanceof ToolParamsFailure) {
        const data: Record<string, JsonValue> = {
          code: error.code,
          detail: error.message,
        };
        if (error.tool !== null) data["tool"] = error.tool;
        // The field can be a request-controlled member name (of params or of a
        // tool's arguments): echo it bounded, never verbatim.
        if (error.field !== null) data["field"] = boundEchoName(error.field);
        return errorResponse(
          request.id,
          JSON_RPC_ERROR_CODES.INVALID_PARAMS,
          "Invalid params",
          data,
        );
      }
      if (error instanceof InvalidParamsFailure) {
        return error.field === undefined
          ? invalidParams(request.id, error.message)
          : invalidParams(request.id, error.message, error.field);
      }
      if (error instanceof ResourceError) {
        return errorResponse(request.id, error.rpcCode, error.rpcMessage, error.data());
      }
      return internalError(request.id);
    } finally {
      controllers.delete(controller);
      // A duplicated id may have replaced this entry with a newer request.
      if (controllerById.get(key) === controller) controllerById.delete(key);
      inFlight -= 1;
      notifyIdle();
    }
  }

  /**
   * `notifications/cancelled` aborts the in-flight request with the named id
   * (MCP cancellation). The abort carries a `RequestCancelledFailure`, so the
   * request settles at once, frees its slot and writes no response even when
   * the handler ignores the signal. An unknown or already completed id is
   * ignored, as the spec allows; a malformed notification is diagnosed only.
   */
  function cancelRequest(params: JsonValue | undefined): void {
    if (!isJsonObject(params)) {
      diagnostic("nuxt-skills mcp: ignoring malformed cancellation (params)");
      return;
    }
    const requestId = params["requestId"];
    if (typeof requestId !== "string" && typeof requestId !== "number") {
      diagnostic("nuxt-skills mcp: ignoring malformed cancellation (requestId)");
      return;
    }
    const controller = controllerById.get(requestKey(requestId));
    if (controller === undefined) return;
    controller.abort(new RequestCancelledFailure());
  }

  function handleNotification(notification: IncomingNotification): void {
    // notifications/initialized completes the handshake and
    // notifications/cancelled aborts a request; neither has a response by
    // contract. Unknown notifications are ignored with a bounded diagnostic:
    // JSON-RPC forbids responding to a notification.
    if (notification.method === "notifications/cancelled") {
      cancelRequest(notification.params);
      return;
    }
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
    return tracedDispatch(message);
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

  function abortInFlight(): number {
    const pending = [...controllers];
    for (const controller of pending) controller.abort();
    return pending.length;
  }

  return Object.freeze({
    get inFlight(): number {
      return inFlight;
    },
    handleValue,
    handleLine,
    drain,
    abortInFlight,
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
  if (oneLine.length <= MAX_DIAGNOSTIC_LENGTH) return oneLine;
  // Truncate on a code point boundary so stderr never receives a lone surrogate.
  return `${truncateText(oneLine, MAX_DIAGNOSTIC_LENGTH - 1)}…`;
}

export interface McpServerIo {
  readonly stdin: Readable;
  readonly stdout: Writable;
  readonly stderr: Writable;
}

/**
 * Kept on the output streams after the runner returns: a write already handed
 * to the kernel can still fail later (EPIPE), and an unhandled 'error' event
 * would crash the process with a stack instead of the mapped exit code.
 */
const ignoreStreamError = (): void => {};

async function writeLine(stream: Writable, line: string): Promise<boolean> {
  try {
    if (stream.destroyed || stream.errored !== null) return false;
    if (stream.write(line)) return true;
    if (stream.destroyed || stream.writableEnded || stream.errored !== null) return false;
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

const EXPIRED = Symbol("shutdown-deadline-expired");
const FAILED = Symbol("transport-failed");

type ShutdownReason = "signal" | "eof";

/**
 * Run the stdio server until EOF or a signal. Returns 0 for a clean shutdown,
 * 1 for a transport failure or a request that did not settle within
 * `SHUTDOWN_GRACE_MS`. Reads stdin only; writes protocol messages to stdout
 * and bounded diagnostics to stderr.
 *
 * Shutdown is deadline-driven. EOF or a signal aborts the request in flight
 * (clearing its request timer) and starts one grace timer. Every awaited read,
 * dispatch and write is raced against that deadline: work that settles first
 * is written normally and the server exits 0; when the deadline wins, no
 * further protocol output is produced and the server returns 1. A handler
 * that ignores its abort signal cannot hold the server past the deadline, but
 * any timer or handle it created itself can still delay process exit until it
 * is released (M3-005 owns that hardening).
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
  const observability = options.observability ?? null;
  let streamFailed = false;
  let readerError: unknown = null;
  let shutdownReason: ShutdownReason | null = null;
  let graceTimer: NodeJS.Timeout | undefined;
  let resolveExpired: () => void = () => {};
  const expired = new Promise<typeof EXPIRED>((resolve) => {
    resolveExpired = () => resolve(EXPIRED);
  });
  let resolveFailure: () => void = () => {};
  const failed = new Promise<typeof FAILED>((resolve) => {
    resolveFailure = () => resolve(FAILED);
  });

  /** Emit the one shutdown event, flush the sinks and return the exit code. */
  const finishServer = (exitCode: number): number => {
    if (observability !== null) {
      try {
        observability.log("mcp.server.shutdown", {
          reason: shutdownReason ?? "none",
          exitCode,
        });
        observability.flush();
      } catch {
        // Telemetry never changes the server outcome.
      }
    }
    return exitCode;
  };

  const beginShutdown = (reason: ShutdownReason): void => {
    if (shutdownReason !== null) {
      // A signal during an EOF drain upgrades to an immediate stop.
      if (reason === "signal" && shutdownReason === "eof") {
        shutdownReason = "signal";
        server.abortInFlight();
        io.stdin.destroy();
      }
      return;
    }
    shutdownReason = reason;
    graceTimer = setTimeout(() => {
      // The deadline owns the final abort: it clears the request timer of a
      // handler that ignored the earlier signal or the EOF drain.
      server.abortInFlight();
      resolveExpired();
    }, SHUTDOWN_GRACE_MS);
    if (reason === "signal") {
      server.abortInFlight();
      io.stdin.destroy();
    }
    // EOF does not abort: API §5.1 drains accepted requests. The deadline
    // still bounds the drain and aborts whatever is left when it expires.
  };

  const onSignal = (): void => {
    beginShutdown("signal");
  };
  const onStreamError = (): void => {
    if (streamFailed) return;
    streamFailed = true;
    try {
      io.stderr.write("nuxt-skills mcp: output stream failed\n");
    } catch {
      // stderr is gone too.
    }
    // A dead stdout/stderr is fatal: stop reading, wake every pending race
    // and clear the request timer so the process can exit promptly.
    server.abortInFlight();
    resolveFailure();
    io.stdin.destroy();
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  io.stdout.on("error", onStreamError);
  io.stderr.on("error", onStreamError);

  const raceStop = async <T>(
    operation: Promise<T>,
  ): Promise<T | typeof EXPIRED | typeof FAILED> => Promise.race([operation, expired, failed]);

  const isStop = (value: unknown): value is typeof EXPIRED | typeof FAILED =>
    value === EXPIRED || value === FAILED;

  const iterator = readLineFrames(io.stdin)[Symbol.asyncIterator]();
  const queuedFrames: LineFrame[] = [];
  let readerDone = false;
  let lookahead: Promise<void> | null = null;

  // Read exactly one frame ahead so EOF is observed even while a request is
  // being dispatched. The buffered frame is bounded by MAX_LINE_BYTES.
  const startLookahead = (): void => {
    if (lookahead !== null || readerDone) return;
    lookahead = iterator.next().then(
      (next) => {
        lookahead = null;
        if (next.done) {
          readerDone = true;
          beginShutdown("eof");
        } else {
          queuedFrames.push(next.value);
        }
      },
      (error: unknown) => {
        lookahead = null;
        readerDone = true;
        readerError = error;
      },
    );
  };

  try {
    startLookahead();
    while (true) {
      if (shutdownReason === "signal") break;
      if (streamFailed) return finishServer(1);
      const frame = queuedFrames.shift();
      if (frame === undefined) {
        if (readerDone) break;
        if (lookahead !== null && isStop(await raceStop(lookahead))) return finishServer(1);
        continue;
      }
      startLookahead();
      if (frame.kind === "too-large") {
        const response = invalidRequest(null, {
          code: PROTOCOL_ERROR_DATA.REQUEST_TOO_LARGE,
          limit: MAX_MESSAGE_BYTES,
        });
        const oversized = await raceStop(writeLine(io.stdout, serializeMessage(response)));
        if (isStop(oversized) || oversized === false) return finishServer(1);
        continue;
      }
      if (frame.kind === "invalid-utf8") {
        const decoded = await raceStop(writeLine(io.stdout, serializeMessage(parseError())));
        if (isStop(decoded) || decoded === false) return finishServer(1);
        continue;
      }
      if (frame.text.trim() === "") continue;
      const response = await raceStop(server.handleLine(frame.text));
      if (isStop(response)) return finishServer(1);
      if (response !== null) {
        const written = await raceStop(writeLine(io.stdout, response));
        if (isStop(written) || written === false) return finishServer(1);
      }
    }
    // A destroyed stdin rejects after a signal; that is the requested stop,
    // not a transport failure. A real read error before any shutdown is.
    if (readerError !== null && shutdownReason === null) {
      const detail = readerError instanceof Error ? readerError.message : "unknown transport error";
      diagnose(`nuxt-skills mcp: transport failure: ${detail}`);
      return finishServer(1);
    }
    return finishServer(streamFailed ? 1 : 0);
  } finally {
    if (graceTimer !== undefined) clearTimeout(graceTimer);
    process.removeListener("SIGTERM", onSignal);
    process.removeListener("SIGINT", onSignal);
    io.stdout.removeListener("error", onStreamError);
    io.stderr.removeListener("error", onStreamError);
    if (io.stdout.listenerCount("error") === 0) io.stdout.on("error", ignoreStreamError);
    if (io.stderr.listenerCount("error") === 0) io.stderr.on("error", ignoreStreamError);
  }
}
