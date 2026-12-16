#!/usr/bin/env node
/**
 * Executable entry point of `nuxt-skills`.
 *
 * Responsibilities, in order: parse argv, handle the global --help/--version
 * requests, route the command token, render one outcome and return an exit
 * code declared in `./exit-codes.ts`. Argument errors win over help/version;
 * help wins over version; help/version win over command dispatch.
 *
 * No command exists at M2-001: the skeleton routes the token and reports an
 * unknown command. Later M2 issues register handlers here.
 */
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ArgsError, detectJsonIntent, parseArgs, quoteForDisplay } from "./args.js";
import { EXIT_CODES, UsageError, exitCodeFor } from "./exit-codes.js";
import {
  CLI_NAME,
  errorEnvelope,
  helpData,
  renderHelp,
  renderHumanError,
  renderJson,
  renderVersion,
  successEnvelope,
  versionData,
} from "./output.js";

/** Single source of the reported version; a contract test keeps it equal to package.json. */
export const CLI_VERSION = "0.0.0";

export interface CliIO {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

const processIO: CliIO = {
  stdout: (text) => {
    process.stdout.write(text);
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
};

function unknownCommand(command: string): never {
  throw new UsageError("USAGE_UNKNOWN_COMMAND", `unknown command: ${quoteForDisplay(command)}`);
}

/**
 * Run one invocation and return its exit code without terminating the
 * process, so the CLI is usable programmatically and from tests.
 */
export function runCli(argv: readonly string[], io: CliIO = processIO): number {
  const wantsJson = detectJsonIntent(argv);
  let command = CLI_NAME;
  let outcome: { readonly kind: "help" } | { readonly kind: "version" } | {
    readonly kind: "error";
    readonly error: unknown;
  };

  try {
    const parsed = parseArgs(argv);
    command = parsed.command ?? CLI_NAME;
    if (parsed.options.help) {
      outcome = { kind: "help" };
    } else if (parsed.options.version) {
      outcome = { kind: "version" };
    } else if (parsed.command === null) {
      throw new UsageError("USAGE_COMMAND_REQUIRED", "a command is required");
    } else {
      unknownCommand(parsed.command);
    }
  } catch (error) {
    if (error instanceof ArgsError && error.command !== null) {
      command = error.command;
    }
    outcome = { kind: "error", error };
  }

  if (outcome.kind === "help") {
    io.stdout(wantsJson ? renderJson(successEnvelope("help", helpData(CLI_VERSION))) : renderHelp(CLI_VERSION));
    return EXIT_CODES.OK;
  }
  if (outcome.kind === "version") {
    io.stdout(wantsJson ? renderJson(successEnvelope("version", versionData(CLI_VERSION))) : renderVersion(CLI_VERSION));
    return EXIT_CODES.OK;
  }

  const exitCode = exitCodeFor(outcome.error);
  if (wantsJson) {
    io.stdout(renderJson(errorEnvelope(command, outcome.error)));
  } else {
    io.stderr(renderHumanError(outcome.error));
  }
  return exitCode;
}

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
  process.exitCode = runCli(process.argv.slice(2));
}