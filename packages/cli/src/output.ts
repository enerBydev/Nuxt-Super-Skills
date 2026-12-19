/**
 * Rendering for the CLI: the versioned JSON envelope, its structural
 * validator, the human help/version/error text.
 *
 * Streams are chosen by the caller (`main.ts`): JSON and requested output go
 * to stdout, human diagnostics to stderr. The envelope never carries a
 * timestamp, an absolute path or a host value.
 */
import {
  EXIT_CODES,
  EXIT_CODE_MEANINGS,
  EXIT_CODE_NAMES,
  CliError,
  UsageError,
  exitCodeFor,
  isExitCode,
  type ExitCode,
  type ExitCodeName,
} from "./exit-codes.js";
import {
  GLOBAL_OPTIONS,
  hasUnsafeDisplayCharacter,
  isUnsafeDisplayCodePoint,
  type GlobalOptionSpec,
} from "./args.js";

export const CLI_NAME = "nuxt-skills";
/** Commands registered by this build, in help order. */
export const CLI_COMMANDS: readonly string[] = Object.freeze([
  "init",
  "list",
  "get",
  "search",
  "source",
  "snapshot",
  "update",
  "verify",
  "doctor",
  "adapter",
  "mcp",
]);
export const SCHEMA_VERSION = "1";
export const USAGE_LINE = `${CLI_NAME} [global options] <command> [command options]`;

const SNAPSHOT_ID_PATTERN = /^sha256:[0-9a-f]{64}$/;
const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{2,63}$/;
const MAX_ENVELOPE_COMMAND_LENGTH = 64;
/** Schema limit for `error.message`, measured in UTF-16 code units. */
export const MAX_ERROR_MESSAGE_LENGTH = 512;
const INTERNAL_ERROR_CODE = "INTERNAL_ERROR";

export interface EnvelopeError {
  readonly code: string;
  readonly message: string;
  readonly exitCode: ExitCode;
}

export interface SuccessEnvelope<Data = unknown> {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly command: string;
  readonly ok: true;
  readonly snapshotId?: string;
  readonly data: Data;
}

export interface ErrorEnvelope {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly command: string;
  readonly ok: false;
  readonly error: EnvelopeError;
}

export type Envelope<Data = unknown> = SuccessEnvelope<Data> | ErrorEnvelope;

export interface HelpExitCode {
  readonly code: ExitCode;
  readonly name: ExitCodeName;
  readonly meaning: string;
}

export interface HelpData {
  readonly name: string;
  readonly version: string;
  readonly usage: string;
  readonly commands: readonly string[];
  readonly globalOptions: readonly GlobalOptionSpec[];
  readonly exitCodes: readonly HelpExitCode[];
}

export interface VersionData {
  readonly name: string;
  readonly version: string;
}

export const HELP_EXIT_CODES: readonly HelpExitCode[] = Object.freeze(
  EXIT_CODE_NAMES.map((name) =>
    Object.freeze({ code: EXIT_CODES[name], name, meaning: EXIT_CODE_MEANINGS[name] }),
  ),
);

export function helpData(version: string): HelpData {
  return Object.freeze({
    name: CLI_NAME,
    version,
    usage: USAGE_LINE,
    commands: CLI_COMMANDS,
    globalOptions: GLOBAL_OPTIONS,
    exitCodes: HELP_EXIT_CODES,
  });
}

export function versionData(version: string): VersionData {
  return Object.freeze({ name: CLI_NAME, version });
}

/**
 * Sanitize one message and bound it to the envelope schema limit.
 *
 * Every code point that `quoteForDisplay` would replace (C0/C1 controls, bidi
 * overrides, line separators) becomes `?`, and the result is cut to at most
 * `MAX_ERROR_MESSAGE_LENGTH` UTF-16 code units, reserving one unit for a
 * trailing `…` when anything is dropped. A surrogate pair is never split.
 * The bound is applied whatever the message's origin: a core error can carry
 * a path as long as the snapshot path limit.
 */
export function boundErrorMessage(message: string): string {
  let bounded = "";
  let units = 0;
  for (const character of message) {
    const safe = isUnsafeDisplayCodePoint(character.codePointAt(0) ?? 0) ? "?" : character;
    if (units + safe.length > MAX_ERROR_MESSAGE_LENGTH - 1) return `${bounded}…`;
    bounded += safe;
    units += safe.length;
  }
  return bounded;
}

/** Normalize any thrown value into the envelope error entry (no stack, no host path). */
export function envelopeError(error: unknown): EnvelopeError {
  if (error instanceof CliError) {
    const message = boundErrorMessage(error.message);
    return Object.freeze({
      code: error.code,
      message: message.length === 0 ? error.code : message,
      exitCode: exitCodeFor(error),
    });
  }
  return Object.freeze({
    code: INTERNAL_ERROR_CODE,
    message: "unexpected internal error",
    exitCode: exitCodeFor(error),
  });
}

export function successEnvelope<Data>(
  command: string,
  data: Data,
  snapshotId?: string,
): SuccessEnvelope<Data> {
  const base = {
    schemaVersion: SCHEMA_VERSION,
    command,
    ok: true,
  } as const;
  return Object.freeze(
    snapshotId === undefined ? { ...base, data } : { ...base, snapshotId, data },
  );
}

export function errorEnvelope(command: string, error: unknown): ErrorEnvelope {
  return Object.freeze({
    schemaVersion: SCHEMA_VERSION,
    command,
    ok: false as const,
    error: envelopeError(error),
  });
}

/** Serialize one envelope as exactly one line of JSON. */
export function renderJson(envelope: Envelope): string {
  return `${JSON.stringify(envelope)}\n`;
}

export function renderVersion(version: string): string {
  return `${CLI_NAME} ${version}\n`;
}

export function renderHelp(version: string): string {
  const data = helpData(version);
  const lines = [
    `${data.name} ${data.version}`,
    "",
    `Usage: ${data.usage}`,
    "",
    "Commands are added by later milestones; this build provides:",
    ...data.commands.map((command) => `  ${command}`),
    "",
    "Global options:",
    ...data.globalOptions.map((option) => {
      const label = option.argument === null ? option.name : `${option.name} ${option.argument}`;
      return `  ${label.padEnd(20)} ${option.description}`;
    }),
    "",
    "Exit codes:",
    ...data.exitCodes.map((entry) => `  ${String(entry.code)}  ${entry.name.padEnd(12)} ${entry.meaning}`),
  ];
  return `${lines.join("\n")}\n`;
}

export function renderHumanError(error: unknown): string {
  const entry = envelopeError(error);
  const lines = [`${CLI_NAME}: ${entry.code}: ${entry.message}`];
  if (error instanceof UsageError) {
    lines.push("", `Usage: ${USAGE_LINE}`, "", `Run '${CLI_NAME} --help' for more information.`);
  }
  return `${lines.join("\n")}\n`;
}

function sameKeys(actual: readonly string[], expected: readonly string[]): boolean {
  return (
    actual.length === expected.length && expected.every((key, index) => actual[index] === key)
  );
}

function validateEnvelopeError(value: unknown): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return ["error must be an object"];
  }
  const error = value as Record<string, unknown>;
  const violations: string[] = [];
  if (!sameKeys(Object.keys(error), ["code", "message", "exitCode"])) {
    violations.push("error keys must be exactly code, message, exitCode");
  }
  const code = error["code"];
  if (typeof code !== "string" || !ERROR_CODE_PATTERN.test(code)) {
    violations.push("error.code must be an UPPER_SNAKE_CASE machine code");
  }
  const message = error["message"];
  if (
    typeof message !== "string" ||
    message.length === 0 ||
    message.length > MAX_ERROR_MESSAGE_LENGTH ||
    hasUnsafeDisplayCharacter(message)
  ) {
    violations.push("error.message must be one bounded printable line");
  }
  const exitCode = error["exitCode"];
  if (
    typeof exitCode !== "number" ||
    !isExitCode(exitCode) ||
    exitCode === EXIT_CODES.OK
  ) {
    violations.push("error.exitCode must be a non-zero code from EXIT_CODES");
  }
  return violations;
}

/**
 * Structural validation of schema version 1. Returns the list of violations;
 * an empty list means the envelope conforms.
 */
export function validateEnvelope(value: unknown): readonly string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return ["envelope must be an object"];
  }
  const envelope = value as Record<string, unknown>;
  const violations: string[] = [];

  if (envelope["schemaVersion"] !== SCHEMA_VERSION) {
    violations.push(`schemaVersion must be "${SCHEMA_VERSION}"`);
  }
  const command = envelope["command"];
  if (
    typeof command !== "string" ||
    command.length === 0 ||
    command.length > MAX_ENVELOPE_COMMAND_LENGTH
  ) {
    violations.push("command must be a non-empty bounded string");
  }
  const ok = envelope["ok"];
  if (typeof ok !== "boolean") {
    violations.push("ok must be a boolean");
    return violations;
  }

  if (ok) {
    const expected =
      envelope["snapshotId"] === undefined
        ? ["schemaVersion", "command", "ok", "data"]
        : ["schemaVersion", "command", "ok", "snapshotId", "data"];
    if (!sameKeys(Object.keys(envelope), expected)) {
      violations.push(`success envelope keys must be exactly ${expected.join(", ")}`);
    }
    if (!("data" in envelope)) violations.push("a success envelope requires data");
    if ("error" in envelope) violations.push("data and error are mutually exclusive");
    const snapshotId = envelope["snapshotId"];
    if (
      snapshotId !== undefined &&
      (typeof snapshotId !== "string" || !SNAPSHOT_ID_PATTERN.test(snapshotId))
    ) {
      violations.push("snapshotId must match sha256:<64 lowercase hex>");
    }
  } else {
    if (!sameKeys(Object.keys(envelope), ["schemaVersion", "command", "ok", "error"])) {
      violations.push("error envelope keys must be exactly schemaVersion, command, ok, error");
    }
    if ("data" in envelope) violations.push("data and error are mutually exclusive");
    violations.push(...validateEnvelopeError(envelope["error"]));
  }
  return violations;
}