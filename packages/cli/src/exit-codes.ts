/**
 * The single exit-code table of the CLI.
 *
 * Every numeric exit code the `nuxt-skills` binary can return is declared
 * here exactly once, matching the contract in docs/public/API.md §2. No other
 * module may carry a numeric exit code: code throws a typed `CliError` and
 * `exitCodeFor` maps it through this table. `0` is success; `1` is the total
 * fallback for an unexpected error, and a known error class always wins over
 * it.
 */
export const EXIT_CODES = Object.freeze({
  OK: 0,
  INTERNAL: 1,
  USAGE: 2,
  NOT_FOUND: 3,
  INTEGRITY: 4,
  UNAVAILABLE: 5,
  PROTOCOL: 6,
} as const);

export type ExitCodeName = keyof typeof EXIT_CODES;
export type ExitCode = (typeof EXIT_CODES)[ExitCodeName];

/** Names in contract order (0 to 6). */
export const EXIT_CODE_NAMES: readonly ExitCodeName[] = Object.freeze(
  Object.keys(EXIT_CODES) as ExitCodeName[],
);

/** One-line meaning per code, copied from docs/public/API.md §2. */
export const EXIT_CODE_MEANINGS = Object.freeze({
  OK: "Success",
  INTERNAL: "Unexpected internal error; no partial write",
  USAGE: "Invalid arguments, query too long, invalid config",
  NOT_FOUND: "Unknown document, chunk, source or snapshot",
  INTEGRITY: "Hash mismatch, unresolved provenance, tampered snapshot",
  UNAVAILABLE: "Snapshot or content not installed; offline resource missing",
  PROTOCOL: "Invalid MCP/JSON-RPC request or unsupported protocol version",
} satisfies Record<ExitCodeName, string>);

export function isExitCode(value: number): value is ExitCode {
  return (Object.values(EXIT_CODES) as number[]).includes(value);
}

/**
 * Base class of every expected CLI failure.
 *
 * `code` is the stable machine code carried by the JSON envelope;
 * `exitCodeName` names an entry of `EXIT_CODES`, never a number.
 */
export class CliError extends Error {
  readonly code: string;
  readonly exitCodeName: ExitCodeName;

  constructor(code: string, message: string, exitCodeName: ExitCodeName) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.exitCodeName = exitCodeName;
  }
}

/** Invalid arguments, an invalid configuration value or an oversized input. */
export class UsageError extends CliError {
  constructor(code: string, message: string) {
    super(code, message, "USAGE");
  }
}

/** A requested document, chunk, source or snapshot does not exist. */
export class NotFoundError extends CliError {
  constructor(code: string, message: string) {
    super(code, message, "NOT_FOUND");
  }
}

/** A hash mismatch, an unresolved provenance record or a tampered snapshot. */
export class IntegrityError extends CliError {
  constructor(code: string, message: string) {
    super(code, message, "INTEGRITY");
  }
}

/** Required content is not installed, or an offline resource is missing. */
export class UnavailableError extends CliError {
  constructor(code: string, message: string) {
    super(code, message, "UNAVAILABLE");
  }
}

/** An invalid MCP/JSON-RPC request or an unsupported protocol version. */
export class ProtocolError extends CliError {
  constructor(code: string, message: string) {
    super(code, message, "PROTOCOL");
  }
}

/** An unexpected failure; the message must never leak a stack or host path. */
export class InternalError extends CliError {
  constructor(code: string, message: string) {
    super(code, message, "INTERNAL");
  }
}

/** Total mapping from any thrown value to a code declared in `EXIT_CODES`. */
export function exitCodeFor(error: unknown): ExitCode {
  if (!(error instanceof CliError)) return EXIT_CODES.INTERNAL;
  // A JS embedder can bypass the type system with an unknown name; the
  // fallback keeps the function total at runtime, not only for TypeScript.
  return EXIT_CODES[error.exitCodeName] ?? EXIT_CODES.INTERNAL;
}