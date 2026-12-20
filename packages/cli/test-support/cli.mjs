/**
 * Shared helpers for the CLI tests: paths to the built entry point and a
 * subprocess runner that executes the real binary, never a mock.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const repoRoot = path.resolve(cliRoot, "../..");
export const binaryPath = path.join(cliRoot, "dist/main.js");
export const indexUrl = new URL("../dist/index.js", import.meta.url).href;

/**
 * Host configuration variables the adapter reads. A test environment that
 * inherited one would move the adapter's paths, so the runner strips them
 * unless the test passes its own value.
 */
export const HOST_CONFIG_ENV_VARS = [
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "GEMINI_CONFIG_DIR",
  "GEMINI_CLI_HOME",
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_DIR",
];

export function runBinary(args, options = {}) {
  const { env = {}, cwd = repoRoot } = options;
  const base = { ...process.env };
  for (const name of HOST_CONFIG_ENV_VARS) delete base[name];
  const result = spawnSync(process.execPath, [binaryPath, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...base, ...env },
    timeout: 30_000,
  });
  if (result.error) throw result.error;
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

export function parseJson(result) {
  return JSON.parse(result.stdout);
}