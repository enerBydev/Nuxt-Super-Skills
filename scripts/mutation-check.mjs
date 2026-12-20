#!/usr/bin/env node
/**
 * Mutation check: prove that a designated test fails when one specific fix is
 * reverted.
 *
 * Each entry of `MUTATIONS` embeds a small patch: the exact source text a fix
 * introduced and the text that replaces it (its pre-fix form). For one named
 * mutation the script copies this repository to a temporary directory, applies
 * the patch there, rebuilds the workspace, runs the designated test file and
 * requires a non-zero exit. The copy is deleted afterwards and the real
 * repository is never written; its source file hash is checked before and
 * after. A mutation whose test still passes was not covered by the suite and
 * is reported as SURVIVED (exit 1).
 *
 * Usage:
 *   node scripts/mutation-check.mjs --list
 *   node scripts/mutation-check.mjs --mutation <id> [--mutation <id> ...] [--json]
 *   node scripts/mutation-check.mjs --all [--json]
 *
 * `test/mutation-policy.test.mjs` validates every definition statically:
 * unique id, the patch applies exactly once, and the designated test exists.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Repository root (the parent of scripts/). */
export const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

const BUILD_TIMEOUT_MS = 10 * 60 * 1000;
const TEST_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * Documented mutations. `find` is the line a fix added and `replace` is what
 * the code looked like before the fix: applying the patch reverts exactly that
 * fix. `test` is the file that must fail when the fix is gone.
 */
export const MUTATIONS = Object.freeze(
  [
    Object.freeze({
      id: "core-exclusive-write",
      category: "core-security",
      issue: "ISS-H1-001 (#103 hardening lineage)",
      description:
        "Drop O_EXCL from writeFileExclusive so an existing file is opened and overwritten instead of refused.",
      file: "packages/core/src/fs-safe.ts",
      find: "      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),",
      replace: "      constants.O_WRONLY | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0),",
      test: "packages/core/test/security.test.mjs",
    }),
    Object.freeze({
      id: "mcp-bounded-echo",
      category: "mcp-security",
      issue: "ISS-H1-003 (#105 MCP conformance)",
      description:
        "Return request-controlled names verbatim in errors instead of bounding them to MAX_ECHOED_NAME_LENGTH.",
      file: "packages/mcp/src/protocol.ts",
      find:
        "  if (text.length <= MAX_ECHOED_NAME_LENGTH) return text;\n  return `${truncateText(text, MAX_ECHOED_NAME_LENGTH - 1)}…`;",
      replace: "  return text;",
      test: "packages/mcp/test/security.test.mjs",
    }),
    Object.freeze({
      id: "canonical-json-key-order",
      category: "determinism",
      issue: "ISS-M1 determinism contract",
      description:
        "Serialize object keys in insertion order instead of the canonical sorted order.",
      file: "packages/core/src/json.ts",
      find: "  const keys = Object.keys(object).sort(compareJsonKeys);",
      replace: "  const keys = Object.keys(object);",
      test: "packages/core/test/determinism.test.mjs",
    }),
  ].map((mutation) => Object.freeze(mutation)),
);

const MUTATION_FIELDS = Object.freeze([
  "id",
  "category",
  "issue",
  "description",
  "file",
  "find",
  "replace",
  "test",
]);

/**
 * Static validation of mutation definitions. Returns a list of human-readable
 * problems; an empty list means every patch applies exactly once and every
 * designated test exists under `root`.
 */
export function mutationIssues(root = REPO_ROOT, mutations = MUTATIONS) {
  const issues = [];
  const ids = new Set();
  for (const mutation of mutations) {
    const label = typeof mutation?.id === "string" ? mutation.id : "(without id)";
    for (const field of MUTATION_FIELDS) {
      if (typeof mutation?.[field] !== "string" || mutation[field].trim() === "") {
        issues.push(`${label}: missing ${field}`);
      }
    }
    if (typeof mutation?.id === "string") {
      if (ids.has(mutation.id)) issues.push(`${label}: duplicate id`);
      ids.add(mutation.id);
    }
    if (typeof mutation?.file === "string") {
      const source = path.join(root, mutation.file);
      if (!existsSync(source)) {
        issues.push(`${label}: source ${mutation.file} does not exist`);
      } else if (typeof mutation.find === "string" && typeof mutation.replace === "string") {
        const text = readFileSync(source, "utf8");
        const occurrences = text.split(mutation.find).length - 1;
        if (occurrences !== 1) {
          issues.push(`${label}: the patch matches ${occurrences} times in ${mutation.file}, expected exactly 1`);
        }
        if (mutation.find === mutation.replace) {
          issues.push(`${label}: the patch does not change anything`);
        }
      }
    }
    if (typeof mutation?.test === "string" && !existsSync(path.join(root, mutation.test))) {
      issues.push(`${label}: designated test ${mutation.test} does not exist`);
    }
  }
  return issues;
}

function skipEntry(source) {
  const name = path.basename(source);
  if ([".git", "coverage", "reports", "snapshots", ".nuxt-skills"].includes(name)) return false;
  try {
    if (name === "dist" && lstatSync(source).isDirectory()) return false;
  } catch {
    return false;
  }
  return true;
}

function copyRepository(destination) {
  cpSync(REPO_ROOT, destination, {
    recursive: true,
    filter: skipEntry,
    // Workspace symlinks (node_modules/@nuxt-skills/*) must keep their
    // relative targets so they resolve inside the copy, not the original.
    verbatimSymlinks: true,
  });
}

function sha256File(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function run(command, args, cwd, timeout) {
  return spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    timeout,
    maxBuffer: 128 * 1024 * 1024,
    env: { ...process.env, CI: "1", NO_COLOR: "1" },
  });
}

function npmCommand() {
  return process.platform === "win32" ? "npm.cmd" : "npm";
}

/** First lines of the test output that name the failure. */
function failureSummary(output) {
  const interesting = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^(?:not ok|✖|AssertionError|Error:|expected|actual)/.test(line));
  return interesting.slice(0, 6);
}

/**
 * Run one mutation in an isolated copy. Returns a report object; never throws
 * for a test result, only for an unusable definition or build.
 */
export function runMutation(mutation) {
  const started = Date.now();
  const source = path.join(REPO_ROOT, mutation.file);
  const before = sha256File(source);
  const directory = mkdtempSync(path.join(tmpdir(), `nss-mutation-${mutation.id}-`));
  let report;
  try {
    report = executeMutation(mutation, directory, started);
  } finally {
    // The copy is the only tree that was patched: delete it, never restore it
    // over the real repository.
    rmSync(directory, { recursive: true, force: true });
  }
  if (sha256File(source) !== before) {
    throw new Error(`${mutation.id}: the real repository file ${mutation.file} changed`);
  }
  return report;
}

function executeMutation(mutation, directory, started) {
  copyRepository(directory);

  const target = path.join(directory, mutation.file);
  const text = readFileSync(target, "utf8");
  const occurrences = text.split(mutation.find).length - 1;
  if (occurrences !== 1) {
    throw new Error(`${mutation.id}: the patch matches ${occurrences} times in ${mutation.file}`);
  }
  writeFileSync(target, text.replace(mutation.find, mutation.replace));

  const build = run(npmCommand(), ["run", "build"], directory, BUILD_TIMEOUT_MS);
  const buildMs = Date.now() - started;
  if (build.status !== 0) {
    return {
      id: mutation.id,
      category: mutation.category,
      test: mutation.test,
      killed: false,
      invalid: true,
      buildExitCode: build.status,
      testExitCode: null,
      durationMs: Date.now() - started,
      failure: failureSummary((build.stdout ?? "") + (build.stderr ?? "")),
      note: "the mutated tree does not build; the mutation is not a valid test of the suite",
    };
  }

  const testStarted = Date.now();
  const result = run(process.execPath, ["--test", mutation.test], directory, TEST_TIMEOUT_MS);
  const killed = result.status !== 0;
  return {
    id: mutation.id,
    category: mutation.category,
    test: mutation.test,
    killed,
    invalid: false,
    buildExitCode: build.status,
    buildMs,
    testExitCode: result.status,
    testMs: Date.now() - testStarted,
    durationMs: Date.now() - started,
    failure: killed ? failureSummary((result.stdout ?? "") + (result.stderr ?? "")) : [],
    note: killed
      ? "the designated test fails without the fix"
      : "the designated test still passes: the fix is not covered",
  };
}

function parseArgs(argv) {
  const options = { list: false, all: false, json: false, help: false, mutations: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--list") options.list = true;
    else if (argument === "--all") options.all = true;
    else if (argument === "--json") options.json = true;
    else if (argument === "--help" || argument === "-h") options.help = true;
    else if (argument === "--mutation") options.mutations.push(argv[++index]);
    else throw new Error(`unknown argument: ${argument}`);
  }
  return options;
}

function usage() {
  return [
    "Usage: node scripts/mutation-check.mjs --list | --all | --mutation <id> [...]",
    "",
    "  --list          print the documented mutations",
    "  --mutation <id> run one mutation (repeatable)",
    "  --all           run every documented mutation",
    "  --json          machine-readable report",
  ].join("\n");
}

function printReport(report) {
  const lines = [];
  lines.push(`Mutation check: ${report.results.length} mutation(s)`);
  for (const entry of report.results) {
    lines.push(`- ${entry.id} [${entry.category}] test=${entry.test}`);
    lines.push(
      entry.invalid
        ? `  INVALID: build exit ${entry.buildExitCode}`
        : `  ${entry.killed ? "KILLED" : "SURVIVED"}: test exit ${entry.testExitCode} in ${entry.testMs} ms (build ${entry.buildMs} ms)`,
    );
    for (const line of entry.failure) lines.push(`    ${line}`);
    if (entry.note) lines.push(`    ${entry.note}`);
  }
  lines.push(
    report.ok
      ? `Result: PASS (${report.results.length}/${report.results.length} killed)`
      : `Result: FAIL (${report.results.filter((entry) => entry.killed).length}/${report.results.length} killed)`,
  );
  return lines.join("\n");
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n${usage()}\n`);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (options.list) {
    for (const mutation of MUTATIONS) {
      process.stdout.write(`${mutation.id}\t${mutation.category}\t${mutation.test}\t${mutation.description}\n`);
    }
    return;
  }
  const issues = mutationIssues();
  if (issues.length > 0) {
    process.stderr.write(`Invalid mutation definitions:\n${issues.map((issue) => `  - ${issue}`).join("\n")}\n`);
    process.exitCode = 2;
    return;
  }
  const selected = options.all
    ? [...MUTATIONS]
    : MUTATIONS.filter((mutation) => options.mutations.includes(mutation.id));
  const unknown = options.mutations.filter((id) => !MUTATIONS.some((mutation) => mutation.id === id));
  if (unknown.length > 0) {
    process.stderr.write(`Unknown mutation: ${unknown.join(", ")}\n${usage()}\n`);
    process.exitCode = 2;
    return;
  }
  if (selected.length === 0) {
    process.stderr.write(`Select at least one mutation with --mutation or --all\n${usage()}\n`);
    process.exitCode = 2;
    return;
  }
  const results = selected.map((mutation) => runMutation(mutation));
  const report = { ok: results.every((entry) => entry.killed), results };
  process.stdout.write(
    options.json ? `${JSON.stringify(report, null, 2)}\n` : `${printReport(report)}\n`,
  );
  process.exitCode = report.ok ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  await main();
}
