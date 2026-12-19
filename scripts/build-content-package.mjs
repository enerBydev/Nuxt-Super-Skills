#!/usr/bin/env node
/**
 * Build the @nuxt-skills/content package from the canonical corpus.
 *
 * Usage: node scripts/build-content-package.mjs [--corpus <dir>] [--output <dir>]
 *          [--created-at <iso>] [--check] [--json] [--quiet]
 *
 * Defaults: corpus is this repository (skills/, references/, sources/) and the
 * output is packages/content. The bundle is exactly one verified snapshot
 * directory (manifest.json, meta.json, every unit, the source registry,
 * lockfile and locked source content) plus the generated package entry point
 * that exports its ID and directory.
 *
 * Reproducibility: the snapshot ID is the SHA-256 of the canonical manifest,
 * and meta.json is deterministic (--created-at, else SOURCE_DATE_EPOCH, else
 * midnight UTC of the newest source retrieval date), so two builds of the same
 * corpus produce byte-identical bundles and packed tarballs.
 *
 * --check builds into a temporary store, compares the result byte for byte
 * with the checked-out package and writes nothing; it exits 1 on drift.
 *
 * Offline only: this script never performs a network request.
 *
 * Exit codes: 0 success (and no drift with --check), 2 usage, 4 integrity or
 * validation failure, 1 drift or unexpected I/O failure.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CORE_ENTRY = resolve(REPO_ROOT, "packages/core/dist/index.js");
const DEFAULTS = Object.freeze({
  corpus: REPO_ROOT,
  output: resolve(REPO_ROOT, "packages/content"),
});
const USAGE =
  "Usage: node scripts/build-content-package.mjs [--corpus <dir>] [--output <dir>] [--created-at <iso>] [--check] [--json] [--quiet]";
const FILE_MODE = 0o644;
const DIRECTORY_MODE = 0o755;
const FIXED_MTIME = new Date("2000-01-01T00:00:00.000Z");

function parseArgs(argv) {
  const options = {
    corpus: DEFAULTS.corpus,
    output: DEFAULTS.output,
    createdAt: null,
    check: false,
    json: false,
    quiet: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--corpus" || argument === "--output" || argument === "--created-at") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(argument + " needs a value");
      index += 1;
      if (argument === "--corpus") options.corpus = resolve(value);
      else if (argument === "--output") options.output = resolve(value);
      else options.createdAt = value;
    } else if (argument === "--check") options.check = true;
    else if (argument === "--json") options.json = true;
    else if (argument === "--quiet") options.quiet = true;
    else if (argument === "--help" || argument === "-h") options.help = true;
    else throw new Error("unknown argument: " + argument);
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
  return { code: "CONTENT_BUILD_FAILED", message: error instanceof Error ? error.message : "content build failed" };
}

function packageVersion(output) {
  const manifest = JSON.parse(readFileSync(join(output, "package.json"), "utf8"));
  if (typeof manifest.version !== "string" || manifest.version.length === 0) {
    throw Object.assign(new Error("packages/content/package.json has no version"), { code: "CONTENT_VERSION_MISSING" });
  }
  return manifest.version;
}

/** Deterministic meta timestamp: explicit, SOURCE_DATE_EPOCH or the newest retrieval date. */
function createdAtFor(options, corpus) {
  if (options.createdAt !== null) return options.createdAt;
  const epoch = process.env.SOURCE_DATE_EPOCH;
  if (typeof epoch === "string" && epoch.length > 0) {
    if (!/^\d+$/.test(epoch)) throw Object.assign(new Error("SOURCE_DATE_EPOCH must be a Unix timestamp"), { code: "CONTENT_DATE_INVALID" });
    return new Date(Number(epoch) * 1000).toISOString();
  }
  const lock = JSON.parse(readFileSync(join(corpus, "sources/registry.lock.json"), "utf8"));
  const dates = (Array.isArray(lock.sources) ? lock.sources : [])
    .map((source) => source && source.retrieved_at)
    .filter((value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value));
  if (dates.length === 0) {
    throw Object.assign(new Error("no source retrieval date to derive meta.json from; pass --created-at"), {
      code: "CONTENT_DATE_MISSING",
    });
  }
  return dates.sort().at(-1) + "T00:00:00.000Z";
}

/** Sorted, symlink-free inventory of a directory tree. */
function walk(root, relative = "") {
  const entries = [];
  const listing = readdirSync(join(root, relative), { withFileTypes: true }).sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
  for (const entry of listing) {
    const path = relative === "" ? entry.name : relative + "/" + entry.name;
    if (entry.isSymbolicLink()) {
      throw Object.assign(new Error("symlink in the snapshot tree: " + path), { code: "CONTENT_TREE_INVALID" });
    }
    if (entry.isDirectory()) {
      entries.push({ path, type: "directory" });
      entries.push(...walk(root, path));
    } else if (entry.isFile()) {
      entries.push({ path, type: "file" });
    } else {
      throw Object.assign(new Error("special file in the snapshot tree: " + path), { code: "CONTENT_TREE_INVALID" });
    }
  }
  return entries;
}

function copyTree(from, to) {
  rmSync(to, { recursive: true, force: true });
  mkdirSync(to, { recursive: true, mode: DIRECTORY_MODE });
  const entries = walk(from);
  const directories = [];
  for (const entry of entries) {
    const target = join(to, ...entry.path.split("/"));
    if (entry.type === "directory") {
      mkdirSync(target, { recursive: true, mode: DIRECTORY_MODE });
      directories.push(target);
    } else {
      writeFileSync(target, readFileSync(join(from, ...entry.path.split("/"))), { mode: FILE_MODE });
      chmodSync(target, FILE_MODE);
      utimesSync(target, FIXED_MTIME, FIXED_MTIME);
    }
  }
  for (const directory of directories.reverse()) {
    chmodSync(directory, DIRECTORY_MODE);
    utimesSync(directory, FIXED_MTIME, FIXED_MTIME);
  }
}

function compareTrees(expected, actual) {
  if (!existsSync(actual)) return ["missing: " + actual];
  const expectedEntries = walk(expected);
  const actualEntries = walk(actual);
  const expectedByPath = new Map(expectedEntries.map((entry) => [entry.path, entry.type]));
  const actualByPath = new Map(actualEntries.map((entry) => [entry.path, entry.type]));
  const problems = [];
  for (const [path, type] of expectedByPath) {
    if (!actualByPath.has(path)) problems.push("missing: " + path);
    else if (actualByPath.get(path) !== type) problems.push("type changed: " + path);
    else if (type === "file") {
      const left = readFileSync(join(expected, ...path.split("/")));
      const right = readFileSync(join(actual, ...path.split("/")));
      if (!left.equals(right)) problems.push("content changed: " + path);
    }
  }
  for (const path of actualByPath.keys()) {
    if (!expectedByPath.has(path)) problems.push("extra: " + path);
  }
  return problems.sort();
}

function entryPoint(snapshotId) {
  return [
    "// Generated by scripts/build-content-package.mjs from the canonical corpus. Do not edit.",
    "// The snapshot is verified at build time; the ID is the SHA-256 of its canonical manifest.",
    'import { fileURLToPath } from "node:url";',
    "",
    "/** Snapshot ID of the bundled canonical content. */",
    'export const SNAPSHOT_ID = "' + snapshotId + '";',
    "",
    "/** Absolute path of the bundled snapshot directory. */",
    'export const SNAPSHOT_DIRECTORY = fileURLToPath(new URL("../snapshot", import.meta.url));',
    "",
  ].join("\n");
}

function typeDeclaration() {
  return [
    "/** Snapshot ID of the bundled canonical content. */",
    "export declare const SNAPSHOT_ID: string;",
    "",
    "/** Absolute path of the bundled snapshot directory. */",
    "export declare const SNAPSHOT_DIRECTORY: string;",
    "",
  ].join("\n");
}

function writeEntryPoint(output, snapshotId) {
  const directory = join(output, "dist");
  mkdirSync(directory, { recursive: true, mode: DIRECTORY_MODE });
  writeFileSync(join(directory, "index.js"), entryPoint(snapshotId), { mode: FILE_MODE });
  writeFileSync(join(directory, "index.d.ts"), typeDeclaration(), { mode: FILE_MODE });
}

async function build(options) {
  if (!existsSync(CORE_ENTRY)) {
    throw Object.assign(new Error("the core package is not built; run npm run build first"), {
      code: "CORE_NOT_BUILT",
      name: "SnapshotError",
    });
  }
  const { buildSnapshot, verifySnapshot } = await import(CORE_ENTRY);
  const version = packageVersion(options.output);
  const createdAt = createdAtFor(options, options.corpus);
  const store = mkdtempSync(join(tmpdir(), "nuxt-skills-content-"));
  try {
    const result = buildSnapshot({
      corpusRoot: options.corpus,
      storeDir: store,
      meta: { createdAt, toolVersion: "@nuxt-skills/content@" + version },
    });
    const verification = verifySnapshot({ directory: result.directory, expectedId: result.id });
    const staging = join(options.output, ".snapshot-build");
    copyTree(verification.directory, staging);
    const summary = {
      ok: true,
      command: "content-package",
      mode: options.check ? "check" : "build",
      snapshotId: verification.id,
      directoryName: verification.directoryName,
      unitCount: verification.unitCount,
      sourceCount: verification.sourceCount,
      byteCount: verification.byteCount,
      packageVersion: version,
      createdAt,
    };
    if (options.check) {
      let problems;
      try {
        problems = compareTrees(staging, join(options.output, "snapshot"));
      } finally {
        rmSync(staging, { recursive: true, force: true });
      }
      const expectedEntry = entryPoint(verification.id);
      const expectedTypes = typeDeclaration();
      const actualEntry = existsSync(join(options.output, "dist/index.js"))
        ? readFileSync(join(options.output, "dist/index.js"), "utf8")
        : null;
      const actualTypes = existsSync(join(options.output, "dist/index.d.ts"))
        ? readFileSync(join(options.output, "dist/index.d.ts"), "utf8")
        : null;
      if (actualEntry !== expectedEntry) problems.push("content changed: dist/index.js");
      if (actualTypes !== expectedTypes) problems.push("content changed: dist/index.d.ts");
      if (problems.length > 0) {
        return { ...summary, ok: false, code: "CONTENT_DRIFT", problems, exitCode: 1 };
      }
      return { ...summary, exitCode: 0 };
    }
    rmSync(join(options.output, "snapshot"), { recursive: true, force: true });
    renameSync(staging, join(options.output, "snapshot"));
    writeEntryPoint(options.output, verification.id);
    return { ...summary, exitCode: 0 };
  } finally {
    rmSync(store, { recursive: true, force: true });
  }
}

async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(error.message + "\n" + USAGE + "\n");
    return 2;
  }
  if (options.help) {
    process.stdout.write(USAGE + "\n");
    return 0;
  }
  try {
    const summary = await build(options);
    if (options.json) process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
    else if (!options.quiet) {
      if (summary.ok) {
        process.stdout.write(
          (options.check ? "verified " : "built ") + summary.snapshotId + "\n" +
            "units: " + summary.unitCount + " sources: " + summary.sourceCount + " bytes: " + summary.byteCount + "\n" +
            "package: @nuxt-skills/content@" + summary.packageVersion + "\n",
        );
      } else {
        process.stderr.write("CONTENT_DRIFT: the content package is stale\n" + summary.problems.join("\n") + "\n");
      }
    }
    if (!summary.ok && options.quiet) process.stderr.write("CONTENT_DRIFT\n");
    return summary.exitCode;
  } catch (error) {
    const { code, message } = describe(error);
    const exitCode = exitCodeFor(error);
    if (options.json) {
      process.stdout.write(JSON.stringify({ ok: false, command: "content-package", code, message, exitCode }, null, 2) + "\n");
    } else {
      process.stderr.write(code + ": " + message + "\n");
    }
    return exitCode;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
