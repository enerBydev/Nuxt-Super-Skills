#!/usr/bin/env node
/**
 * Executable entry point of `nuxt-skills`.
 *
 * Responsibilities, in order: parse argv, handle the global --help/--version
 * requests, route the command token, render one outcome and return an exit
 * code declared in `./exit-codes.ts`. Argument errors win over help/version;
 * help wins over version; help/version win over command dispatch.
 *
 * M2-002 registers `init`, M2-003 registers `list`, `get` and `search`,
 * M2-004 registers `source` and `snapshot`, M2-005 registers `update` and
 * M2-006 registers `verify` and `doctor`; the remaining commands are added
 * by later M2 issues and still report an unknown command.
 */
import { realpathSync, writeSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ArgsError, detectJsonIntent, parseArgs, quoteForDisplay } from "./args.js";
import { runAdapterCommand } from "./commands/adapter.js";
import { runGetCommand } from "./commands/get.js";
import { runInitCommand } from "./commands/init.js";
import { runListCommand } from "./commands/list.js";
import { runSearchCommand } from "./commands/search.js";
import { runDoctorCommand } from "./commands/doctor.js";
import { runMcpCommand } from "./commands/mcp.js";
import { runSnapshotCommand } from "./commands/snapshot.js";
import { runSourceCommand } from "./commands/source.js";
import { runUpdateCommand } from "./commands/update.js";
import { runVerifyCommand } from "./commands/verify.js";
import { CliError, EXIT_CODES, UsageError, exitCodeFor, type ExitCode } from "./exit-codes.js";
import { createFileSink, createLogLineSink, createObservability, type Observability, type SpanHandle } from "@nuxt-skills/core";
import {
  CLI_COMMANDS,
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

/** Set when stdout or stderr could not be written; the entry point maps it to INTERNAL. */
let streamFailure = false;
/** True while the debug detail is being reported, so a nested error cannot re-enter. */
let reportingStreamError = false;

function reportStreamError(error: unknown): void {
  streamFailure = true;
  process.exitCode = EXIT_CODES.INTERNAL;
  if (reportingStreamError || process.env["NUXT_SKILLS_DEBUG"] !== "1") return;
  reportingStreamError = true;
  try {
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
    // A synchronous write to fd 2 fails with an errno instead of emitting
    // another 'error' event, so a broken stderr cannot loop forever.
    writeSync(2, `${detail}\n`);
  } catch {
    // stderr itself is broken: there is nowhere left to report.
  } finally {
    reportingStreamError = false;
  }
}

function installStreamGuards(): void {
  process.stdout.on("error", reportStreamError);
  process.stderr.on("error", reportStreamError);
}

function writeToStream(stream: NodeJS.WriteStream, text: string): void {
  try {
    stream.write(text);
  } catch (error) {
    reportStreamError(error);
  }
}

const processIO: CliIO = {
  stdout: (text) => {
    writeToStream(process.stdout, text);
  },
  stderr: (text) => {
    writeToStream(process.stderr, text);
  },
};

/**
 * Build the opt-in local telemetry of one CLI invocation from the environment.
 *
 * - `NUXT_SKILLS_LOG_FORMAT=json` writes JSON Lines logs to stderr.
 * - `NUXT_SKILLS_OBSERVABILITY_DIR=<dir>` writes the log, metric and trace
 *   artifacts under that directory (docs/public/OBSERVABILITY.md section 7).
 *
 * With neither variable set there is no telemetry at all: nothing is written
 * and nothing is sent over the network. Invalid values disable telemetry
 * instead of changing the command outcome.
 */
export function createTelemetryFromEnvironment(
  env: Readonly<Record<string, string | undefined>>,
  stderr: (text: string) => void = (text) => {
    process.stderr.write(text);
  },
): Observability | null {
  const logJson = env["NUXT_SKILLS_LOG_FORMAT"] === "json";
  const directory = env["NUXT_SKILLS_OBSERVABILITY_DIR"];
  const hasDirectory = typeof directory === "string" && directory.length > 0;
  if (!logJson && !hasDirectory) return null;
  try {
    const sinks = [
      ...(logJson ? [createLogLineSink((line) => stderr(`${line}\n`))] : []),
      ...(hasDirectory ? [createFileSink({ directory })] : []),
    ];
    return createObservability({ sinks, env });
  } catch {
    return null;
  }
}

/** Stable code of a CLI failure for telemetry; matches the JSON envelope. */
function errorCodeOf(error: unknown): string {
  return error instanceof CliError ? error.code : "INTERNAL_ERROR";
}

/** Envelope/human label for a command token: sanitized, bounded and never empty. */
function commandLabel(command: string | null): string {
  return command === null || command === "" ? CLI_NAME : quoteForDisplay(command);
}

function unknownCommand(command: string): never {
  throw new UsageError("USAGE_UNKNOWN_COMMAND", `unknown command: ${command}`);
}

interface CommandOutcome {
  readonly kind: "command";
  readonly command: string;
  readonly data: unknown;
  readonly snapshotId?: string;
  readonly human: string;
  /** Diagnosis exit code for a command that renders a report (doctor); absent means 0. */
  readonly exitCode?: ExitCode;
}

type Outcome =
  | { readonly kind: "help" }
  | { readonly kind: "version" }
  | CommandOutcome
  | { readonly kind: "error"; readonly error: unknown };

/**
 * Run one invocation and return its exit code without terminating the
 * process, so the CLI is usable programmatically and from tests.
 */
export async function runCli(
  argv: readonly string[],
  io: CliIO = processIO,
  telemetry: Observability | null = null,
): Promise<number> {
  const wantsJson = detectJsonIntent(argv);
  let command = CLI_NAME;
  let quiet = false;
  let mcpMode = false;
  let outcome: Outcome;
  let telemetryCommand = "none";
  let commandSpan: SpanHandle | null = null;

  // Telemetry is passive: it never changes the outcome, the exit code or the
  // output of the invocation.
  const finishTelemetry = (exitCode: ExitCode, errorCode: string | null): void => {
    if (telemetry === null) return;
    try {
      const status = exitCode === EXIT_CODES.OK ? "ok" : "error";
      if (commandSpan !== null) {
        telemetry.log(
          status === "ok" ? "cli.command.completed" : "cli.command.failed",
          {
            command: telemetryCommand,
            exitCode,
            ...(status === "ok" ? {} : { errorCode: errorCode ?? "INTERNAL_ERROR" }),
          },
        );
        const record = commandSpan.finish({ exitCode });
        commandSpan = null;
        telemetry.observe("nss_query_duration_ms", record.durationMs, {
          command: telemetryCommand,
        });
        telemetry.count("nss_query_total", { command: telemetryCommand, status });
      } else if (status === "error") {
        telemetry.log("cli.command.failed", {
          command: telemetryCommand,
          exitCode,
          errorCode: errorCode ?? "INTERNAL_ERROR",
        });
      }
      if (status === "error") {
        telemetry.count("nss_error_total", { code: errorCode ?? "INTERNAL_ERROR" });
      }
      telemetry.flush();
    } catch {
      // Telemetry never changes the command outcome.
    }
  };

  try {
    const parsed = parseArgs(argv);
    command = commandLabel(parsed.command);
    quiet = parsed.options.quiet;
    telemetryCommand =
      parsed.command !== null && CLI_COMMANDS.includes(parsed.command)
        ? parsed.command
        : parsed.command === null
          ? "none"
          : "unknown";
    if (
      telemetry !== null &&
      parsed.command !== null &&
      parsed.command !== "mcp" &&
      !parsed.options.help &&
      !parsed.options.version
    ) {
      try {
        commandSpan = telemetry.startSpan("cli.command", { command: telemetryCommand });
        telemetry.log("cli.command.started", { command: telemetryCommand });
      } catch {
        commandSpan = null;
      }
    }
    if (parsed.options.help) {
      outcome = { kind: "help" };
    } else if (parsed.options.version) {
      outcome = { kind: "version" };
    } else if (parsed.command === null) {
      throw new UsageError("USAGE_COMMAND_REQUIRED", "a command is required");
    } else if (parsed.command === "init") {
      const result = runInitCommand(parsed, { toolVersion: CLI_VERSION });
      outcome = {
        kind: "command",
        command: "init",
        data: result.data,
        snapshotId: result.snapshotId,
        human: result.human,
      };
    } else if (parsed.command === "list") {
      const result = runListCommand(parsed);
      outcome = {
        kind: "command",
        command: "list",
        data: result.data,
        snapshotId: result.snapshotId,
        human: result.human,
      };
    } else if (parsed.command === "get") {
      const result = runGetCommand(parsed);
      outcome = {
        kind: "command",
        command: "get",
        data: result.data,
        snapshotId: result.snapshotId,
        human: result.human,
      };
    } else if (parsed.command === "search") {
      const result = runSearchCommand(parsed);
      outcome = {
        kind: "command",
        command: "search",
        data: result.data,
        snapshotId: result.snapshotId,
        human: result.human,
      };
    } else if (parsed.command === "source") {
      const result = runSourceCommand(parsed);
      outcome = {
        kind: "command",
        command: "source",
        data: result.data,
        snapshotId: result.snapshotId,
        human: result.human,
      };
    } else if (parsed.command === "update") {
      const result = runUpdateCommand(parsed, { toolVersion: CLI_VERSION });
      outcome = {
        kind: "command",
        command: "update",
        data: result.data,
        snapshotId: result.snapshotId,
        human: result.human,
      };
    } else if (parsed.command === "verify") {
      const result = runVerifyCommand(parsed);
      outcome = {
        kind: "command",
        command: "verify",
        data: result.data,
        ...(result.snapshotId === undefined ? {} : { snapshotId: result.snapshotId }),
        human: result.human,
      };
    } else if (parsed.command === "doctor") {
      const result = runDoctorCommand(parsed);
      outcome = {
        kind: "command",
        command: "doctor",
        data: result.data,
        human: result.human,
        exitCode: result.exitCode,
      };
    } else if (parsed.command === "adapter") {
      const result = runAdapterCommand(parsed, { toolVersion: CLI_VERSION });
      outcome = {
        kind: "command",
        command: "adapter",
        data: result.data,
        human: result.human,
      };
    } else if (parsed.command === "mcp") {
      mcpMode = true;
      return await runMcpCommand(parsed, undefined, telemetry);
    } else if (parsed.command === "snapshot") {
      const result = runSnapshotCommand(parsed, { toolVersion: CLI_VERSION });
      outcome = {
        kind: "command",
        command: "snapshot",
        data: result.data,
        ...(result.snapshotId === undefined ? {} : { snapshotId: result.snapshotId }),
        human: result.human,
      };
    } else {
      unknownCommand(command);
    }
  } catch (error) {
    if (error instanceof ArgsError) {
      command = commandLabel(error.command);
      // The command token was already seen: keep stdout protocol-clean even
      // when a later argument fails to parse.
      if (error.command === "mcp") mcpMode = true;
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
  if (outcome.kind === "command") {
    if (wantsJson) {
      io.stdout(
        renderJson(successEnvelope(outcome.command, outcome.data, outcome.snapshotId)),
      );
    } else if (!quiet) {
      io.stdout(outcome.human);
    }
    const commandExitCode = outcome.exitCode ?? EXIT_CODES.OK;
    finishTelemetry(commandExitCode, null);
    return commandExitCode;
  }

  const exitCode = exitCodeFor(outcome.error);
  // mcp owns stdout for the protocol: even a usage error is rendered to
  // stderr so a host never receives a CLI envelope instead of JSON-RPC.
  if (mcpMode) {
    io.stderr(renderHumanError(outcome.error));
    return exitCode;
  }
  if (wantsJson) {
    io.stdout(renderJson(errorEnvelope(command, outcome.error)));
  } else {
    io.stderr(renderHumanError(outcome.error));
  }
  finishTelemetry(exitCode, errorCodeOf(outcome.error));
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
  installStreamGuards();
  const telemetry = createTelemetryFromEnvironment(process.env, (text) => {
    writeToStream(process.stderr, text);
  });
  const exitCode = await runCli(process.argv.slice(2), processIO, telemetry);
  process.exitCode = streamFailure ? EXIT_CODES.INTERNAL : exitCode;
}
