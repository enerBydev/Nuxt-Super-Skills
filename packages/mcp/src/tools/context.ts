/**
 * Shared context and helpers of the read-only MCP tools.
 *
 * The server pins the session snapshot exactly once, when it starts
 * (`openToolSession`): the context - configuration, session pin, verified
 * snapshot and document catalogue - comes from `@nuxt-skills/core`, the same
 * module the CLI uses, and no tool ever re-resolves or switches it. A
 * startup failure is captured once and returned by every tool call as the
 * stable `SNAPSHOT_UNAVAILABLE` tool error; it is never retried per call.
 *
 * Every tool handler is a pure function over that pinned context: it reads
 * units through the core (hash and size re-checked against the manifest),
 * resolves provenance from the snapshot's own registry, and returns text plus
 * structured content. No handler writes a file, executes a command or opens a
 * socket.
 */
import {
  PACK_LIMITS,
  PROVENANCE_LIMITS,
  QUERY_LIMITS,
  RANKING_LIMITS,
  SNAPSHOT_DOCUMENT_ID_MAX_LENGTH,
  formatSourceCitation,
  indexDocuments,
  isConfigError,
  isContentError,
  isFsSafeError,
  isJsonError,
  isProvenanceError,
  isQueryError,
  isRegistryError,
  isSessionError,
  isSnapshotContextError,
  isSnapshotError,
  loadSnapshotRegistry,
  openSnapshotContext,
  readDocumentText,
  resolveSource,
  type DocumentIndex,
  type OpenSnapshotOptions,
  type SourceProvenance,
  type SourceRegistryBundle,
  type SnapshotContext,
} from "@nuxt-skills/core";
import type { JsonValue } from "../protocol.js";

/* ------------------------------------------------------------------ */
/* Tool limits                                                         */
/* ------------------------------------------------------------------ */

/** Smallest accepted `maxTokens` (the core packer accepts 1; the CLI tool contract starts at 64). */
export const SEARCH_MIN_TOKENS = 64;

/**
 * Every numeric bound of a tool input, frozen. Values mirror the core
 * contracts (query grammar, ranking, packing, provenance) instead of being
 * restated, so a core limit change cannot silently diverge from the tool.
 */
export const TOOL_LIMITS = Object.freeze({
  maxQueryCodePoints: QUERY_LIMITS.maxCodePoints,
  defaultLimit: RANKING_LIMITS.defaultLimit,
  maxLimit: RANKING_LIMITS.maxLimit,
  minPackTokens: SEARCH_MIN_TOKENS,
  maxPackTokens: PACK_LIMITS.maxTokens,
  maxFilterLength: 512,
  maxSourceIdLength: PROVENANCE_LIMITS.maxIdLength,
  maxDocumentIdLength: SNAPSHOT_DOCUMENT_ID_MAX_LENGTH,
});

/* ------------------------------------------------------------------ */
/* Stable tool error codes                                             */
/* ------------------------------------------------------------------ */

/** Stable `data.code` values of `tools/call` parameter errors (JSON-RPC -32602). */
export const TOOL_PARAMS_ERROR_CODES = Object.freeze({
  TOOL_NOT_FOUND: "TOOL_NOT_FOUND",
  TOOL_ARGUMENT_INVALID: "TOOL_ARGUMENT_INVALID",
} as const);

/** Stable tool-level error codes carried in `structuredContent.error.code`. */
export const TOOL_ERROR_CODES = Object.freeze({
  SNAPSHOT_UNAVAILABLE: "SNAPSHOT_UNAVAILABLE",
  NOT_FOUND_DOCUMENT: "NOT_FOUND_DOCUMENT",
  NOT_FOUND_CHUNK: "NOT_FOUND_CHUNK",
  NOT_FOUND_SOURCE: "NOT_FOUND_SOURCE",
  DOCUMENT_TOO_LARGE: "DOCUMENT_TOO_LARGE",
  PROVENANCE_LICENCE_MISSING: "PROVENANCE_LICENCE_MISSING",
  PROVENANCE_LICENCE_BLOCKED: "PROVENANCE_LICENCE_BLOCKED",
  INTERNAL_ERROR: "INTERNAL_ERROR",
} as const);

export type ToolParamsErrorCode =
  (typeof TOOL_PARAMS_ERROR_CODES)[keyof typeof TOOL_PARAMS_ERROR_CODES];

/* ------------------------------------------------------------------ */
/* Pinned session                                                      */
/* ------------------------------------------------------------------ */

/** Stable failure returned by every tool when the snapshot cannot be opened. */
export interface ToolFailure {
  readonly code: string;
  readonly message: string;
  readonly details?: Readonly<Record<string, JsonValue>>;
}

/** Pinned snapshot available to the tools. */
export interface ToolSessionSuccess {
  readonly ok: true;
  readonly context: SnapshotContext;
}

/** Startup failure, captured once and returned by every tool call. */
export interface ToolSessionFailure {
  readonly ok: false;
  readonly error: ToolFailure;
}

export type ToolSession = ToolSessionSuccess | ToolSessionFailure;

function startupFailure(error: unknown): ToolFailure {
  if (isSnapshotContextError(error)) {
    return { code: error.code, message: error.message };
  }
  let cause = "UNKNOWN";
  if (isConfigError(error)) cause = error.code;
  else if (isSessionError(error)) cause = error.code;
  else if (isSnapshotError(error)) cause = error.code;
  else if (isFsSafeError(error)) cause = error.code;
  return {
    code: TOOL_ERROR_CODES.SNAPSHOT_UNAVAILABLE,
    message: "no verified snapshot is pinned for this project",
    details: { cause },
  };
}

/**
 * Pin the session snapshot once. Never throws: a failure is part of the
 * session so every tool reports the same stable error without retrying.
 */
export function openToolSession(options: OpenSnapshotOptions = {}): ToolSession {
  try {
    return Object.freeze({ ok: true as const, context: openSnapshotContext(options) });
  } catch (error) {
    return Object.freeze({ ok: false as const, error: startupFailure(error) });
  }
}

/* ------------------------------------------------------------------ */
/* Runtime                                                             */
/* ------------------------------------------------------------------ */

/** Values a tool handler receives; never re-opens the snapshot. */
export interface ToolRuntime {
  readonly session: ToolSession;
  /** Registry and lockfile of the pinned snapshot, parsed at most once. */
  registry(): SourceRegistryBundle;
  /**
   * Shared retrieval index of the pinned snapshot, built at most once per
   * server: the snapshot is immutable for the server's lifetime, so every
   * search reuses it instead of re-reading and re-indexing the catalogue.
   *
   * Integrity tradeoff: the text is read through the pinned context, which
   * re-checks each unit's byte length and hash, exactly once. Later searches
   * reuse the verified text instead of re-reading the file, so a unit changed
   * on disk after the first build is not detected again while this server
   * runs; that is the same immutability assumption the session pin already
   * makes (ADR-0003). Restart the server to re-verify.
   *
   * `contentsByChunkId` and `documentsById` are readonly at the type level
   * only (they are `Map`s at runtime): embedders must not mutate them, and no
   * tool does.
   */
  searchIndex(): DocumentIndex;
  /** Canonical citation per source ID, in the given order. */
  citations(sourceIds: readonly string[]): readonly string[];
  /** Canonical provenance record of one declared and pinned source. */
  provenance(sourceId: string): SourceProvenance;
}

/** Build the per-server runtime over one pinned session. */
export function createToolRuntime(session: ToolSession): ToolRuntime {
  let bundle: SourceRegistryBundle | null = null;
  const registry = (): SourceRegistryBundle => {
    if (!session.ok) {
      throw new Error("the pinned snapshot is unavailable");
    }
    if (bundle === null) bundle = loadSnapshotRegistry(session.context);
    return bundle;
  };
  let pinnedSearchIndex: DocumentIndex | null = null;
  const searchIndex = (): DocumentIndex => {
    if (!session.ok) {
      throw new Error("the pinned snapshot is unavailable");
    }
    if (pinnedSearchIndex === null) {
      pinnedSearchIndex = indexDocuments({
        documents: session.context.documents,
        readText: (document) => readDocumentText(session.context, document),
      });
    }
    return pinnedSearchIndex;
  };
  return Object.freeze({
    session,
    registry,
    searchIndex,
    citations(sourceIds: readonly string[]): readonly string[] {
      if (sourceIds.length === 0) return [];
      const source = registry();
      return sourceIds.map((sourceId) =>
        formatSourceCitation(
          resolveSource(sourceId, {
            registry: source.registry,
            pins: session.ok ? session.context.manifest.sources : [],
          }),
        ),
      );
    },
    provenance(sourceId: string): SourceProvenance {
      const source = registry();
      return resolveSource(sourceId, {
        registry: source.registry,
        pins: session.ok ? session.context.manifest.sources : [],
      });
    },
  });
}

/* ------------------------------------------------------------------ */
/* Results                                                             */
/* ------------------------------------------------------------------ */

/** One MCP text content block. */
export interface ToolTextContent {
  readonly type: "text";
  readonly text: string;
}

/** Result of one `tools/call`: text plus structured content, or an error. */
export interface ToolCallResult {
  readonly content: readonly ToolTextContent[];
  readonly structuredContent: JsonValue;
  readonly isError?: true;
}

/** Successful tool result. */
export function toolSuccess(structuredContent: JsonValue, summary: string): ToolCallResult {
  return Object.freeze({
    content: Object.freeze([Object.freeze({ type: "text" as const, text: summary })]),
    structuredContent,
  });
}

/** Failed tool result: the error object is mirrored in text and structured content. */
export function toolFailure(
  code: string,
  message: string,
  details: Readonly<Record<string, JsonValue>> = {},
): ToolCallResult {
  const error = Object.freeze({ code, message, ...details });
  return Object.freeze({
    content: Object.freeze([Object.freeze({ type: "text" as const, text: `${code}: ${message}` })]),
    structuredContent: Object.freeze({ error }),
    isError: true as const,
  });
}

/**
 * Run a tool body, converting every core failure into a stable tool error.
 *
 * Messages of filesystem or registry failures are never forwarded: they can
 * carry host paths. Only errors whose message is documented as path-free
 * (snapshot-context, provenance, query) keep their text.
 */
export function guardTool(operation: () => ToolCallResult): ToolCallResult {
  try {
    return operation();
  } catch (error) {
    if (error instanceof ToolInputError) throw error;
    if (isSnapshotContextError(error)) {
      return toolFailure(error.code, error.message);
    }
    if (isProvenanceError(error)) {
      return toolFailure(error.code, error.message);
    }
    if (isQueryError(error)) {
      return toolFailure(error.code, error.message);
    }
    let cause = "UNKNOWN";
    if (isRegistryError(error)) cause = error.code;
    else if (isContentError(error)) cause = error.code;
    else if (isJsonError(error)) cause = error.code;
    else if (isFsSafeError(error)) cause = error.code;
    else if (isSnapshotError(error)) cause = error.code;
    else if (isConfigError(error)) cause = error.code;
    else if (isSessionError(error)) cause = error.code;
    return toolFailure(
      TOOL_ERROR_CODES.SNAPSHOT_UNAVAILABLE,
      "the pinned snapshot could not be read",
      { cause },
    );
  }
}

/* ------------------------------------------------------------------ */
/* Strict argument validation                                          */
/* ------------------------------------------------------------------ */

/**
 * A rejected tool argument. The server maps it to JSON-RPC -32602 with the
 * stable `code`, the tool name, the field and a deterministic detail.
 */
export class ToolInputError extends Error {
  readonly code: ToolParamsErrorCode;
  readonly field: string | null;
  readonly detail: string;

  constructor(
    code: ToolParamsErrorCode,
    detail: string,
    field: string | null = null,
  ) {
    super(detail);
    this.name = "ToolInputError";
    this.code = code;
    this.field = field;
    this.detail = detail;
  }
}

/** Arguments of one tool call: a JSON object with string keys. */
export type ToolArguments = Readonly<Record<string, JsonValue>>;

/** Reject every member not declared by the tool schema. */
export function requireKnownFields(
  value: ToolArguments,
  fields: readonly string[],
): void {
  const allowed = new Set(fields);
  for (const key of Object.keys(value).sort()) {
    if (!allowed.has(key)) {
      throw new ToolInputError(
        TOOL_PARAMS_ERROR_CODES.TOOL_ARGUMENT_INVALID,
        "unknown field",
        key,
      );
    }
  }
}

function isControlCharacter(value: string): boolean {
  return /\p{Cc}/u.test(value);
}

/** Length in Unicode code points (JSON Schema string length, astral-safe). */
export function codePointLength(value: string): number {
  return [...value].length;
}

/** Required string with length and optional pattern constraints. */
export function requireString(
  value: ToolArguments,
  field: string,
  bounds: {
    readonly minLength: number;
    readonly maxLength: number;
    readonly pattern?: RegExp;
    /** Measure the length in code points (JSON Schema semantics) instead of UTF-16 units. */
    readonly codePoints?: boolean;
  },
): string {
  const raw = value[field];
  if (raw === undefined) {
    throw new ToolInputError(TOOL_PARAMS_ERROR_CODES.TOOL_ARGUMENT_INVALID, "is required", field);
  }
  if (typeof raw !== "string") {
    throw new ToolInputError(TOOL_PARAMS_ERROR_CODES.TOOL_ARGUMENT_INVALID, "must be a string", field);
  }
  const length = bounds.codePoints === true ? codePointLength(raw) : raw.length;
  if (length < bounds.minLength || length > bounds.maxLength) {
    throw new ToolInputError(
      TOOL_PARAMS_ERROR_CODES.TOOL_ARGUMENT_INVALID,
      `must be ${bounds.minLength}-${bounds.maxLength} characters`,
      field,
    );
  }
  if (bounds.pattern !== undefined && !bounds.pattern.test(raw)) {
    throw new ToolInputError(TOOL_PARAMS_ERROR_CODES.TOOL_ARGUMENT_INVALID, "has an invalid format", field);
  }
  return raw;
}

/** Optional string validated like `requireString`, plus label rules. */
export function optionalLabel(value: ToolArguments, field: string): string | null {
  const raw = value[field];
  if (raw === undefined) return null;
  if (typeof raw !== "string") {
    throw new ToolInputError(TOOL_PARAMS_ERROR_CODES.TOOL_ARGUMENT_INVALID, "must be a string", field);
  }
  if (raw.length === 0 || raw.length > TOOL_LIMITS.maxFilterLength) {
    throw new ToolInputError(
      TOOL_PARAMS_ERROR_CODES.TOOL_ARGUMENT_INVALID,
      `must be a non-empty label of at most ${TOOL_LIMITS.maxFilterLength} characters`,
      field,
    );
  }
  if (raw.trim() !== raw || isControlCharacter(raw)) {
    throw new ToolInputError(
      TOOL_PARAMS_ERROR_CODES.TOOL_ARGUMENT_INVALID,
      "must not have surrounding whitespace or control characters",
      field,
    );
  }
  return raw;
}

/** Optional integer within inclusive bounds. */
export function optionalInteger(
  value: ToolArguments,
  field: string,
  bounds: { readonly minimum: number; readonly maximum: number },
): number | null {
  const raw = value[field];
  if (raw === undefined) return null;
  if (typeof raw !== "number" || !Number.isSafeInteger(raw)) {
    throw new ToolInputError(TOOL_PARAMS_ERROR_CODES.TOOL_ARGUMENT_INVALID, "must be an integer", field);
  }
  if (raw < bounds.minimum || raw > bounds.maximum) {
    throw new ToolInputError(
      TOOL_PARAMS_ERROR_CODES.TOOL_ARGUMENT_INVALID,
      `must be between ${bounds.minimum} and ${bounds.maximum}`,
      field,
    );
  }
  return raw;
}

/** Reject any argument: the tool takes none. */
export function requireNoArguments(value: ToolArguments): void {
  requireKnownFields(value, []);
}

/* ------------------------------------------------------------------ */
/* Tool definition                                                     */
/* ------------------------------------------------------------------ */

/** One registered MCP tool: listing metadata plus its pure handler. */
export interface McpToolDefinition {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  /** JSON Schema of the `arguments` object, advertised by `tools/list`. */
  readonly inputSchema: Readonly<Record<string, JsonValue>>;
  /** MCP behavior hints; every tool of this server is read-only and local. */
  readonly annotations: Readonly<Record<string, JsonValue>>;
  call(args: ToolArguments, runtime: ToolRuntime): ToolCallResult;
}

/** Annotations shared by the six read-only tools. */
export const READ_ONLY_ANNOTATIONS: Readonly<Record<string, JsonValue>> = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});
