#!/usr/bin/env node
/**
 * Build an immutable snapshot from the fixture corpus and registry.
 *
 * Usage: node scripts/build-snapshot.mjs [--corpus <dir>] [--store <dir>] [--json] [--quiet]
 *
 * Defaults: corpus packages/core/test/fixtures/corpus, store snapshots/.
 * Offline only: this script never performs a network request.
 *
 * Exit codes: 0 success, 2 usage, 4 integrity/validation failure,
 * 5 store or snapshot unavailable, 1 unexpected I/O failure.
 */
import { existsSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CORE_ENTRY = resolve(REPO_ROOT, "packages/core/dist/index.js");
const DEFAULTS = Object.freeze({
  corpus: resolve(REPO_ROOT, "packages/core/test/fixtures/corpus"),
  store: resolve(REPO_ROOT, "snapshots"),
});
const USAGE =
  "Usage: node scripts/build-snapshot.mjs [--corpus <dir>] [--store <dir>] [--json] [--quiet]";

/**
 * Last component of a snapshot path using the host path rules. Exported so the
 * platform-independent part can be unit tested; Windows itself is not claimed
 * as tested evidence.
 */
export function snapshotDirectoryNameOf(directory) {
  return basename(directory);
}

function parseArgs(argv) {
  const options = { corpus: DEFAULTS.corpus, store: DEFAULTS.store, json: false, quiet: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--corpus" || argument === "--store") {
      const value = argv[++index];
      if (value === undefined || value.startsWith("--")) throw new Error(`${argument} needs a value`);
      options[argument.slice(2)] = resolve(value);
    } else if (argument === "--json") options.json = true;
    else if (argument === "--quiet") options.quiet = true;
    else if (argument === "--help" || argument === "-h") options.help = true;
    else throw new Error(`unknown argument: ${argument}`);
  }
  return options;
}

function exitCodeFor(error) {
  if (error && typeof error === "object" && error.name === "SnapshotError") {
    if (error.code === "SNAPSHOT_NOT_FOUND" || error.code === "SNAPSHOT_STORE_INVALID") return 5;
    if (error.code === "SNAPSHOT_WRITE_FAILED") return 1;
    return 4;
  }
  if (error && typeof error === "object" && error.name === "FsSafeError") return 4;
  return 1;
}

function describe(error) {
  if (error && typeof error === "object" && typeof error.code === "string") {
    return { code: error.code, message: typeof error.message === "string" ? error.message : error.code };
  }
  return { code: "BUILD_FAILED", message: "snapshot build failed" };
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n${USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  try {
    if (!existsSync(CORE_ENTRY)) {
      throw Object.assign(new Error("the core package is not built; run npm run build first"), {
        code: "CORE_NOT_BUILT",
        name: "SnapshotError",
      });
    }
    const { buildSnapshot } = await import(CORE_ENTRY);
    const result = buildSnapshot({ corpusRoot: options.corpus, storeDir: options.store });
    const payload = {
      ok: true,
      command: "build-snapshot",
      id: result.id,
      directoryName: snapshotDirectoryNameOf(result.directory),
      created: result.created,
      unitCount: result.unitCount,
      sourceCount: result.sourceCount,
      byteCount: result.byteCount,
    };
    if (options.json) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    else if (!options.quiet) {
      process.stdout.write(
        `${result.created ? "created" : "reused"} ${result.id}\n` +
          `units: ${result.unitCount} sources: ${result.sourceCount} bytes: ${result.byteCount}\n` +
          `directory: ${payload.directoryName}\n`,
      );
    }
  } catch (error) {
    const exitCode = exitCodeFor(error);
    const { code, message } = describe(error);
    if (options.json) {
      process.stdout.write(
        `${JSON.stringify({ ok: false, command: "build-snapshot", code, message, exitCode }, null, 2)}\n`,
      );
    } else {
      process.stderr.write(`${code}: ${message}\n`);
    }
    process.exitCode = exitCode;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}