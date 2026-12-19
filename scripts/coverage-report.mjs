#!/usr/bin/env node
/**
 * Quality dashboard: aggregate existing artifacts into one reproducible report.
 *
 * The dashboard performs no measurement of its own. Every number comes from
 * an artifact that another command produced:
 *
 * - coverage: the Node.js test-runner coverage of the CI coverage step, as
 *   lcov (`coverage/lcov.info`) or the Node text table
 *   (`coverage/coverage.txt`). `.github/workflows/ci.yml` emits both when the
 *   runner's Node.js has the `lcov` test reporter, and the text table always.
 * - evaluation: the registered `eval/baseline.json` or a fresh
 *   `node scripts/eval.mjs --json` report (recall@k and MRR).
 * - benchmark: the registered `benchmark/baseline.json` or a fresh
 *   `node scripts/benchmark.mjs --json-out <file>` report (p50/p95).
 * - errors by class: the frozen CLI and MCP contract error tables and the
 *   adapter error taxonomy. The CLI table is executed by
 *   `packages/cli/test/contract.test.mjs`, the MCP table by
 *   `packages/mcp/test/contract.test.mjs`, and the adapter inventory is
 *   compared with the package's exported `ADAPTER_ERROR_CODES` by
 *   `test/coverage-report.test.mjs`.
 *
 * A missing artifact is an error with its own exit code; the dashboard never
 * invents a zero. The output is deterministic for the same artifact bytes:
 * every list is sorted and no timestamp, host name or environment value is
 * recorded. An artifact path is printed only when it lives inside the
 * repository, relative to the root; an external path is never printed.
 *
 * Usage:
 *   node scripts/coverage-report.mjs [options]
 *
 *   --coverage <file>        coverage artifact (default coverage/lcov.info)
 *   --eval <file>            evaluation artifact (default eval/baseline.json)
 *   --benchmark <file>       benchmark artifact (default benchmark/baseline.json)
 *   --cli-errors <file>      CLI contract error table
 *                            (default packages/cli/contracts/v1/errors.json)
 *   --mcp-errors <file>      MCP contract error table
 *                            (default packages/mcp/contracts/v1/errors.json)
 *   --adapter-errors <file>  adapter error taxonomy
 *                            (default packages/adapters/contracts/v1/errors.json)
 *   --out <file>             write the Markdown report (default: stdout)
 *   --json-out <file>        write the JSON report
 *   --check                  regenerate and compare, never write; checks the
 *                            given --out/--json-out or, when neither is given,
 *                            both committed reports under docs/internal
 *   --root <dir>             repository root for relative paths and the
 *                            committed report (default: this script's repository)
 *   --help                   show this help
 *
 * Exit codes: 0 success or no drift; 1 drift in --check; 2 usage error;
 * 3 missing artifact or committed report; 4 malformed or unsupported artifact
 * (or an unsafe generated report).
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DASHBOARD_SCHEMA = "nuxt-skills-quality-dashboard";
export const SCHEMA_VERSION = 1;
export const COMMITTED_MARKDOWN = "docs/internal/evidence/ISS-M5-004/QUALITY-DASHBOARD.md";
export const COMMITTED_JSON = "docs/internal/evidence/ISS-M5-004/quality-dashboard.json";

export const EVAL_BASELINE_SCHEMA = "nuxt-skills-eval-baseline";
export const EVAL_REPORT_SCHEMA = "nuxt-skills-eval-report";
export const BENCHMARK_BASELINE_SCHEMA = "nuxt-skills-benchmark-baseline";
export const BENCHMARK_REPORT_SCHEMA = "nuxt-skills-benchmark";
export const ADAPTER_ERRORS_CONTRACT_VERSION = 1;

const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
const METRIC_KEYS = Object.freeze(["recallAt1", "recallAt3", "recallAt5", "recallAt10", "mrr"]);
const CLI_EXIT_CODES = Object.freeze([0, 1, 2, 3, 4, 5, 6]);
const SAFE_ID = /^[a-z0-9][a-z0-9-]*$/;
const SAFE_CODE = /^[A-Z][A-Z0-9_]*$/;
const SHA256 = /^[0-9a-f]{64}$/;
const INDEX_ID = /^sha256:[0-9a-f]{64}$/;

/** Stable error class for every rejection; `code` decides the exit code. */
export class DashboardError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "DashboardError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new DashboardError(code, message);
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function round(value, places) {
  const factor = 10 ** places;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function percent(covered, total) {
  if (total === 0) return null;
  return round((covered / total) * 100, 2);
}

function codeUnitCompare(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function sha256(buffer) {
  return "sha256:" + createHash("sha256").update(buffer).digest("hex");
}

/**
 * The artifact path as it may appear in a report: POSIX-relative to the root
 * when it lives inside it, and the opaque word `external` otherwise. An
 * absolute path outside the repository is never printed.
 */
export function displayPath(file, root = REPO_ROOT) {
  const relative = path.relative(root, file);
  if (relative !== "" && !relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative)) {
    return relative.split(path.sep).join("/");
  }
  return "external";
}

function readArtifact(role, file, root) {
  const absolute = path.resolve(root, file);
  if (!existsSync(absolute)) {
    fail("ARTIFACT_MISSING", role + ": artifact not found: " + displayPath(absolute, root));
  }
  const stat = statSync(absolute);
  if (!stat.isFile()) {
    fail("ARTIFACT_MALFORMED", role + ": artifact is not a regular file: " + displayPath(absolute, root));
  }
  if (stat.size > MAX_ARTIFACT_BYTES) {
    fail("ARTIFACT_MALFORMED", role + ": artifact is larger than " + MAX_ARTIFACT_BYTES + " bytes");
  }
  const bytes = readFileSync(absolute);
  if (bytes.includes(0)) {
    fail("ARTIFACT_MALFORMED", role + ": artifact contains a NUL byte and is not text");
  }
  return {
    role,
    path: displayPath(absolute, root),
    sha256: sha256(bytes),
    text: bytes.toString("utf8"),
  };
}

function parseJsonArtifact(artifact) {
  try {
    return JSON.parse(artifact.text);
  } catch (error) {
    fail("ARTIFACT_MALFORMED", artifact.role + ": invalid JSON: " + error.message);
  }
}

/* ------------------------------------------------------------------ */
/* Coverage                                                            */
/* ------------------------------------------------------------------ */

function hasControlCharacter(value) {
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function coveragePath(value) {
  if (typeof value !== "string" || value === "" || value.length > 1024) {
    fail("ARTIFACT_MALFORMED", "coverage: a file path must be a non-empty string of at most 1024 characters");
  }
  if (value.includes("\\") || value.startsWith("/") || /^[A-Za-z]:/.test(value)) {
    fail("ARTIFACT_MALFORMED", "coverage: file paths must be POSIX-relative, got " + JSON.stringify(value));
  }
  if (hasControlCharacter(value)) {
    fail("ARTIFACT_MALFORMED", "coverage: file paths must not contain control characters");
  }
  const segments = value.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    fail("ARTIFACT_MALFORMED", "coverage: file paths must be normalized relative paths, got " + JSON.stringify(value));
  }
  return value;
}

function coverageMetric(covered, total) {
  return { covered, total, percent: percent(covered, total) };
}

function percentMetric(value) {
  return { covered: null, total: null, percent: value };
}

function parseCount(value, label) {
  if (!/^\d+$/.test(value)) fail("ARTIFACT_MALFORMED", "coverage: " + label + " must be a non-negative integer, got " + JSON.stringify(value));
  return Number(value);
}

/**
 * Parse lcov records; every present summary field must match the details.
 * A path may appear in more than one record when several test processes cover
 * it (the full suite does this for `eslint.config.js`); the records are merged
 * by summing hits, so a line or branch covered by any process is covered and
 * nothing is counted twice.
 */
export function parseCoverageLcov(text) {
  const records = new Map();
  let current = null;
  const finish = () => {
    const lines = [...current.lines.values()];
    const branches = current.branches;
    const functions = current.functions;
    const lineHit = lines.filter((count) => count > 0).length;
    const branchHit = branches.filter((entry) => entry.taken > 0).length;
    const functionHit = functions.filter((entry) => entry.hits > 0).length;
    const expected = {
      LH: lineHit,
      LF: lines.length,
      BRH: branchHit,
      BRF: branches.length,
      FNH: functionHit,
      FNF: functions.length,
    };
    for (const [field, value] of Object.entries(current.summary)) {
      if (field in expected && expected[field] !== value) {
        fail(
          "ARTIFACT_MALFORMED",
          "coverage: " + current.path + " declares " + field + "=" + value + " but its details give " + expected[field],
        );
      }
    }
    let merged = records.get(current.path);
    if (merged === undefined) {
      merged = { lines: new Map(), branches: new Map(), functions: new Map() };
      records.set(current.path, merged);
    }
    for (const [number, hits] of current.lines) merged.lines.set(number, (merged.lines.get(number) ?? 0) + hits);
    for (const branch of current.branches) merged.branches.set(branch.key, (merged.branches.get(branch.key) ?? 0) + branch.taken);
    // V8 reuses a name for distinct functions (class-field initializers), so the
    // occurrence index identifies a function; across processes the same index
    // is the same function and its hits add up.
    const occurrences = new Map();
    for (const entry of functions) {
      const index = occurrences.get(entry.name) ?? 0;
      occurrences.set(entry.name, index + 1);
      let list = merged.functions.get(entry.name);
      if (list === undefined) {
        list = [];
        merged.functions.set(entry.name, list);
      }
      list[index] = (list[index] ?? 0) + entry.hits;
    }
    current = null;
  };
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "") continue;
    if (line.startsWith("SF:")) {
      if (current !== null) fail("ARTIFACT_MALFORMED", "coverage: lcov record without end_of_record");
      current = { path: coveragePath(line.slice(3)), lines: new Map(), branches: [], functions: [], summary: {} };
      continue;
    }
    if (line === "end_of_record") {
      if (current === null) fail("ARTIFACT_MALFORMED", "coverage: end_of_record without SF");
      finish();
      continue;
    }
    if (current === null) {
      if (/^(TN|VER):/.test(line)) continue;
      fail("ARTIFACT_MALFORMED", "coverage: unexpected lcov line before SF: " + JSON.stringify(line.slice(0, 80)));
    }
    if (line.startsWith("DA:")) {
      const [lineNumber, count] = line.slice(3).split(",");
      const number = parseCount(lineNumber ?? "", "DA line number");
      const hits = parseCount(count ?? "", "DA execution count");
      if (current.lines.has(number)) fail("ARTIFACT_MALFORMED", "coverage: duplicate DA for " + current.path + ":" + number);
      current.lines.set(number, hits);
    } else if (line.startsWith("BRDA:")) {
      const parts = line.slice(5).split(",");
      if (parts.length < 4) fail("ARTIFACT_MALFORMED", "coverage: BRDA needs line, block, branch and taken");
      const number = parseCount(parts[0] ?? "", "BRDA line number");
      const taken = parts[3] === "-" ? 0 : parseCount(parts[3] ?? "", "BRDA taken");
      const key = parts.slice(0, 3).join(",");
      if (current.branches.some((entry) => entry.key === key)) {
        fail("ARTIFACT_MALFORMED", "coverage: duplicate BRDA for " + current.path + ":" + key);
      }
      current.branches.push({ key, line: number, taken });
    } else if (line.startsWith("FNDA:")) {
      const comma = line.indexOf(",");
      if (comma === -1) fail("ARTIFACT_MALFORMED", "coverage: FNDA needs a count and a name");
      const hits = parseCount(line.slice(5, comma), "FNDA count");
      const name = line.slice(comma + 1);
      if (name === "") fail("ARTIFACT_MALFORMED", "coverage: FNDA needs a function name");
      current.functions.push({ name, hits });
    } else {
      const summary = /^(LH|LF|BRH|BRF|FNH|FNF):(\d+)$/.exec(line);
      if (summary) current.summary[summary[1]] = Number(summary[2]);
      else if (!/^(FN|BRF|BRH|FNF|FNH):/.test(line)) {
        fail("ARTIFACT_MALFORMED", "coverage: unsupported lcov line " + JSON.stringify(line.slice(0, 80)));
      }
    }
  }
  if (current !== null) fail("ARTIFACT_MALFORMED", "coverage: lcov ends without end_of_record");
  if (records.size === 0) fail("ARTIFACT_MALFORMED", "coverage: lcov has no records");
  const sorted = [...records.entries()]
    .map(([file, merged]) => {
      const lineHit = [...merged.lines.values()].filter((count) => count > 0).length;
      const branchHit = [...merged.branches.values()].filter((count) => count > 0).length;
      return {
        path: file,
        lines: coverageMetric(lineHit, merged.lines.size),
        branches: coverageMetric(branchHit, merged.branches.size),
        functions: coverageMetric(
        sum([...merged.functions.values()], (list) => list.filter((count) => count > 0).length),
        sum([...merged.functions.values()], (list) => list.length),
      ),
      };
    })
    .sort((left, right) => codeUnitCompare(left.path, right.path));
  const totals = {
    lines: coverageMetric(sum(sorted, (entry) => entry.lines.covered), sum(sorted, (entry) => entry.lines.total)),
    branches: coverageMetric(sum(sorted, (entry) => entry.branches.covered), sum(sorted, (entry) => entry.branches.total)),
    functions: coverageMetric(sum(sorted, (entry) => entry.functions.covered), sum(sorted, (entry) => entry.functions.total)),
  };
  return { format: "lcov", totals, files: sorted };
}

function sum(entries, select) {
  return entries.reduce((total, entry) => total + select(entry), 0);
}

/**
 * Parse the Node.js test-runner coverage table. Directory rows carry the
 * nesting and leaf rows carry percentages, so a full path is rebuilt from the
 * indentation stack; the `all files` row is the only source of totals because
 * the table has no absolute counts.
 */
export function parseCoverageText(text) {
  const rows = [];
  let summary = null;
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine;
    const prefix = /^[\u2139#]\s?/.exec(line);
    if (prefix) line = line.slice(prefix[0].length);
    if (!line.includes("|")) continue;
    const cells = line.split("|");
    if (cells.length < 5) continue;
    const rawName = cells[0] ?? "";
    const label = rawName.trim();
    if (label === "" || /^-+$/.test(label.replace(/\s/g, "")) || label === "file") continue;
    const values = cells.slice(1, 4).map((cell) => cell.trim());
    const numbers = values.map((value) => (/^\d+(?:\.\d+)?$/.test(value) ? Number(value) : null));
    if (label === "all files") {
      summary = { lines: numbers[0], branches: numbers[1], functions: numbers[2] };
      continue;
    }
    const indent = rawName.length - rawName.trimStart().length;
    rows.push({ indent, label, lines: numbers[0], branches: numbers[1], functions: numbers[2] });
  }
  if (summary === null || summary.lines === null) {
    fail("ARTIFACT_MALFORMED", "coverage: the text table has no 'all files' summary");
  }
  const stack = [];
  const files = [];
  for (const row of rows) {
    if (row.lines === null && row.branches === null && row.functions === null) {
      stack[row.indent] = row.label;
      stack.length = row.indent + 1;
      continue;
    }
    const segments = [...stack.slice(0, row.indent), row.label];
    files.push({
      path: coveragePath(segments.join("/")),
      lines: percentMetric(row.lines),
      branches: percentMetric(row.branches),
      functions: percentMetric(row.functions),
    });
  }
  if (files.length === 0) fail("ARTIFACT_MALFORMED", "coverage: the text table has no file rows");
  files.sort((left, right) => codeUnitCompare(left.path, right.path));
  return {
    format: "node-text",
    totals: {
      lines: percentMetric(summary.lines),
      branches: percentMetric(summary.branches),
      functions: percentMetric(summary.functions),
    },
    files,
  };
}

/** Detect the coverage format by content and parse it. */
export function parseCoverage(text) {
  if (/^SF:/m.test(text) || /\nend_of_record\s*$/m.test(text)) return parseCoverageLcov(text);
  if (/start of coverage report/.test(text) || /\|\s*line %\s*\|/.test(text)) return parseCoverageText(text);
  fail("ARTIFACT_MALFORMED", "coverage: unsupported format; expected lcov or the Node.js coverage text table");
}

/* ------------------------------------------------------------------ */
/* Evaluation                                                          */
/* ------------------------------------------------------------------ */

function metricValue(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    fail("ARTIFACT_MALFORMED", "eval: " + label + " must be a number between 0 and 1");
  }
  return value;
}

/** Accept the registered baseline or a `--json` harness report. */
export function parseEval(value) {
  if (!isPlainObject(value)) fail("ARTIFACT_MALFORMED", "eval: the artifact must be a JSON object");
  const baseline = value.schema === EVAL_BASELINE_SCHEMA;
  if (!baseline && value.schema !== EVAL_REPORT_SCHEMA) {
    fail("ARTIFACT_MALFORMED", "eval: schema must be " + EVAL_BASELINE_SCHEMA + " or " + EVAL_REPORT_SCHEMA);
  }
  if (!isPlainObject(value.metrics)) fail("ARTIFACT_MALFORMED", "eval: metrics is required");
  const metrics = {};
  for (const key of METRIC_KEYS) metrics[key] = metricValue(value.metrics[key], "metrics." + key);
  const set = baseline ? value.querySet : value.set;
  if (!isPlainObject(set)) fail("ARTIFACT_MALFORMED", "eval: " + (baseline ? "querySet" : "set") + " is required");
  if (typeof set.id !== "string" || !SAFE_ID.test(set.id)) fail("ARTIFACT_MALFORMED", "eval: set id is invalid");
  if (typeof set.sha256 !== "string" || !SHA256.test(set.sha256)) fail("ARTIFACT_MALFORMED", "eval: set sha256 is invalid");
  if (!Number.isInteger(set.queryCount) || set.queryCount < 0) fail("ARTIFACT_MALFORMED", "eval: set queryCount is invalid");
  const positiveQueries = Number.isInteger(set.positiveQueries) ? set.positiveQueries : null;
  const negativeQueries = Number.isInteger(set.negativeQueries) ? set.negativeQueries : null;
  for (const [label, count] of [["positiveQueries", positiveQueries], ["negativeQueries", negativeQueries]]) {
    if (count !== null && (count < 0 || count > set.queryCount)) {
      fail("ARTIFACT_MALFORMED", "eval: set " + label + " must be between 0 and queryCount");
    }
  }
  if (!isPlainObject(value.corpus)) fail("ARTIFACT_MALFORMED", "eval: corpus is required");
  const { documents, chunks, indexId } = value.corpus;
  if (!Number.isInteger(documents) || documents < 0) fail("ARTIFACT_MALFORMED", "eval: corpus.documents is invalid");
  if (!Number.isInteger(chunks) || chunks < 0) fail("ARTIFACT_MALFORMED", "eval: corpus.chunks is invalid");
  if (typeof indexId !== "string" || !INDEX_ID.test(indexId)) fail("ARTIFACT_MALFORMED", "eval: corpus.indexId is invalid");
  if (typeof value.rankingVersion !== "string" || !SAFE_ID.test(value.rankingVersion)) {
    fail("ARTIFACT_MALFORMED", "eval: rankingVersion is invalid");
  }
  return {
    artifact: baseline ? "baseline" : "run",
    rankingVersion: value.rankingVersion,
    set: { id: set.id, sha256: set.sha256, queryCount: set.queryCount, positiveQueries, negativeQueries },
    corpus: { documents, chunks, indexId },
    metrics,
  };
}

/* ------------------------------------------------------------------ */
/* Benchmark                                                           */
/* ------------------------------------------------------------------ */

function msValue(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    fail("ARTIFACT_MALFORMED", "benchmark: " + label + " must be a positive finite number");
  }
  return value;
}

/** Accept the registered baseline or a `--json-out` run report. */
export function parseBenchmark(value) {
  if (!isPlainObject(value)) fail("ARTIFACT_MALFORMED", "benchmark: the artifact must be a JSON object");
  const baseline = value.schema === BENCHMARK_BASELINE_SCHEMA;
  if (!baseline && value.schema !== BENCHMARK_REPORT_SCHEMA) {
    fail("ARTIFACT_MALFORMED", "benchmark: schema must be " + BENCHMARK_BASELINE_SCHEMA + " or " + BENCHMARK_REPORT_SCHEMA);
  }
  if (!isPlainObject(value.benchmarks) || Object.keys(value.benchmarks).length === 0) {
    fail("ARTIFACT_MALFORMED", "benchmark: benchmarks must be a non-empty object");
  }
  const rows = [];
  for (const [id, entry] of Object.entries(value.benchmarks)) {
    if (!SAFE_ID.test(id)) fail("ARTIFACT_MALFORMED", "benchmark: invalid benchmark id " + JSON.stringify(id));
    if (!isPlainObject(entry)) fail("ARTIFACT_MALFORMED", "benchmark: benchmarks." + id + " must be an object");
    const p50Ms = msValue(entry.p50Ms, "benchmarks." + id + ".p50Ms");
    const p95Ms = msValue(entry.p95Ms, "benchmarks." + id + ".p95Ms");
    if (p95Ms < p50Ms) fail("ARTIFACT_MALFORMED", "benchmark: benchmarks." + id + ".p95Ms must be >= p50Ms");
    const p99Ms = entry.p99Ms === undefined ? null : msValue(entry.p99Ms, "benchmarks." + id + ".p99Ms");
    if (p99Ms !== null && p99Ms < p95Ms) fail("ARTIFACT_MALFORMED", "benchmark: benchmarks." + id + ".p99Ms must be >= p95Ms");
    rows.push({ id, p50Ms, p95Ms, p99Ms });
  }
  rows.sort((left, right) => codeUnitCompare(left.id, right.id));
  let provisional = null;
  let valid = null;
  if (baseline) {
    if (typeof value.provisional !== "boolean") fail("ARTIFACT_MALFORMED", "benchmark: provisional must be a boolean");
    provisional = value.provisional;
  } else if (isPlainObject(value.validity) && typeof value.validity.valid === "boolean") {
    valid = value.validity.valid;
  }
  return { artifact: baseline ? "baseline" : "run", provisional, valid, benchmarks: rows };
}

/* ------------------------------------------------------------------ */
/* Errors by class                                                     */
/* ------------------------------------------------------------------ */

function errorCode(value, label) {
  if (typeof value !== "string" || !SAFE_CODE.test(value)) {
    fail("ARTIFACT_MALFORMED", label + ": error codes must match " + SAFE_CODE);
  }
  return value;
}

/** Aggregate the frozen CLI contract error table by exit class. */
export function parseCliErrors(value) {
  if (!isPlainObject(value)) fail("ARTIFACT_MALFORMED", "cli-errors: the artifact must be a JSON object");
  if (!Array.isArray(value.global)) fail("ARTIFACT_MALFORMED", "cli-errors: global must be an array");
  if (!isPlainObject(value.commands)) fail("ARTIFACT_MALFORMED", "cli-errors: commands must be an object");
  const classes = new Map();
  const add = (entry, section) => {
    if (!isPlainObject(entry)) fail("ARTIFACT_MALFORMED", "cli-errors: every entry must be an object");
    if (!CLI_EXIT_CODES.includes(entry.exit)) fail("ARTIFACT_MALFORMED", "cli-errors: invalid exit code in " + section);
    const code = entry.code !== undefined ? errorCode(entry.code, "cli-errors") : errorCode(entry.problemId, "cli-errors");
    const key = "exit:" + entry.exit;
    if (!classes.has(key)) classes.set(key, { class: key, exit: entry.exit, cases: 0, codes: new Set() });
    const bucket = classes.get(key);
    bucket.cases += 1;
    bucket.codes.add(code);
  };
  for (const entry of value.global) add(entry, "global");
  for (const [section, entries] of Object.entries(value.commands)) {
    if (!SAFE_ID.test(section)) fail("ARTIFACT_MALFORMED", "cli-errors: invalid command section " + JSON.stringify(section));
    if (!Array.isArray(entries)) fail("ARTIFACT_MALFORMED", "cli-errors: commands." + section + " must be an array");
    for (const entry of entries) add(entry, section);
  }
  const unreachable = [];
  if (value.unreachable !== undefined) {
    if (!isPlainObject(value.unreachable)) fail("ARTIFACT_MALFORMED", "cli-errors: unreachable must be an object");
    for (const [key, reason] of Object.entries(value.unreachable)) {
      const match = /^([a-z][a-z0-9-]*):([0-6])$/.exec(key);
      if (!match) fail("ARTIFACT_MALFORMED", "cli-errors: invalid unreachable key " + JSON.stringify(key));
      if (typeof reason !== "string" || reason.trim() === "") {
        fail("ARTIFACT_MALFORMED", "cli-errors: unreachable." + key + " needs a reason");
      }
      unreachable.push({ section: match[1], exit: Number(match[2]) });
    }
    unreachable.sort((left, right) => left.exit - right.exit || codeUnitCompare(left.section, right.section));
  }
  const sorted = [...classes.values()]
    .sort((left, right) => left.exit - right.exit)
    .map((bucket) => ({ class: bucket.class, cases: bucket.cases, codes: [...bucket.codes].sort(codeUnitCompare) }));
  return { artifact: "contract-table", classes: sorted, unreachable };
}

/** Aggregate the frozen MCP contract error table by JSON-RPC or tool class. */
export function parseMcpErrors(value) {
  if (!isPlainObject(value)) fail("ARTIFACT_MALFORMED", "mcp-errors: the artifact must be a JSON object");
  if (!Array.isArray(value.cases) || value.cases.length === 0) {
    fail("ARTIFACT_MALFORMED", "mcp-errors: cases must be a non-empty array");
  }
  const ids = new Set();
  const classes = new Map();
  for (const entry of value.cases) {
    if (!isPlainObject(entry)) fail("ARTIFACT_MALFORMED", "mcp-errors: every case must be an object");
    if (typeof entry.id !== "string" || !SAFE_ID.test(entry.id)) fail("ARTIFACT_MALFORMED", "mcp-errors: invalid case id");
    if (ids.has(entry.id)) fail("ARTIFACT_MALFORMED", "mcp-errors: duplicate case id " + entry.id);
    ids.add(entry.id);
    let key;
    if (entry.kind === "rpc-error") {
      if (!Number.isInteger(entry.code)) fail("ARTIFACT_MALFORMED", "mcp-errors: rpc-error " + entry.id + " needs an integer code");
      key = "rpc:" + entry.code;
    } else if (entry.kind === "tool-error") {
      if (entry.code !== undefined && entry.code !== null) {
        fail("ARTIFACT_MALFORMED", "mcp-errors: tool-error " + entry.id + " must not carry a JSON-RPC code");
      }
      if (entry.dataCode === undefined || entry.dataCode === null) {
        fail("ARTIFACT_MALFORMED", "mcp-errors: tool-error " + entry.id + " needs a dataCode");
      }
      key = "tool:" + errorCode(entry.dataCode, "mcp-errors");
    } else {
      fail("ARTIFACT_MALFORMED", "mcp-errors: case " + entry.id + " has an unknown kind");
    }
    if (!classes.has(key)) classes.set(key, { class: key, cases: 0, codes: new Set() });
    const bucket = classes.get(key);
    bucket.cases += 1;
    if (typeof entry.dataCode === "string") bucket.codes.add(entry.dataCode);
  }
  const ordered = [...classes.values()].sort((left, right) => {
    const [leftKind, leftValue] = left.class.split(":");
    const [rightKind, rightValue] = right.class.split(":");
    if (leftKind !== rightKind) return codeUnitCompare(leftKind, rightKind);
    const leftNumber = Number(leftValue);
    const rightNumber = Number(rightValue);
    if (Number.isFinite(leftNumber) && Number.isFinite(rightNumber)) return leftNumber - rightNumber;
    return codeUnitCompare(leftValue, rightValue);
  });
  return {
    artifact: "contract-table",
    classes: ordered.map((bucket) => ({ class: bucket.class, cases: bucket.cases, codes: [...bucket.codes].sort(codeUnitCompare) })),
  };
}

/** Validate the adapter error taxonomy; each code is one documented class. */
export function parseAdapterErrors(value) {
  if (!isPlainObject(value)) fail("ARTIFACT_MALFORMED", "adapter-errors: the artifact must be a JSON object");
  if (value.contractVersion !== ADAPTER_ERRORS_CONTRACT_VERSION) {
    fail("ARTIFACT_MALFORMED", "adapter-errors: contractVersion must be " + ADAPTER_ERRORS_CONTRACT_VERSION);
  }
  if (!isPlainObject(value.classes)) {
    fail("ARTIFACT_MALFORMED", "adapter-errors: classes must document every class family");
  }
  if (!Array.isArray(value.codes) || value.codes.length === 0) {
    fail("ARTIFACT_MALFORMED", "adapter-errors: codes must be a non-empty array");
  }
  const seen = new Set();
  const classes = [];
  for (const entry of value.codes) {
    if (!isPlainObject(entry)) fail("ARTIFACT_MALFORMED", "adapter-errors: every code entry must be an object");
    if (typeof entry.code !== "string" || !/^ADAPTER_[A-Z0-9_]+$/.test(entry.code)) {
      fail("ARTIFACT_MALFORMED", "adapter-errors: invalid code " + JSON.stringify(entry.code));
    }
    if (seen.has(entry.code)) fail("ARTIFACT_MALFORMED", "adapter-errors: duplicate code " + entry.code);
    seen.add(entry.code);
    if (typeof entry.class !== "string" || !SAFE_ID.test(entry.class)) {
      fail("ARTIFACT_MALFORMED", "adapter-errors: " + entry.code + " needs a class matching " + SAFE_ID);
    }
    if (!Object.hasOwn(value.classes, entry.class)) {
      fail("ARTIFACT_MALFORMED", "adapter-errors: " + entry.code + " declares an undocumented class " + entry.class);
    }
    let bucket = classes.find((candidate) => candidate.class === entry.class);
    if (bucket === undefined) {
      bucket = { class: entry.class, cases: 0, codes: [] };
      classes.push(bucket);
    }
    bucket.cases += 1;
    bucket.codes.push(entry.code);
  }
  classes.sort((left, right) => codeUnitCompare(left.class, right.class));
  for (const bucket of classes) bucket.codes.sort(codeUnitCompare);
  return { artifact: "taxonomy", classes };
}

/* ------------------------------------------------------------------ */
/* Dashboard and rendering                                             */
/* ------------------------------------------------------------------ */

/**
 * Build the normalized dashboard from already-read artifacts. Pure: the same
 * inputs always produce the same object, with every list sorted.
 */
export function buildDashboard(artifacts) {
  const coverage = parseCoverage(artifacts.coverage.text);
  const evaluation = parseEval(parseJsonArtifact(artifacts.eval));
  const benchmark = parseBenchmark(parseJsonArtifact(artifacts.benchmark));
  const cli = parseCliErrors(parseJsonArtifact(artifacts.cliErrors));
  const mcp = parseMcpErrors(parseJsonArtifact(artifacts.mcpErrors));
  const adapters = parseAdapterErrors(parseJsonArtifact(artifacts.adapterErrors));
  const entry = (artifact, format) => ({ format, sha256: artifact.sha256, path: artifact.path });
  return {
    schema: DASHBOARD_SCHEMA,
    schemaVersion: SCHEMA_VERSION,
    generatedBy: "scripts/coverage-report.mjs",
    artifacts: {
      coverage: entry(artifacts.coverage, coverage.format),
      eval: entry(artifacts.eval, evaluation.artifact),
      benchmark: entry(artifacts.benchmark, benchmark.artifact),
      cliErrors: entry(artifacts.cliErrors, cli.artifact),
      mcpErrors: entry(artifacts.mcpErrors, mcp.artifact),
      adapterErrors: entry(artifacts.adapterErrors, adapters.artifact),
    },
    coverage,
    eval: evaluation,
    benchmark,
    errors: { cli, mcp, adapters },
  };
}

function formatPercent(value) {
  return value === null || value === undefined ? "-" : value.toFixed(2);
}

function formatMetric(metric) {
  return [
    metric.covered === null ? "-" : String(metric.covered),
    metric.total === null ? "-" : String(metric.total),
    formatPercent(metric.percent),
  ];
}

function formatMs(value) {
  return value === null || value === undefined ? "-" : value.toFixed(3);
}

function formatCodes(codes) {
  return codes.length === 0 ? "-" : codes.join(", ");
}

/** A dynamic value as a Markdown table cell: no control characters, escaped pipes. */
function cell(value) {
  return String(value).replace(/\p{Cc}/gu, " ").split("|").join("\\|");
}

/** Render the human report. Pure and deterministic for one dashboard. */
export function renderMarkdown(dashboard) {
  const lines = [];
  lines.push("# Quality dashboard", "");
  lines.push("Derived artifact: every value below comes from the artifacts listed in this report.", "Regenerate with \u0060node scripts/coverage-report.mjs\u0060 and verify the committed copy with", "\u0060--check\u0060. No timestamp, host name or environment value is recorded.", "");
  lines.push("## Artifacts", "");
  lines.push("| Role | Format | SHA-256 | Path |", "| --- | --- | --- | --- |");
  const roleLabels = {
    coverage: "Coverage",
    eval: "Evaluation",
    benchmark: "Benchmark",
    cliErrors: "CLI errors",
    mcpErrors: "MCP errors",
    adapterErrors: "Adapter errors",
  };
  for (const [role, artifact] of Object.entries(dashboard.artifacts)) {
    lines.push("| " + roleLabels[role] + " | " + artifact.format + " | \u0060" + artifact.sha256 + "\u0060 | " + cell(artifact.path) + " |");
  }
  lines.push("", "## Coverage", "");
  lines.push("| Metric | Covered | Total | Percent |", "| --- | ---: | ---: | ---: |");
  for (const [label, metric] of [["Lines", dashboard.coverage.totals.lines], ["Branches", dashboard.coverage.totals.branches], ["Functions", dashboard.coverage.totals.functions]]) {
    const [covered, total, value] = formatMetric(metric);
    lines.push("| " + label + " | " + covered + " | " + total + " | " + value + " |");
  }
  lines.push("", "| File | Line % | Branch % | Function % |", "| --- | ---: | ---: | ---: |");
  for (const file of dashboard.coverage.files) {
    lines.push("| " + cell(file.path) + " | " + formatPercent(file.lines.percent) + " | " + formatPercent(file.branches.percent) + " | " + formatPercent(file.functions.percent) + " |");
  }
  const evaluation = dashboard.eval;
  lines.push("", "## Retrieval evaluation", "");
  lines.push(
    "Artifact: " + evaluation.artifact + " · ranking \u0060" + evaluation.rankingVersion + "\u0060 · set \u0060" + evaluation.set.id +
    "\u0060 (" + evaluation.set.queryCount + " queries, sha256 \u0060" + evaluation.set.sha256 + "\u0060) · corpus " +
    evaluation.corpus.documents + " documents / " + evaluation.corpus.chunks + " chunks (\u0060" + evaluation.corpus.indexId + "\u0060)",
  );
  lines.push("", "| Metric | Value |", "| --- | ---: |");
  for (const key of METRIC_KEYS) lines.push("| " + key + " | " + evaluation.metrics[key].toFixed(6) + " |");
  if (evaluation.set.positiveQueries !== null) {
    lines.push("", "Scored queries: " + evaluation.set.positiveQueries + " · expected-empty: " + evaluation.set.negativeQueries + ".");
  }
  lines.push("", "## Benchmark (p50/p95)", "");
  lines.push(
    "Artifact: " + dashboard.benchmark.artifact +
    (dashboard.benchmark.provisional === null ? "" : " · provisional: " + dashboard.benchmark.provisional) +
    (dashboard.benchmark.valid === null ? "" : " · valid: " + dashboard.benchmark.valid),
  );
  lines.push("", "| Benchmark | p50 (ms) | p95 (ms) | p99 (ms) |", "| --- | ---: | ---: | ---: |");
  for (const row of dashboard.benchmark.benchmarks) {
    lines.push("| " + row.id + " | " + formatMs(row.p50Ms) + " | " + formatMs(row.p95Ms) + " | " + formatMs(row.p99Ms) + " |");
  }
  lines.push("", "## Errors by class", "");
  lines.push("| System | Class | Cases | Codes |", "| --- | --- | ---: | --- |");
  for (const system of ["cli", "mcp", "adapters"]) {
    for (const bucket of dashboard.errors[system].classes) {
      lines.push("| " + system + " | " + bucket.class + " | " + bucket.cases + " | " + formatCodes(bucket.codes) + " |");
    }
  }
  lines.push("", "| System | Classes | Cases |", "| --- | ---: | ---: |");
  for (const system of ["cli", "mcp", "adapters"]) {
    const buckets = dashboard.errors[system].classes;
    lines.push("| " + system + " | " + buckets.length + " | " + buckets.reduce((total, bucket) => total + bucket.cases, 0) + " |");
  }
  if (dashboard.errors.cli.unreachable.length > 0) {
    const byExit = new Map();
    for (const entry of dashboard.errors.cli.unreachable) byExit.set(entry.exit, (byExit.get(entry.exit) ?? 0) + 1);
    lines.push("", "Documented as unreachable (not executed) by the CLI contract:", "");
    lines.push("| Exit | Class entries |", "| ---: | ---: |");
    for (const exit of [...byExit.keys()].sort((left, right) => left - right)) {
      lines.push("| " + exit + " | " + byExit.get(exit) + " |");
    }
  }
  lines.push("");
  return lines.join("\n");
}

/** Render the machine report: canonical fixed key order, two-space indent. */
export function renderJson(dashboard) {
  return JSON.stringify(dashboard, null, 2) + "\n";
}

/* ------------------------------------------------------------------ */
/* Output safety                                                       */
/* ------------------------------------------------------------------ */

const SECRET_PATTERNS = [
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/, "GitHub token"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/, "GitHub fine-grained token"],
  [/\bAKIA[0-9A-Z]{16}\b/, "AWS access key"],
  [/\bASIA[0-9A-Z]{16}\b/, "AWS temporary access key"],
  [/-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/, "private key"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/, "Slack token"],
  [/\bnpm_[A-Za-z0-9]{36}\b/, "npm token"],
  [/\bglpat-[A-Za-z0-9_-]{20,}\b/, "GitLab token"],
  [/\bsk_live_[A-Za-z0-9]{20,}\b/, "Stripe live secret key"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, "Google API key"],
];

/** Describe the first secret or private path in `text`, or null. */
export function findUnsafeReportContent(text) {
  for (const [pattern, description] of SECRET_PATTERNS) {
    if (pattern.test(text)) return "possible " + description;
  }
  if (/(?:^|[\s`"'(])(?:\/(?:home|Users|root|tmp|private|var)\/|[A-Za-z]:[\\/]|~[\\/])/m.test(text)) {
    return "an absolute or private path";
  }
  const home = homedir();
  if (home !== "" && text.includes(home)) return "the current home directory";
  return null;
}

function assertSafeReport(text) {
  const unsafe = findUnsafeReportContent(text);
  if (unsafe !== null) fail("REPORT_UNSAFE", "the generated report would contain " + unsafe + "; refusing to write it");
}

/* ------------------------------------------------------------------ */
/* Command line                                                        */
/* ------------------------------------------------------------------ */

const HELP = `Usage: node scripts/coverage-report.mjs [options]

  --coverage <file>        coverage artifact (default coverage/lcov.info)
  --eval <file>            evaluation artifact (default eval/baseline.json)
  --benchmark <file>       benchmark artifact (default benchmark/baseline.json)
  --cli-errors <file>      CLI contract error table
                           (default packages/cli/contracts/v1/errors.json)
  --mcp-errors <file>      MCP contract error table
                           (default packages/mcp/contracts/v1/errors.json)
  --adapter-errors <file>  adapter error taxonomy
                           (default packages/adapters/contracts/v1/errors.json)
  --out <file>             write the Markdown report (default: stdout)
  --json-out <file>        write the JSON report
  --check                  regenerate and compare, never write
  --root <dir>             repository root for relative paths
  -h, --help               show this help

Exit codes: 0 success or no drift; 1 drift in --check; 2 usage error;
3 missing artifact or committed report; 4 malformed or unsupported artifact.`;

const ARTIFACT_FLAGS = Object.freeze({
  "--coverage": "coverage",
  "--eval": "eval",
  "--benchmark": "benchmark",
  "--cli-errors": "cliErrors",
  "--mcp-errors": "mcpErrors",
  "--adapter-errors": "adapterErrors",
  "--out": "out",
  "--json-out": "jsonOut",
  "--root": "root",
});

/** Parse argv into dashboard options; every unknown shape is a usage error. */
export function parseArguments(argv) {
  const options = {
    coverage: "coverage/lcov.info",
    eval: "eval/baseline.json",
    benchmark: "benchmark/baseline.json",
    cliErrors: "packages/cli/contracts/v1/errors.json",
    mcpErrors: "packages/mcp/contracts/v1/errors.json",
    adapterErrors: "packages/adapters/contracts/v1/errors.json",
    out: null,
    jsonOut: null,
    root: null,
    check: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--check") {
      options.check = true;
    } else if (argument === "--help" || argument === "-h") {
      options.help = true;
    } else {
      const equals = argument.indexOf("=");
      const flag = equals === -1 ? argument : argument.slice(0, equals);
      const key = ARTIFACT_FLAGS[flag];
      if (key === undefined) fail("USAGE", "unknown argument " + JSON.stringify(argument));
      let value;
      if (equals !== -1) value = argument.slice(equals + 1);
      else {
        value = argv[index + 1];
        if (value === undefined) fail("USAGE", flag + " needs a value");
        index += 1;
      }
      if (value === "") fail("USAGE", flag + " needs a non-empty value");
      options[key] = value;
    }
  }
  return options;
}

function writeFile(file, text) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text, "utf8");
}

function firstDifference(expected, actual) {
  if (expected === actual) return null;
  const expectedLines = expected.split("\n");
  const actualLines = actual.split("\n");
  const length = Math.max(expectedLines.length, actualLines.length);
  for (let index = 0; index < length; index += 1) {
    if (expectedLines[index] !== actualLines[index]) {
      const cut = (value) => (value === undefined ? "<missing line>" : value.length > 160 ? value.slice(0, 160) + "…" : value);
      return { line: index + 1, expected: cut(expectedLines[index]), actual: cut(actualLines[index]) };
    }
  }
  return { line: length, expected: "<same>", actual: "<same>" };
}

function checkOne(label, expectedPath, generated, log, error) {
  if (!existsSync(expectedPath)) {
    fail("ARTIFACT_MISSING", "committed report not found: " + label);
  }
  const expected = readFileSync(expectedPath, "utf8");
  const difference = firstDifference(expected, generated);
  if (difference === null) {
    log("check: " + label + " is up to date");
    return false;
  }
  error("check: DRIFT in " + label + " at line " + difference.line);
  error("  committed: " + difference.expected);
  error("  generated: " + difference.actual);
  return true;
}

/** Run the dashboard; returns its exit code. Throws `DashboardError` on failure. */
export function main(argv = process.argv.slice(2), { log = console.log, error = console.error } = {}) {
  const options = parseArguments(argv);
  if (options.help) {
    log(HELP);
    return 0;
  }
  const root = path.resolve(options.root ?? REPO_ROOT);
  const artifacts = {
    coverage: readArtifact("coverage", options.coverage, root),
    eval: readArtifact("eval", options.eval, root),
    benchmark: readArtifact("benchmark", options.benchmark, root),
    cliErrors: readArtifact("cli-errors", options.cliErrors, root),
    mcpErrors: readArtifact("mcp-errors", options.mcpErrors, root),
    adapterErrors: readArtifact("adapter-errors", options.adapterErrors, root),
  };
  const dashboard = buildDashboard(artifacts);
  const markdown = renderMarkdown(dashboard);
  const json = renderJson(dashboard);
  assertSafeReport(markdown);
  assertSafeReport(json);
  if (options.check) {
    const targets = [];
    const checkMarkdown = options.out !== null || options.jsonOut === null;
    const checkJson = options.jsonOut !== null || options.out === null;
    if (checkMarkdown) {
      const file = path.resolve(root, options.out ?? COMMITTED_MARKDOWN);
      targets.push({ label: displayPath(file, root), file, text: markdown });
    }
    if (checkJson) {
      const file = path.resolve(root, options.jsonOut ?? COMMITTED_JSON);
      targets.push({ label: displayPath(file, root), file, text: json });
    }
    let drifted = false;
    for (const target of targets) drifted = checkOne(target.label, target.file, target.text, log, error) || drifted;
    return drifted ? 1 : 0;
  }
  if (options.out !== null) writeFile(path.resolve(root, options.out), markdown);
  else log(markdown);
  if (options.jsonOut !== null) writeFile(path.resolve(root, options.jsonOut), json);
  return 0;
}

/** Exit code for a dashboard error: the documented contract, never a stack. */
export function exitCodeFor(code) {
  if (code === "USAGE") return 2;
  if (code === "ARTIFACT_MISSING") return 3;
  if (code === "DRIFT") return 1;
  return 4;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    process.exitCode = main(process.argv.slice(2), { log: console.log, error: console.error });
  } catch (caught) {
    if (caught instanceof DashboardError) {
      console.error("coverage-report: " + caught.code + ": " + caught.message);
      process.exitCode = exitCodeFor(caught.code);
    } else {
      throw caught;
    }
  }
}
