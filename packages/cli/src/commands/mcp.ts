/**
 * `mcp`: start the read-only MCP server over stdio.
 *
 * Contract (docs/public/API.md §4.11 and §5): `nuxt-skills mcp [--read-only]`
 * hands stdin/stdout to the server and never emits a CLI envelope on stdout
 * while the protocol is running. `--read-only` is the only mode and the
 * default. The command validates the invocation and dispatches; all protocol
 * behavior lives in `@nuxt-skills/mcp`.
 */
import type { Readable, Writable } from "node:stream";
import type { Observability } from "@nuxt-skills/core";
import { runMcpServer } from "@nuxt-skills/mcp";
import type { ParsedArgs } from "../args.js";
import { UsageError } from "../exit-codes.js";
import { configOverridesFor } from "./snapshot-context.js";

export interface McpCommandIo {
  readonly stdin: Readable;
  readonly stdout: Writable;
  readonly stderr: Writable;
}

function processIo(): McpCommandIo {
  return { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr };
}

/**
 * Run `mcp` until EOF or a signal. Returns the server exit code (0 clean,
 * 1 transport failure). Throws a `UsageError` before the server starts when
 * the invocation is invalid.
 */
export async function runMcpCommand(
  parsed: ParsedArgs,
  io: McpCommandIo = processIo(),
  observability: Observability | null = null,
): Promise<number> {
  if (parsed.positionals.length > 1) {
    throw new UsageError("USAGE_UNEXPECTED_ARGUMENT", "mcp does not accept positional arguments");
  }
  if (parsed.options.json) {
    throw new UsageError(
      "USAGE_OPTION_NOT_ALLOWED",
      "--json is not valid for mcp: stdout carries the JSON-RPC protocol",
    );
  }
  // --read-only is the only mode and the default; the flag is accepted so a
  // future mode cannot silently change behavior, and has no effect today.
  // The server pins the session snapshot once at startup; --snapshot is an
  // override that must agree with the pin (loadSession refuses a mismatch).
  return runMcpServer(io, {
    snapshot: { overrides: configOverridesFor(parsed), cwd: process.cwd() },
    observability,
  });
}
