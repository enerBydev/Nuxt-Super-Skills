/**
 * Stable error taxonomy for content parsing and loading.
 *
 * Codes are part of the public contract: tests and consumers match on
 * `code`, never on the human-readable message. Messages are deterministic and
 * only contain corpus-relative paths.
 */

/** Every content error code understood by this build, in a frozen tuple. */
export const CONTENT_ERROR_CODES = Object.freeze([
  "CORPUS_NOT_FOUND",
  "CONTENT_READ_FAILED",
  "CONTENT_TOO_LARGE",
  "INVALID_ENCODING",
  "INVALID_PATH",
  "SYMLINK_NOT_ALLOWED",
  "UNEXPECTED_ENTRY",
  "MISSING_ENTRY",
  "FRONTMATTER_MISSING",
  "FRONTMATTER_UNTERMINATED",
  "FRONTMATTER_TOO_LARGE",
  "FRONTMATTER_INVALID",
  "UNSUPPORTED_SYNTAX",
  "FORBIDDEN_KEY",
  "DUPLICATE_KEY",
  "UNKNOWN_FIELD",
  "MISSING_FIELD",
  "INVALID_FIELD",
  "EMPTY_BODY",
  "DUPLICATE_SKILL_NAME",
  "ROUTER_MISSING",
  "ROUTER_OWNS_TOPIC",
  "DUPLICATE_TOPIC_OWNER",
] as const);

/** Union of the stable content error codes. */
export type ContentErrorCode = (typeof CONTENT_ERROR_CODES)[number];

/** Primitive values allowed in error details. */
export type ContentErrorDetailValue = string | number | readonly string[];

/** Machine-readable error details. */
export type ContentErrorDetails = Readonly<
  Record<string, ContentErrorDetailValue>
>;

/** Optional location and details attached to a content error. */
export interface ContentErrorContext {
  /** Corpus-relative POSIX path, never an absolute filesystem path. */
  readonly path?: string | null;
  /** One-based line in the frontmatter, when applicable. */
  readonly line?: number | null;
  /** Frontmatter field involved, when applicable. */
  readonly field?: string | null;
  readonly details?: ContentErrorDetails;
}

function formatMessage(
  code: ContentErrorCode,
  message: string,
  context: ContentErrorContext,
): string {
  const path = context.path ?? null;
  const line = context.line ?? null;
  const location =
    path === null ? "" : ` at ${path}${line === null ? "" : `:${line}`}`;
  return `${code}${location}: ${message}`;
}

/**
 * Typed error raised for every rejected document, path or corpus invariant.
 *
 * The message never includes an absolute path, a stack trace or upstream
 * content; `details` carries the specific values a caller needs.
 */
export class ContentError extends Error {
  readonly code: ContentErrorCode;
  readonly path: string | null;
  readonly line: number | null;
  readonly field: string | null;
  readonly details: ContentErrorDetails;

  constructor(
    code: ContentErrorCode,
    message: string,
    context: ContentErrorContext = {},
  ) {
    super(formatMessage(code, message, context));
    this.name = "ContentError";
    this.code = code;
    this.path = context.path ?? null;
    this.line = context.line ?? null;
    this.field = context.field ?? null;
    this.details = Object.freeze({ ...(context.details ?? {}) });
  }
}

/** Narrow an unknown value to a `ContentError`. */
export function isContentError(value: unknown): value is ContentError {
  return value instanceof ContentError;
}
