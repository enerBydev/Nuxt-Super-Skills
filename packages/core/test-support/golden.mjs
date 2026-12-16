/**
 * Shared golden-fixture protocol and byte-level diff reporting.
 *
 * A golden fixture is a reviewed artifact: it is never rewritten as a side
 * effect of running the suite. The only update path is explicit and two-step:
 *
 * 1. `UPDATE_GOLDEN=1`: a review diff and the proposed file are written under
 *    `reports/golden-review/` and the test fails. Nothing tracked changes.
 * 2. `UPDATE_GOLDEN=1 ACCEPT_GOLDEN=1`: the golden is rewritten after the
 *    reviewed diff is accepted. `ACCEPT_GOLDEN` alone is a usage error.
 *
 * The diff and the failure report are deterministic: no timestamps, host
 * paths, locale-dependent comparison or environment values are included.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** Ignored directory where review artifacts are written. */
export const GOLDEN_REVIEW_DIRECTORY = join(REPO_ROOT, "reports", "golden-review");

/**
 * Apply the golden review protocol.
 *
 * Returns `{ reviewed: false, accepted: false }` when no update was
 * requested, `{ reviewed: true, accepted: true }` after an accepted rewrite,
 * and throws when a difference is waiting for review. The golden file is
 * only written with both environment flags.
 */
export function applyGoldenPolicy(options) {
  const {
    env = process.env,
    goldenPath,
    generated,
    stored,
    label,
    reviewDirectory = GOLDEN_REVIEW_DIRECTORY,
  } = options;
  if (typeof goldenPath !== "string" || typeof generated !== "string" || typeof stored !== "string") {
    throw new TypeError("applyGoldenPolicy needs goldenPath, generated and stored strings");
  }
  if (typeof label !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(label)) {
    throw new TypeError("label must be a lowercase slug");
  }
  const update = env.UPDATE_GOLDEN === "1";
  const accept = env.ACCEPT_GOLDEN === "1";
  if (accept && !update) {
    throw new Error("ACCEPT_GOLDEN=1 requires UPDATE_GOLDEN=1; no golden was written");
  }
  if (!update || generated === stored) {
    return Object.freeze({ reviewed: false, accepted: false });
  }

  const diffPath = join(reviewDirectory, `${label}.diff`);
  const proposedPath = join(reviewDirectory, `${label}.proposed.json`);
  mkdirSync(reviewDirectory, { recursive: true });
  writeFileSync(diffPath, unifiedLineDiff(stored, generated, { beforeLabel: "stored", afterLabel: "generated" }), "utf8");
  writeFileSync(proposedPath, generated, "utf8");

  if (!accept) {
    throw new Error(
      `golden ${label} differs from the reviewed fixture.\n` +
        `A review diff was written (the tracked golden is unchanged):\n` +
        `  ${diffPath}\n` +
        `  ${proposedPath}\n` +
        `Review it, then re-run with UPDATE_GOLDEN=1 ACCEPT_GOLDEN=1 to accept.`,
    );
  }
  writeFileSync(goldenPath, generated, "utf8");
  return Object.freeze({ reviewed: true, accepted: true, diffPath, proposedPath });
}

/**
 * Split text into lines without the trailing empty element of a final LF.
 * Line endings are normalized to LF first; the diff is about content.
 */
function splitTextLines(text) {
  const normalized = String(text).replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * Line operations (equal/delete/insert) from a longest-common-subsequence
 * table. Very large inputs fall back to a common prefix/suffix diff so the
 * helper stays bounded; golden fixtures are small enough for the exact path.
 */
function diffOperations(beforeLines, afterLines, maxCells = 4_000_000) {
  const beforeCount = beforeLines.length;
  const afterCount = afterLines.length;
  if (beforeCount * afterCount > maxCells) {
    let prefix = 0;
    while (prefix < beforeCount && prefix < afterCount && beforeLines[prefix] === afterLines[prefix]) {
      prefix += 1;
    }
    let suffix = 0;
    while (
      suffix < beforeCount - prefix &&
      suffix < afterCount - prefix &&
      beforeLines[beforeCount - 1 - suffix] === afterLines[afterCount - 1 - suffix]
    ) {
      suffix += 1;
    }
    return [
      ...beforeLines.slice(0, prefix).map((line) => ({ op: "equal", line })),
      ...beforeLines.slice(prefix, beforeCount - suffix).map((line) => ({ op: "delete", line })),
      ...afterLines.slice(prefix, afterCount - suffix).map((line) => ({ op: "insert", line })),
      ...beforeLines.slice(beforeCount - suffix).map((line) => ({ op: "equal", line })),
    ];
  }

  const width = afterCount + 1;
  const table = new Int32Array((beforeCount + 1) * width);
  for (let before = beforeCount - 1; before >= 0; before -= 1) {
    for (let after = afterCount - 1; after >= 0; after -= 1) {
      table[before * width + after] =
        beforeLines[before] === afterLines[after]
          ? table[(before + 1) * width + after + 1] + 1
          : Math.max(table[(before + 1) * width + after], table[before * width + after + 1]);
    }
  }

  const operations = [];
  let before = 0;
  let after = 0;
  while (before < beforeCount && after < afterCount) {
    if (beforeLines[before] === afterLines[after]) {
      operations.push({ op: "equal", line: beforeLines[before] });
      before += 1;
      after += 1;
    } else if (table[(before + 1) * width + after] >= table[before * width + after + 1]) {
      operations.push({ op: "delete", line: beforeLines[before] });
      before += 1;
    } else {
      operations.push({ op: "insert", line: afterLines[after] });
      after += 1;
    }
  }
  while (before < beforeCount) {
    operations.push({ op: "delete", line: beforeLines[before] });
    before += 1;
  }
  while (after < afterCount) {
    operations.push({ op: "insert", line: afterLines[after] });
    after += 1;
  }
  return operations;
}

/**
 * Minimal unified line diff with configurable context. It is deliberately
 * small (LCS based) and only used for human review of golden fixtures.
 */
export function unifiedLineDiff(before, after, options = {}) {
  const { context = 3, beforeLabel = "before", afterLabel = "after" } = options;
  const beforeLines = splitTextLines(before);
  const afterLines = splitTextLines(after);
  const operations = diffOperations(beforeLines, afterLines);
  const header = [
    `--- ${beforeLabel}`,
    `+++ ${afterLabel}`,
  ];
  const newlineNote =
    String(before).endsWith("\n") === String(after).endsWith("\n")
      ? ""
      : "\\ No newline at end of file";

  const changed = operations
    .map((operation, position) => (operation.op === "equal" ? -1 : position))
    .filter((position) => position >= 0);
  if (changed.length === 0) {
    return [...header, newlineNote].filter((line) => line.length > 0).join("\n") + "\n";
  }

  const hunks = [];
  let start = Math.max(0, changed[0] - context);
  let end = Math.min(operations.length - 1, changed[0] + context);
  for (const position of changed.slice(1)) {
    if (position - context <= end + 1) {
      end = Math.min(operations.length - 1, position + context);
    } else {
      hunks.push([start, end]);
      start = Math.max(0, position - context);
      end = Math.min(operations.length - 1, position + context);
    }
  }
  hunks.push([start, end]);

  const output = [...header];
  for (const [hunkStart, hunkEnd] of hunks) {
    let beforeLine = 1;
    let afterLine = 1;
    for (let position = 0; position < hunkStart; position += 1) {
      if (operations[position].op !== "insert") beforeLine += 1;
      if (operations[position].op !== "delete") afterLine += 1;
    }
    const slice = operations.slice(hunkStart, hunkEnd + 1);
    const beforeCount = slice.filter((operation) => operation.op !== "insert").length;
    const afterCount = slice.filter((operation) => operation.op !== "delete").length;
    const beforeStart = beforeCount === 0 ? beforeLine - 1 : beforeLine;
    const afterStart = afterCount === 0 ? afterLine - 1 : afterLine;
    output.push(`@@ -${beforeStart},${beforeCount} +${afterStart},${afterCount} @@`);
    for (const operation of slice) {
      const marker = operation.op === "equal" ? " " : operation.op === "delete" ? "-" : "+";
      output.push(`${marker}${operation.line}`);
    }
  }
  if (newlineNote.length > 0) output.push(newlineNote);
  return output.join("\n") + "\n";
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Snapshot ID declared by an artifact or golden, or null. */
export function snapshotIdOf(text) {
  const value = parseJson(text);
  if (value === null || typeof value !== "object") return null;
  const snapshot = value.snapshot;
  const verification = value.verification;
  if (snapshot && typeof snapshot.id === "string") return snapshot.id;
  if (verification && typeof verification.id === "string") return verification.id;
  return null;
}

/** Index ID declared by an artifact or golden, or null. */
export function indexIdOf(text) {
  const value = parseJson(text);
  if (value === null || typeof value !== "object") return null;
  const index = value.index;
  return index && typeof index.id === "string" ? index.id : null;
}

function firstDifferingOffset(left, right) {
  const max = Math.min(left.length, right.length);
  for (let offset = 0; offset < max; offset += 1) {
    if (left[offset] !== right[offset]) return offset;
  }
  return max;
}

function linePositionOf(buffer, offset) {
  const bounded = Math.min(Math.max(offset, 0), buffer.length);
  let line = 1;
  let lineStart = 0;
  for (let position = 0; position < bounded; position += 1) {
    if (buffer[position] === 0x0a) {
      line += 1;
      lineStart = position + 1;
    }
  }
  return { line, column: bounded - lineStart + 1 };
}

function lineWindow(text, lineNumber, context) {
  const lines = String(text).split("\n");
  const clamped = Math.min(Math.max(lineNumber, 1), Math.max(lines.length, 1));
  const start = Math.max(1, clamped - context);
  const end = Math.min(lines.length, clamped + context);
  const output = [];
  for (let line = start; line <= end; line += 1) {
    const marker = line === clamped ? ">" : " ";
    output.push(`${marker} ${String(line).padStart(4)} | ${lines[line - 1] ?? ""}`);
  }
  return output;
}

/**
 * Human-readable byte diff: first differing offset, line/column, a line
 * window for both sides and the snapshot and index IDs when the inputs are
 * JSON artifacts. It never includes host paths or environment values.
 */
export function formatByteDiff(expected, actual, options = {}) {
  const { label = "output", context = 2 } = options;
  const expectedBuffer = Buffer.from(String(expected), "utf8");
  const actualBuffer = Buffer.from(String(actual), "utf8");
  const offset = firstDifferingOffset(expectedBuffer, actualBuffer);
  const expectedPosition = linePositionOf(expectedBuffer, offset);
  const actualPosition = linePositionOf(actualBuffer, offset);
  const snapshot = snapshotIdOf(actual) ?? snapshotIdOf(expected) ?? "<unavailable>";
  const index = indexIdOf(actual) ?? indexIdOf(expected) ?? "<unavailable>";
  return [
    `${label} is not byte-identical`,
    `snapshot: ${snapshot}`,
    `index: ${index}`,
    `first differing offset: ${offset} (expected ${expectedBuffer.length} bytes, actual ${actualBuffer.length} bytes)`,
    `expected line ${expectedPosition.line}, column ${expectedPosition.column}; actual line ${actualPosition.line}, column ${actualPosition.column}`,
    "",
    "expected:",
    ...lineWindow(expected, expectedPosition.line, context),
    "",
    "actual:",
    ...lineWindow(actual, actualPosition.line, context),
  ].join("\n");
}
