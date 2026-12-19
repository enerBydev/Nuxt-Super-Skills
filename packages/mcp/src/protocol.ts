/**
 * JSON-RPC 2.0 framing, strict parsing and stable error objects for the MCP
 * stdio server.
 *
 * Framing (docs/public/API.md §5.1): the transport is stdio and every message
 * is exactly one line of UTF-8 JSON terminated by LF. A CR immediately before
 * the LF is tolerated and stripped; the JSON itself never contains a raw
 * newline (JSON strings escape them). A final line without LF is accepted at
 * EOF. Empty and whitespace-only lines are not messages and are ignored by the
 * server. JSON-RPC batches (a top-level array) are not supported by MCP and are
 * rejected with one -32600 response.
 *
 * Parsing is strict and bounded: the line is limited to
 * `MAX_MESSAGE_BYTES` bytes, must be valid UTF-8, must be valid JSON and must
 * not nest deeper than `MAX_NESTING_DEPTH`. Known members are strictly typed;
 * unknown members are ignored for forward compatibility. Lookups use
 * `Object.hasOwn`/Maps, so a member named `__proto__` or `constructor` is
 * only ever a string.
 *
 * Every error response has the same field order: `jsonrpc`, `id`, `error`,
 * and inside the error `code`, `message`, optional `data`. `data.code` is
 * the stable machine code; the human message is the JSON-RPC standard text.
 */
import {
  MAX_ID_LENGTH,
  MAX_LINE_BYTES,
  MAX_MESSAGE_BYTES,
  MAX_METHOD_LENGTH,
  MAX_NESTING_DEPTH,
} from "./limits.js";

/** The only JSON-RPC version this server speaks. */
export const JSONRPC_VERSION = "2.0";

export type JsonRpcId = string | number;

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: JsonValue;
}

export interface JsonRpcSuccessResponse {
  readonly jsonrpc: typeof JSONRPC_VERSION;
  readonly id: JsonRpcId | null;
  readonly result: JsonValue;
}

export interface JsonRpcErrorResponse {
  readonly jsonrpc: typeof JSONRPC_VERSION;
  readonly id: JsonRpcId | null;
  readonly error: JsonRpcErrorObject;
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

/** Standard JSON-RPC codes plus the ones this server defines. */
export const JSON_RPC_ERROR_CODES = Object.freeze({
  /** -32700: the line is not JSON. */
  PARSE_ERROR: -32700,
  /** -32600: valid JSON but not a JSON-RPC request/notification/response. */
  INVALID_REQUEST: -32600,
  /** -32601: well-formed request for a method this server does not implement. */
  METHOD_NOT_FOUND: -32601,
  /** -32602: well-formed request whose params do not match the method. */
  INVALID_PARAMS: -32602,
  /** -32603: the handler failed unexpectedly. */
  INTERNAL_ERROR: -32603,
  /**
   * -32001: the protocol-version error code. It now reports only a malformed
   * `protocolVersion` (data code `PROTOCOL_VERSION_INVALID`); a well-formed
   * revision this server does not implement is counter-offered in a normal
   * `initialize` result, never an error. The key keeps its historical name.
   */
  PROTOCOL_VERSION_UNSUPPORTED: -32001,
  /** -32002: more than `MAX_IN_FLIGHT_REQUESTS` requests are in flight. */
  BUSY: -32002,
  /** -32003: a request exceeded `REQUEST_TIMEOUT_MS`. */
  TIMEOUT: -32003,
} as const);

export type JsonRpcErrorCode =
  (typeof JSON_RPC_ERROR_CODES)[keyof typeof JSON_RPC_ERROR_CODES];

/**
 * JSON-RPC reserves -32000..-32099 for implementation-defined server errors.
 * This server uses -32001, -32002 and -32003 (see JSON_RPC_ERROR_CODES); the
 * rest stays unassigned.
 */
export const SERVER_ERROR_RANGE = Object.freeze({ MIN: -32099, MAX: -32000 } as const);

/** Stable machine codes carried in `error.data.code`. */
export const PROTOCOL_ERROR_DATA = Object.freeze({
  REQUEST_TOO_LARGE: "REQUEST_TOO_LARGE",
  REQUEST_TOO_DEEP: "REQUEST_TOO_DEEP",
  INVALID_UTF8: "INVALID_UTF8",
  BATCH_NOT_SUPPORTED: "BATCH_NOT_SUPPORTED",
  INVALID_REQUEST: "INVALID_REQUEST",
  INVALID_ID: "INVALID_ID",
  INVALID_METHOD: "INVALID_METHOD",
  INVALID_PARAMS: "INVALID_PARAMS",
  METHOD_NOT_FOUND: "METHOD_NOT_FOUND",
  INTERNAL_ERROR: "INTERNAL_ERROR",
  PROTOCOL_VERSION_INVALID: "PROTOCOL_VERSION_INVALID",
  BUSY: "BUSY",
  TIMEOUT: "TIMEOUT",
} as const);

export type ProtocolErrorDataCode =
  (typeof PROTOCOL_ERROR_DATA)[keyof typeof PROTOCOL_ERROR_DATA];

/* ------------------------------------------------------------------ */
/* Error and response construction                                     */
/* ------------------------------------------------------------------ */

export function errorResponse(
  id: JsonRpcId | null,
  code: number,
  message: string,
  data?: JsonValue,
): JsonRpcErrorResponse {
  const error: JsonRpcErrorObject =
    data === undefined ? { code, message } : { code, message, data };
  return Object.freeze({ jsonrpc: JSONRPC_VERSION, id, error: Object.freeze(error) });
}

export function successResponse(id: JsonRpcId, result: JsonValue): JsonRpcSuccessResponse {
  return Object.freeze({ jsonrpc: JSONRPC_VERSION, id, result });
}

/** -32700, id null: the line is not valid JSON (or not valid UTF-8). */
export function parseError(): JsonRpcErrorResponse {
  return errorResponse(null, JSON_RPC_ERROR_CODES.PARSE_ERROR, "Parse error");
}

/** -32600: the value is JSON but not a JSON-RPC message. */
export function invalidRequest(
  id: JsonRpcId | null = null,
  data?: JsonValue,
): JsonRpcErrorResponse {
  return errorResponse(id, JSON_RPC_ERROR_CODES.INVALID_REQUEST, "Invalid Request", data);
}

/** -32601: the request names a method this server does not implement. */
export function methodNotFound(id: JsonRpcId, method: string): JsonRpcErrorResponse {
  return errorResponse(id, JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND, "Method not found", {
    code: PROTOCOL_ERROR_DATA.METHOD_NOT_FOUND,
    method,
  });
}

/** -32602: the method exists but its params do not match. */
export function invalidParams(
  id: JsonRpcId | null,
  detail: string,
  field?: string,
): JsonRpcErrorResponse {
  const data: JsonValue =
    field === undefined
      ? { code: PROTOCOL_ERROR_DATA.INVALID_PARAMS, detail }
      : { code: PROTOCOL_ERROR_DATA.INVALID_PARAMS, field, detail };
  return errorResponse(id, JSON_RPC_ERROR_CODES.INVALID_PARAMS, "Invalid params", data);
}

/** -32603: the handler failed; the message never carries a stack or host path. */
export function internalError(id: JsonRpcId): JsonRpcErrorResponse {
  return errorResponse(id, JSON_RPC_ERROR_CODES.INTERNAL_ERROR, "Internal error", {
    code: PROTOCOL_ERROR_DATA.INTERNAL_ERROR,
  });
}

/** One error in the documented server range (-32000..-32099). */
export function serverError(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: JsonValue,
): JsonRpcErrorResponse {
  if (code < SERVER_ERROR_RANGE.MIN || code > SERVER_ERROR_RANGE.MAX) {
    throw new RangeError(`server error code out of range: ${code}`);
  }
  return errorResponse(id, code, message, data);
}

/**
 * Serialize one response as exactly one LF-terminated line. Field order is
 * deterministic because the objects are built by these constructors.
 */
export function serializeMessage(message: JsonRpcResponse): string {
  return `${JSON.stringify(message)}\n`;
}

/* ------------------------------------------------------------------ */
/* Bounded echoes                                                      */
/* ------------------------------------------------------------------ */

/**
 * Longest prefix of `text` with at most `max` UTF-16 code units that never
 * ends in the middle of a surrogate pair: a truncated echo must stay valid
 * text. Returns `text` unchanged when it already fits.
 */
export function truncateText(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 0) return "";
  const last = text.charCodeAt(max - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? max - 1 : max;
  return text.slice(0, end);
}

/**
 * Maximum length of a request-derived name echoed back in an error response.
 * Ids and method names already have grammar bounds; an unknown object member
 * has none (its key may be as long as the whole request line), so it is
 * bounded here instead of being echoed verbatim. This is an echo bound, not a
 * protocol limit: it changes no accepted input.
 */
export const MAX_ECHOED_NAME_LENGTH = 128;

/** Bound one request-derived name for an error, marking truncation with "…". */
export function boundEchoName(text: string): string {
  if (text.length <= MAX_ECHOED_NAME_LENGTH) return text;
  return `${truncateText(text, MAX_ECHOED_NAME_LENGTH - 1)}…`;
}

/* ------------------------------------------------------------------ */
/* Depth measurement                                                   */
/* ------------------------------------------------------------------ */

/**
 * Maximum nesting depth of a JSON value: the top-level value is depth 1 and
 * every array element or object member is one deeper. Iterative, so a hostile
 * deep value cannot exhaust the call stack.
 */
export function jsonDepth(value: unknown): number {
  let maximum = 0;
  const stack: Array<readonly [unknown, number]> = [[value, 1]];
  while (stack.length > 0) {
    const entry = stack.pop();
    if (entry === undefined) break;
    const [current, depth] = entry;
    if (depth > maximum) maximum = depth;
    if (Array.isArray(current)) {
      for (const item of current) stack.push([item, depth + 1]);
    } else if (typeof current === "object" && current !== null) {
      for (const item of Object.values(current)) stack.push([item, depth + 1]);
    }
  }
  return maximum;
}

function isJsonWhitespace(character: string | undefined): boolean {
  return character === " " || character === "\t" || character === "\n" || character === "\r";
}

/**
 * True when a JSON text can only be deeper than `maxDepth`, decided without
 * parsing: string contents and escapes are skipped, so a bracket inside a
 * string never counts. For valid JSON it agrees exactly with
 * `jsonDepth(JSON.parse(text)) > maxDepth`: a container entered at `maxDepth`
 * is accepted only when it is empty, because any child is one level deeper.
 * Malformed text is left to `JSON.parse`; this scan never throws.
 */
function exceedsJsonDepth(text: string, maxDepth: number): boolean {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      continue;
    }
    if (character === "[" || character === "{") {
      depth += 1;
      if (depth > maxDepth) return true;
      if (depth === maxDepth) {
        let next = index + 1;
        while (isJsonWhitespace(text[next])) next += 1;
        if (text[next] !== (character === "[" ? "]" : "}")) return true;
      }
      continue;
    }
    if ((character === "]" || character === "}") && depth > 0) depth -= 1;
  }
  return false;
}

function tooDeep(): JsonRpcErrorResponse {
  return invalidRequest(null, {
    code: PROTOCOL_ERROR_DATA.REQUEST_TOO_DEEP,
    limit: MAX_NESTING_DEPTH,
  });
}

/* ------------------------------------------------------------------ */
/* Line parsing                                                        */
/* ------------------------------------------------------------------ */

export type ParsedLine =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly response: JsonRpcErrorResponse };

/**
 * Parse one line into a JSON value under the documented size and depth
 * limits. The byte bound is checked first, then the depth bound is scanned on
 * the text so an over-deep line is rejected before `JSON.parse` allocates
 * anything; the parsed value is measured again as defense in depth. A failure
 * always produces the stable error response, never an exception.
 */
export function parseMessageLine(line: string): ParsedLine {
  if (Buffer.byteLength(line, "utf8") > MAX_MESSAGE_BYTES) {
    return {
      ok: false,
      response: invalidRequest(null, {
        code: PROTOCOL_ERROR_DATA.REQUEST_TOO_LARGE,
        limit: MAX_MESSAGE_BYTES,
      }),
    };
  }
  if (exceedsJsonDepth(line, MAX_NESTING_DEPTH)) {
    return { ok: false, response: tooDeep() };
  }
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return { ok: false, response: parseError() };
  }
  if (jsonDepth(value) > MAX_NESTING_DEPTH) {
    return { ok: false, response: tooDeep() };
  }
  return { ok: true, value };
}

/* ------------------------------------------------------------------ */
/* Message classification                                              */
/* ------------------------------------------------------------------ */

export interface IncomingRequest {
  readonly kind: "request";
  readonly id: JsonRpcId;
  readonly method: string;
  readonly params?: JsonValue;
}

export interface IncomingNotification {
  readonly kind: "notification";
  readonly method: string;
  readonly params?: JsonValue;
}

export interface IncomingResponse {
  readonly kind: "response";
  readonly id: JsonRpcId;
  readonly payload: "result" | "error";
}

export type IncomingMessage = IncomingRequest | IncomingNotification | IncomingResponse;

export type MessageClassification =
  | { readonly ok: true; readonly message: IncomingMessage }
  | { readonly ok: false; readonly response: JsonRpcErrorResponse };

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isValidId(value: unknown): value is JsonRpcId {
  if (typeof value === "string") return value.length > 0 && value.length <= MAX_ID_LENGTH;
  return typeof value === "number" && Number.isFinite(value);
}

const METHOD_PATTERN = /^[\x21-\x7e]+$/;

function isValidMethod(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_METHOD_LENGTH &&
    METHOD_PATTERN.test(value)
  );
}

function isStructuredParams(value: unknown): value is JsonValue {
  return Array.isArray(value) || isJsonObject(value);
}

function detectedId(value: Record<string, unknown>): JsonRpcId | null {
  return hasOwn(value, "id") && isValidId(value["id"]) ? value["id"] : null;
}

/**
 * Strictly classify one parsed JSON value as a request, a notification, a
 * response from the client, or an invalid message with its error response.
 */
export function classifyMessage(value: unknown): MessageClassification {
  if (Array.isArray(value)) {
    return {
      ok: false,
      response: invalidRequest(null, { code: PROTOCOL_ERROR_DATA.BATCH_NOT_SUPPORTED }),
    };
  }
  if (!isJsonObject(value)) {
    return {
      ok: false,
      response: invalidRequest(null, { code: PROTOCOL_ERROR_DATA.INVALID_REQUEST }),
    };
  }
  if (value["jsonrpc"] !== JSONRPC_VERSION) {
    return {
      ok: false,
      response: invalidRequest(detectedId(value), { code: PROTOCOL_ERROR_DATA.INVALID_REQUEST }),
    };
  }

  const hasMethod = hasOwn(value, "method");
  const hasId = hasOwn(value, "id");
  const hasResult = hasOwn(value, "result");
  const hasError = hasOwn(value, "error");
  const hasParams = hasOwn(value, "params");

  if (hasMethod) {
    if (hasResult || hasError) {
      return {
        ok: false,
        response: invalidRequest(detectedId(value), { code: PROTOCOL_ERROR_DATA.INVALID_REQUEST }),
      };
    }
    if (hasId && !isValidId(value["id"])) {
      return {
        ok: false,
        response: invalidRequest(null, { code: PROTOCOL_ERROR_DATA.INVALID_ID }),
      };
    }
    const method = value["method"];
    if (!isValidMethod(method)) {
      return {
        ok: false,
        response: invalidRequest(detectedId(value), { code: PROTOCOL_ERROR_DATA.INVALID_METHOD }),
      };
    }
    const params = value["params"];
    if (hasParams && !isStructuredParams(params)) {
      return {
        ok: false,
        response: invalidParams(detectedId(value), "params must be an object or an array"),
      };
    }
    if (!hasId) {
      const notification: IncomingNotification = hasParams
        ? { kind: "notification", method, params: params as JsonValue }
        : { kind: "notification", method };
      return { ok: true, message: notification };
    }
    const request: IncomingRequest = hasParams
      ? { kind: "request", id: value["id"] as JsonRpcId, method, params: params as JsonValue }
      : { kind: "request", id: value["id"] as JsonRpcId, method };
    return { ok: true, message: request };
  }

  if (hasId && isValidId(value["id"]) && hasResult !== hasError) {
    return {
      ok: true,
      message: {
        kind: "response",
        id: value["id"],
        payload: hasResult ? "result" : "error",
      },
    };
  }
  return {
    ok: false,
    response: invalidRequest(detectedId(value), { code: PROTOCOL_ERROR_DATA.INVALID_REQUEST }),
  };
}

/* ------------------------------------------------------------------ */
/* Newline-delimited framing over an async byte source                 */
/* ------------------------------------------------------------------ */

export type LineFrame =
  | { readonly kind: "line"; readonly text: string }
  | { readonly kind: "too-large"; readonly bytes: number }
  | { readonly kind: "invalid-utf8" };

function decodeLine(bytes: Buffer): string | null {
  const end =
    bytes.length > 0 && bytes[bytes.length - 1] === 0x0d ? bytes.length - 1 : bytes.length;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end));
  } catch {
    return null;
  }
}

/**
 * Split an async byte stream into LF-delimited frames without ever buffering
 * more than `maxLineBytes` of content (plus at most the CR of a CRLF
 * terminator). An oversized line is discarded up to its LF and reported once
 * as `too-large`; a line that is not valid UTF-8 is reported as
 * `invalid-utf8`. The final unterminated line at EOF is processed.
 */
export async function* readLineFrames(
  source: AsyncIterable<Uint8Array | string>,
  maxLineBytes: number = MAX_LINE_BYTES,
): AsyncGenerator<LineFrame> {
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let overflow = false;

  // One byte of slack is kept while accumulating so that a line of exactly
  // maxLineBytes content plus a trailing CR is not rejected: the CR is
  // transport, not message.
  const contentBytes = (bytes: Buffer): number =>
    bytes.length > 0 && bytes[bytes.length - 1] === 0x0d ? bytes.length - 1 : bytes.length;

  for await (const chunk of source) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
    let start = 0;
    for (let index = 0; index < buffer.length; index += 1) {
      if (buffer[index] !== 0x0a) continue;
      const segment = buffer.subarray(start, index);
      start = index + 1;
      pendingBytes += segment.length;
      if (overflow) {
        overflow = false;
        const bytes = pendingBytes;
        pending = [];
        pendingBytes = 0;
        yield { kind: "too-large", bytes };
        continue;
      }
      const lineBytes = Buffer.concat([...pending, Buffer.from(segment)]);
      pending = [];
      pendingBytes = 0;
      const length = contentBytes(lineBytes);
      if (length > maxLineBytes) {
        yield { kind: "too-large", bytes: length };
        continue;
      }
      const text = decodeLine(lineBytes);
      yield text === null ? { kind: "invalid-utf8" } : { kind: "line", text };
    }
    const rest = buffer.subarray(start);
    if (rest.length === 0) continue;
    pendingBytes += rest.length;
    if (overflow || pendingBytes > maxLineBytes + 1) {
      overflow = true;
      pending = [];
      continue;
    }
    pending.push(Buffer.from(rest));
  }

  const bytes = Buffer.concat(pending);
  const length = contentBytes(bytes);
  if (overflow || length > maxLineBytes) {
    yield { kind: "too-large", bytes: overflow ? pendingBytes : length };
    return;
  }
  if (pendingBytes > 0) {
    const text = decodeLine(bytes);
    yield text === null ? { kind: "invalid-utf8" } : { kind: "line", text };
  }
}
