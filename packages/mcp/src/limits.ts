/**
 * Every numeric bound and lifecycle constant of the MCP protocol layer.
 *
 * Tool input bounds are a separate contract (`TOOL_LIMITS` in
 * `tools/context.ts`): they mirror the core query, ranking, packing and
 * provenance limits and are documented with the tool schemas in API §5.2.
 *
 * The server is an internet-facing parser: a host (or a hostile process on the
 * other end of the pipe) controls every byte it reads. Each limit below is
 * enforced in code, is part of the documented contract (docs/public/API.md
 * §5.4) and changes only with a compatibility note. Values shared with the
 * CLI contract keep the same number:
 *
 * - `MAX_MESSAGE_BYTES` / `MAX_LINE_BYTES` are the API §5.4 request-byte limit
 *   (1 MiB). Framing is one JSON-RPC message per line, so the line and the
 *   message are the same unit; the limit excludes the terminating LF (and an
 *   optional CR before it).
 * - `MAX_NESTING_DEPTH` is the repository-wide JSON nesting limit (32) used by
 *   the core parsers.
 * - `MAX_IN_FLIGHT_REQUESTS` and `REQUEST_TIMEOUT_MS` are the API §5.4
 *   concurrency and timeout limits (4 and 5 s). The timeout is enforced by a
 *   timer on the event loop, so it bounds asynchronous handlers only: a
 *   synchronous handler that blocks the loop past the deadline cannot be
 *   interrupted, completes, and its result is returned.
 * - `MAX_RESPONSE_BYTES` is the API §5.4 response-byte limit (1 MiB): the
 *   largest serialized `tools/call` result a tool returns. A larger document
 *   is refused whole with `DOCUMENT_TOO_LARGE`, never truncated.
 *
 * No constant is read from the environment: a host cannot raise a limit.
 *
 * Known limitation: `JSON.parse` keeps the last value of a duplicated member
 * and does not report it; the server never merges untrusted objects, so a
 * duplicate `id` or `method` can only select one bounded value, not pollute a
 * prototype. Strict duplicate-aware parsing is a core concern, not part of
 * this framing layer.
 */

/** Maximum bytes of one JSON-RPC message (one line, excluding the LF). */
export const MAX_MESSAGE_BYTES = 1_048_576;

/**
 * Maximum content bytes of one line before it is discarded as oversized. One
 * extra byte may be buffered while a trailing CR is still undecided: the CR of
 * a CRLF terminator is transport, not message, and does not count.
 */
export const MAX_LINE_BYTES = 1_048_576;

/** Maximum JSON nesting depth, counting the top-level value as depth 1. */
export const MAX_NESTING_DEPTH = 32;

/** Maximum requests being dispatched at the same time. */
export const MAX_IN_FLIGHT_REQUESTS = 4;

/**
 * Maximum time one asynchronous request may run before it is aborted with
 * TIMEOUT. The timer lives on the event loop, so it cannot preempt a
 * synchronous handler: one that blocks longer than this completes normally and
 * its result is returned (API §5.1 documents the limitation).
 */
export const REQUEST_TIMEOUT_MS = 5_000;

/** Maximum time shutdown waits for in-flight requests after EOF or a signal. */
export const SHUTDOWN_GRACE_MS = 2_000;

/** Maximum length of a JSON-RPC id in UTF-16 code units (strings) / digits. */
export const MAX_ID_LENGTH = 128;

/** Maximum length of a JSON-RPC method name in characters. */
export const MAX_METHOD_LENGTH = 128;

/** Maximum length of a negotiated MCP protocol version string. */
export const MAX_PROTOCOL_VERSION_LENGTH = 32;

/** Maximum length of a diagnostic line written to stderr. */
export const MAX_DIAGNOSTIC_LENGTH = 512;

/**
 * Maximum bytes returned by one `resources/read` content entry (API §5.4).
 * A larger resource is an error, never truncated content.
 */
export const MAX_RESOURCE_BYTES = 256 * 1024;

/**
 * Maximum serialized bytes of one `tools/call` result (API §5.4). It equals
 * the request bound: one exchange stays within the same 1 MiB envelope. A
 * document that would exceed it is refused whole with `DOCUMENT_TOO_LARGE`
 * (`get_doc`), never truncated, and its full text is returned in exactly one
 * place (`structuredContent.content`), so the bound measures the content once.
 * Resources keep their own, smaller cap (`MAX_RESOURCE_BYTES`).
 */
export const MAX_RESPONSE_BYTES = 1_048_576;

/** Maximum length of one resource URI in UTF-16 code units. */
export const MAX_RESOURCE_URI_LENGTH = 1024;

/**
 * The same constants as one frozen record, in contract order, so tests and
 * embedders can assert the complete set instead of a hand-picked subset.
 */
export const LIMITS = Object.freeze({
  MAX_MESSAGE_BYTES,
  MAX_LINE_BYTES,
  MAX_NESTING_DEPTH,
  MAX_IN_FLIGHT_REQUESTS,
  REQUEST_TIMEOUT_MS,
  SHUTDOWN_GRACE_MS,
  MAX_ID_LENGTH,
  MAX_METHOD_LENGTH,
  MAX_PROTOCOL_VERSION_LENGTH,
  MAX_DIAGNOSTIC_LENGTH,
  MAX_RESOURCE_BYTES,
  MAX_RESOURCE_URI_LENGTH,
  MAX_RESPONSE_BYTES,
} as const);

export type Limits = typeof LIMITS;
