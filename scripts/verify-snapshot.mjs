#!/usr/bin/env node
/**
 * Verify one or every snapshot in a store.
 *
 * Usage: node scripts/verify-snapshot.mjs [--store <dir>] [--id <sha256:...>] [--json] [--quiet]
 *
 * Defaults: store snapshots/. Without --id every stored snapshot is verified.
 * Recomputes the manifest ID, every unit hash and size, and the
 * registry/lockfile/corpus provenance. Offline only.
 *
 * Exit codes: 0 verified, 2 usage, 4 integrity failure, 5 no store/snapshot,
 * 1 unexpected I/O failure.
 */
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CORE_ENTRY = resolve(REPO_ROOT, "packages/core/dist/index.js");
const DEFAULT_STORE = resolve(REPO_ROOT, "snapshots");
const USAGE =
  "Usage: node scripts/verify-snapshot.mjs [--store <dir>] [--id <sha256:...>] [--json] [--quiet]";

function parseArgs(argv) {
  const options = { store: DEFAULT_STORE, id: null, json: false, quiet: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--store" || argument === "--id") {
      const value = argv[++index];
      if (value === undefined || value.startsWith("--")) throw new Error(`${argument} needs a value`);
      if (argument === "--store") options.store = resolve(value);
      else options.id = value;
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
  return { code: "VERIFY_FAILED", message: "snapshot verification failed" };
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
    const { SNAPSHOT_ID_PATTERN, listSnapshots, verifySnapshot } = await import(CORE_ENTRY);
    if (options.id !== null && !SNAPSHOT_ID_PATTERN.test(options.id)) {
      throw Object.assign(new Error("--id must be sha256:<64 lowercase hex>"), {
        code: "SNAPSHOT_ID_INVALID",
        name: "SnapshotError",
      });
    }
    const stored = listSnapshots(options.store);
    const targets = options.id === null ? stored : stored.filter((entry) => entry.id === options.id);
    if (targets.length === 0) {
      throw Object.assign(new Error("no snapshot is installed in the store"), {
        code: "SNAPSHOT_NOT_FOUND",
        name: "SnapshotError",
      });
    }
    const results = [];
    for (const entry of targets) {
      try {
        const verification = verifySnapshot({ directory: entry.directory, expectedId: entry.id });
        results.push({
          id: verification.id,
          ok: true,
          unitCount: verification.unitCount,
          sourceCount: verification.sourceCount,
          byteCount: verification.byteCount,
        });
      } catch (error) {
        const { code, message } = describe(error);
        results.push({ id: entry.id, ok: false, code, message });
      }
    }
    const failed = results.filter((result) => !result.ok);
    const payload = {
      ok: failed.length === 0,
      command: "verify-snapshot",
      count: results.length,
      verified: results.length - failed.length,
      failed: failed.length,
      snapshots: results,
    };
    if (options.json) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    else if (!options.quiet) {
      for (const result of results) {
        if (result.ok) {
          process.stdout.write(
            `verified ${result.id} units: ${result.unitCount} sources: ${result.sourceCount} bytes: ${result.byteCount}\n`,
          );
        } else {
          process.stderr.write(`failed ${result.id} ${result.code}: ${result.message}\n`);
        }
      }
    }
    process.exitCode = failed.length === 0 ? 0 : 4;
  } catch (error) {
    const exitCode = exitCodeFor(error);
    const { code, message } = describe(error);
    if (options.json) {
      process.stdout.write(
        `${JSON.stringify({ ok: false, command: "verify-snapshot", code, message, exitCode }, null, 2)}\n`,
      );
    } else {
      process.stderr.write(`${code}: ${message}\n`);
    }
    process.exitCode = exitCode;
  }
}

await main();