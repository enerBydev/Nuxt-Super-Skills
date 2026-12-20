/**
 * Dependency-free argument parser for the `nuxt-skills` skeleton.
 *
 * Grammar (documented in docs/public/API.md §4):
 * - long options only, values are a separate argument (`--home <dir>`);
 * - `--` ends option parsing, everything after it is positional;
 * - unknown options, missing values and empty values are usage errors;
 * - a value-taking option may appear at most once;
 * - every argument is bounded before it is inspected.
 *
 * Option names are looked up in a `Map` and positionals live in arrays, so a
 * token such as `__proto__` or `constructor` is only ever a string.
 */
import { UsageError } from "./exit-codes.js";

export const MAX_ARGV_ENTRIES = 256;
export const MAX_ARG_LENGTH = 4096;
export const MAX_POSITIONALS = 64;
export const MAX_COMMAND_LENGTH = 64;
export const MAX_DISPLAY_LENGTH = 80;

export interface GlobalOptionSpec {
  readonly name: string;
  /** Placeholder shown in help, or `null` for a flag. */
  readonly argument: string | null;
  readonly description: string;
}

/** The API §1 global options, in help order. */
export const GLOBAL_OPTIONS: readonly GlobalOptionSpec[] = Object.freeze([
  Object.freeze({ name: "--home", argument: "<dir>", description: "Override the Nuxt Skills home directory" }),
  Object.freeze({ name: "--config", argument: "<path>", description: "Use an explicit configuration file" }),
  Object.freeze({ name: "--snapshot", argument: "<id>", description: "Pin a snapshot for this invocation" }),
  Object.freeze({ name: "--json", argument: null, description: "Emit one JSON envelope on stdout" }),
  Object.freeze({ name: "--quiet", argument: null, description: "Suppress non-essential human output" }),
  Object.freeze({ name: "--no-color", argument: null, description: "Accepted for compatibility; output is never colored" }),
  Object.freeze({ name: "--help", argument: null, description: "Show help and exit" }),
  Object.freeze({ name: "--version", argument: null, description: "Show the version and exit" }),
]);

/**
 * Command-scoped options. They are accepted in any position but only for the
 * commands that declare them; the parser validates ownership once the command
 * token is known.
 */
export const COMMAND_OPTIONS: Readonly<Record<string, readonly GlobalOptionSpec[]>> = Object.freeze({
  init: Object.freeze([
    Object.freeze({
      name: "--force",
      argument: null,
      description: "Overwrite the managed configuration content",
    }),
    Object.freeze({
      name: "--bundle",
      argument: "<path>",
      description: "Install the snapshot in this local bundle directory",
    }),
  ]),
  list: Object.freeze([
    Object.freeze({
      name: "--kind",
      argument: "<kind>",
      description: "What to list: skill (default), source, document or snapshot",
    }),
  ]),
  snapshot: Object.freeze([
    Object.freeze({
      name: "--all",
      argument: null,
      description: "Verify every installed snapshot (only with `snapshot verify` or `verify`)",
    }),
  ]),
  verify: Object.freeze([
    Object.freeze({
      name: "--all",
      argument: null,
      description: "Verify every installed snapshot instead of the pinned one",
    }),
  ]),
  update: Object.freeze([
    Object.freeze({
      name: "--bundle",
      argument: "<path>",
      description: "Install the snapshot in this local bundle directory",
    }),
    Object.freeze({
      name: "--activate",
      argument: null,
      description: "Pin the installed snapshot in the project session",
    }),
  ]),
  mcp: Object.freeze([
    Object.freeze({
      name: "--read-only",
      argument: null,
      description: "Serve read-only (the only mode in the MVP and the default)",
    }),
  ]),
  adapter: Object.freeze([
    Object.freeze({
      name: "--host",
      argument: "<name>",
      description: "Host to operate on (or to filter `adapter detect`)",
    }),
    Object.freeze({
      name: "--dry-run",
      argument: null,
      description: "Print the exact plan without writing anything",
    }),
    Object.freeze({
      name: "--force",
      argument: null,
      description: "Replace unmanaged conflicting content",
    }),
    Object.freeze({
      name: "--skills-source",
      argument: "<dir>",
      description: "Skills pack to install (default: the product's canonical pack when available)",
    }),
  ]),
  search: Object.freeze([
    Object.freeze({ name: "--limit", argument: "<n>", description: "Maximum ranked hits, 1-50 (default 10)" }),
    Object.freeze({
      name: "--max-tokens",
      argument: "<n>",
      description: "Pack the ranked hits into a token budget, 64-32000",
    }),
    Object.freeze({ name: "--skill", argument: "<name>", description: "Only documents owned by this skill" }),
    Object.freeze({ name: "--source", argument: "<id>", description: "Only documents attributed to this source" }),
  ]),
});

const COMMAND_OPTION_OWNERS: ReadonlyMap<string, ReadonlySet<string>> = (() => {
  const owners = new Map<string, Set<string>>();
  for (const [command, specs] of Object.entries(COMMAND_OPTIONS)) {
    for (const spec of specs) {
      const set = owners.get(spec.name) ?? new Set<string>();
      set.add(command);
      owners.set(spec.name, set);
    }
  }
  return owners;
})();

const OPTION_BY_NAME: ReadonlyMap<string, GlobalOptionSpec> = new Map(
  [
    ...GLOBAL_OPTIONS,
    ...Object.values(COMMAND_OPTIONS).flat(),
  ].map((option) => [option.name, option]),
);

export interface GlobalOptions {
  readonly home: string | null;
  readonly config: string | null;
  readonly snapshot: string | null;
  readonly json: boolean;
  readonly quiet: boolean;
  readonly noColor: boolean;
  readonly help: boolean;
  readonly version: boolean;
  /** `init --force` flag; command-scoped like the value options below. */
  readonly force: boolean;
  /** `snapshot verify --all` flag; command-scoped. */
  readonly all: boolean;
  /** `mcp --read-only` flag; the only MCP mode and the default. */
  readonly readOnly: boolean;
  /** `adapter --host` value; validated by the command. */
  readonly host: string | null;
  /** `adapter install --dry-run` flag; command-scoped. */
  readonly dryRun: boolean;
  /** `adapter plan/install --skills-source` value; command-scoped. */
  readonly skillsSource: string | null;
  /** `init/update --bundle` value; validated by the command. */
  readonly bundle: string | null;
  /** `update --activate` flag; command-scoped. */
  readonly activate: boolean;
  /** `list --kind` value; validated by the command. */
  readonly kind: string | null;
  /** `search --limit` value; validated by the command. */
  readonly limit: string | null;
  /** `search --max-tokens` value; validated by the command. */
  readonly maxTokens: string | null;
  /** `search --skill` value; validated by the command. */
  readonly skill: string | null;
  /** `search --source` value; validated by the command. */
  readonly source: string | null;
}

export interface ParsedArgs {
  readonly command: string | null;
  readonly positionals: readonly string[];
  readonly options: GlobalOptions;
}

/**
 * A usage error raised while parsing, carrying the command seen so far so the
 * JSON envelope can name what the user was trying to run.
 */
export class ArgsError extends UsageError {
  readonly command: string | null;

  constructor(code: string, message: string, command: string | null) {
    super(code, message);
    this.command = command;
  }
}

/**
 * C0/C1 controls, DEL, line/paragraph separators and bidi overrides are never
 * echoed to a terminal or into a one-line error message.
 */
export function isUnsafeDisplayCodePoint(codePoint: number): boolean {
  return (
    codePoint <= 0x1f ||
    (codePoint >= 0x7f && codePoint <= 0x9f) ||
    codePoint === 0x200e ||
    codePoint === 0x200f ||
    codePoint === 0x2028 ||
    codePoint === 0x2029 ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2066 && codePoint <= 0x2069)
  );
}

export function hasUnsafeDisplayCharacter(value: string): boolean {
  for (const character of value) {
    if (isUnsafeDisplayCodePoint(character.codePointAt(0) ?? 0)) return true;
  }
  return false;
}

/** Quote untrusted input for a terminal: replace control/bidi characters, bound the length. */
export function quoteForDisplay(value: string): string {
  const characters = [...value].map((character) =>
    isUnsafeDisplayCodePoint(character.codePointAt(0) ?? 0) ? "?" : character,
  );
  if (characters.length <= MAX_DISPLAY_LENGTH) return characters.join("");
  return `${characters.slice(0, MAX_DISPLAY_LENGTH).join("")}…`;
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  if (!Array.isArray(argv)) {
    throw new ArgsError("USAGE_INVALID_ARGV", "arguments must be an array of strings", null);
  }
  if (argv.length > MAX_ARGV_ENTRIES) {
    throw new ArgsError(
      "USAGE_INPUT_TOO_LONG",
      `at most ${MAX_ARGV_ENTRIES} arguments are accepted`,
      null,
    );
  }

  const positionals: string[] = [];
  const optionValues = new Map<string, string>();
  const flags = new Set<string>();
  let command: string | null = null;
  let positionalOnly = false;
  let index = 0;

  while (index < argv.length) {
    const token = argv[index];
    if (typeof token !== "string") {
      throw new ArgsError("USAGE_INVALID_ARGV", `argument ${index + 1} is not a string`, command);
    }
    if (token.length > MAX_ARG_LENGTH) {
      throw new ArgsError(
        "USAGE_INPUT_TOO_LONG",
        `argument ${index + 1} exceeds ${MAX_ARG_LENGTH} characters`,
        command,
      );
    }

    if (!positionalOnly && token === "--") {
      positionalOnly = true;
      index += 1;
      continue;
    }

    if (!positionalOnly && token.startsWith("--")) {
      const spec = OPTION_BY_NAME.get(token);
      if (spec === undefined) {
        throw new ArgsError("USAGE_UNKNOWN_OPTION", `unknown option: ${quoteForDisplay(token)}`, command);
      }
      if (spec.argument === null) {
        flags.add(spec.name);
        index += 1;
        continue;
      }
      if (optionValues.has(spec.name)) {
        throw new ArgsError(
          "USAGE_DUPLICATE_OPTION",
          `option ${spec.name} was given more than once`,
          command,
        );
      }
      const value = argv[index + 1];
      if (typeof value !== "string" || (value.startsWith("-") && value !== "-")) {
        throw new ArgsError("USAGE_MISSING_VALUE", `option ${spec.name} requires a value`, command);
      }
      if (value.length === 0) {
        throw new ArgsError("USAGE_EMPTY_VALUE", `option ${spec.name} requires a non-empty value`, command);
      }
      optionValues.set(spec.name, value);
      index += 2;
      continue;
    }

    if (!positionalOnly && token.startsWith("-") && token !== "-") {
      throw new ArgsError("USAGE_UNKNOWN_OPTION", `unknown option: ${quoteForDisplay(token)}`, command);
    }

    if (positionals.length >= MAX_POSITIONALS) {
      throw new ArgsError(
        "USAGE_TOO_MANY_ARGUMENTS",
        `at most ${MAX_POSITIONALS} positional arguments are accepted`,
        command,
      );
    }
    if (command === null && token.length > MAX_COMMAND_LENGTH) {
      throw new ArgsError(
        "USAGE_COMMAND_TOO_LONG",
        `command exceeds ${MAX_COMMAND_LENGTH} characters`,
        null,
      );
    }
    positionals.push(token);
    if (command === null && token !== "") {
      command = token;
    }
    index += 1;
  }

  for (const name of [...flags, ...optionValues.keys()]) {
    const owners = COMMAND_OPTION_OWNERS.get(name);
    if (owners === undefined) continue;
    if (command === null || !owners.has(command)) {
      throw new ArgsError(
        "USAGE_OPTION_NOT_ALLOWED",
        `option ${name} is only valid for: ${[...owners].join(", ")}`,
        command,
      );
    }
  }

  const options: GlobalOptions = Object.freeze({
    home: optionValues.get("--home") ?? null,
    config: optionValues.get("--config") ?? null,
    snapshot: optionValues.get("--snapshot") ?? null,
    json: flags.has("--json"),
    quiet: flags.has("--quiet"),
    noColor: flags.has("--no-color"),
    help: flags.has("--help"),
    version: flags.has("--version"),
    force: flags.has("--force"),
    all: flags.has("--all"),
    readOnly: flags.has("--read-only"),
    host: optionValues.get("--host") ?? null,
    dryRun: flags.has("--dry-run"),
    skillsSource: optionValues.get("--skills-source") ?? null,
    bundle: optionValues.get("--bundle") ?? null,
    activate: flags.has("--activate"),
    kind: optionValues.get("--kind") ?? null,
    limit: optionValues.get("--limit") ?? null,
    maxTokens: optionValues.get("--max-tokens") ?? null,
    skill: optionValues.get("--skill") ?? null,
    source: optionValues.get("--source") ?? null,
  });

  return Object.freeze({
    command,
    positionals: Object.freeze(positionals),
    options,
  });
}

/**
 * Best-effort `--json` detection before parsing succeeds, so an error can still
 * be rendered as an envelope. It follows the parser's token consumption: a
 * `--json` used as an option value or placed after `--` does not count.
 */
export function detectJsonIntent(argv: readonly string[]): boolean {
  if (!Array.isArray(argv)) return false;
  const limit = Math.min(argv.length, MAX_ARGV_ENTRIES);
  let positionalOnly = false;
  for (let index = 0; index < limit; index += 1) {
    const token = argv[index];
    if (typeof token !== "string") return false;
    if (positionalOnly) continue;
    if (token === "--") {
      positionalOnly = true;
      continue;
    }
    if (token === "--json") return true;
    const spec = OPTION_BY_NAME.get(token);
    if (spec !== undefined && spec.argument !== null) index += 1;
  }
  return false;
}