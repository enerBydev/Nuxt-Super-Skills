import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(path.join(repoRoot, file), "utf8");
const lines = (text) => text.split(/\r?\n/);

const ciSource = read(".github/workflows/ci.yml");
const docsSource = read(".github/workflows/docs.yml");
const dependabotSource = read(".github/dependabot.yml");

function actionReferences(text) {
  return lines(text)
    .map((line) => line.match(/^\s*-?\s*uses:\s*(\S+)(?:\s+#\s*(\S+))?\s*$/))
    .filter(Boolean)
    .map((match) => ({ action: match[1], comment: match[2] }));
}

function matrixEntries(source) {
  const all = lines(source);
  const includeIndex = all.findIndex((line) => /^\s+include:\s*$/.test(line));
  assert.notEqual(includeIndex, -1, "the matrix must use an include list");
  const entries = [];
  let current = null;
  for (let index = includeIndex + 1; index < all.length; index += 1) {
    const line = all[index];
    if (/^\s+steps:\s*$/.test(line)) break;
    const start = line.match(/^\s*-\s+(\w+):\s*(.+?)\s*$/);
    if (start) {
      if (current) entries.push(current);
      current = { [start[1]]: start[2] };
      continue;
    }
    const pair = line.match(/^\s+(\w+):\s*(.+?)\s*$/);
    if (pair && current) current[pair[1]] = pair[2];
  }
  if (current) entries.push(current);
  return entries;
}

test("every action reference is a 40-hex SHA with a version comment", () => {
  for (const [name, source] of [["ci.yml", ciSource], ["docs.yml", docsSource]]) {
    const references = actionReferences(source);
    assert.ok(references.length > 0, name);
    for (const { action, comment } of references) {
      assert.match(action, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}$/, name + ": " + action);
      assert.match(comment ?? "", /^v\d+\.\d+\.\d+$/, name + ": " + action + " needs a trailing # vX.Y.Z comment");
    }
  }
});

test("shared actions use the same pinned SHA in both workflows", () => {
  const ci = actionReferences(ciSource);
  for (const { action } of actionReferences(docsSource)) {
    const name = action.split("@")[0];
    const shared = ci.find((reference) => reference.action.split("@")[0] === name);
    assert.ok(shared, name + " must also be pinned in ci.yml");
    assert.equal(shared.action, action, name + " must use the same SHA in both workflows");
  }
});

test("the CI matrix covers Linux, macOS and Windows on Node 22", () => {
  assert.match(ciSource, /^name: ci$/m);
  assert.match(ciSource, /^ {2}workflow_dispatch:$/m);
  for (const trigger of ["push", "pull_request"]) {
    assert.match(ciSource, new RegExp("^  " + trigger + ":\\n    branches: \\[main, develop\\]$", "m"), trigger);
  }
  assert.match(ciSource, /^ {4}strategy:\n {6}fail-fast: false$/m, "fail-fast must be explicit");
  assert.match(ciSource, /^ {4}timeout-minutes: \d+$/m);

  const entries = matrixEntries(ciSource);
  const find = (os, node) => entries.find((entry) => entry.os === os && entry.node === node);
  const expected = [
    ["ubuntu-latest", "22", "false", "true"],
    ["ubuntu-latest", "24", "false", "false"],
    ["macos-latest", "22", "true", "false"],
    ["windows-latest", "22", "true", "false"],
  ];
  for (const [os, node, advisory, coverage] of expected) {
    const entry = find(os, node);
    assert.ok(entry, os + " Node " + node + " must be in the matrix");
    assert.equal(entry.advisory, advisory, os + " Node " + node + " advisory");
    assert.equal(entry.coverage, coverage, os + " Node " + node + " coverage");
  }
  assert.match(ciSource, /^ {4}continue-on-error: \$\{\{ matrix\.advisory \}\}$/m);
  const continuations = lines(ciSource).filter((line) => /continue-on-error:/.test(line));
  assert.equal(continuations.length, 1, "advisory status is the only allowed continue-on-error");
});

test("the CI workflow runs every quality suite", () => {
  for (const command of [
    "npm ci",
    "npm run build",
    "npm run typecheck",
    "npm run lint",
    "npm run licenses:check",
    "npm test",
    "npm run docs:audit:public",
  ]) {
    assert.match(ciSource, new RegExp("^\\s+run: " + command.replace(/[/.$]/g, "\\$&") + "$", "m"), command);
  }
  assert.match(ciSource, /^\s+node scripts\/verify-engines\.mjs$/m);
  assert.match(ciSource, /^\s+test "\$\(npm config get engine-strict\)" = "true"$/m);
  assert.match(ciSource, /^\s+run: node --test packages\/cli\/test\/contract\.test\.mjs packages\/mcp\/test\/contract\.test\.mjs$/m);
  assert.match(ciSource, /^\s+run: node --test packages\/core\/test\/determinism\.test\.mjs packages\/mcp\/test\/determinism\.test\.mjs$/m);
  assert.match(ciSource, /^\s+run: node --test packages\/core\/test\/security\.test\.mjs packages\/mcp\/test\/security\.test\.mjs$/m);
  assert.doesNotMatch(ciSource, /^\s+run: npm (?:i|install|add)\b/m, "npm install is forbidden");
});

test("the CI checkout is public-only and never recurses", () => {
  assert.match(ciSource, /^\s+persist-credentials: false$/m);
  assert.match(ciSource, /^\s+submodules: false$/m);
  const submoduleCommands = lines(ciSource).filter((line) => /git submodule update/.test(line));
  assert.deepEqual(submoduleCommands.map((line) => line.trim()), ["git submodule update --init docs/public"]);
  assert.doesNotMatch(ciSource, /--recursive/);
  const internalMentions = lines(ciSource)
    .filter((line) => !line.trim().startsWith("#"))
    .filter((line) => line.includes("docs/internal"));
  assert.equal(internalMentions.length, 2);
  for (const line of internalMentions) {
    assert.match(line, /^\s*test\s+!\s+(?:-f|-e)\s+docs\/internal\/\S+\s*$/);
  }
});

test("workflows are least-privilege and cancel superseded runs", () => {
  for (const source of [ciSource, docsSource]) {
    assert.match(source, /^permissions:\n {2}contents: read$/m);
    assert.match(source, /^ {4}permissions:\n {6}contents: read$/m);
    assert.match(source, /^concurrency:\n {2}group: .+\n {2}cancel-in-progress: true$/m);
    assert.doesNotMatch(source, /write-all/);
    assert.doesNotMatch(source, /^\s+[a-z-]+: write$/m);
  }
});

test("coverage is probed, collected and uploaded as an artifact", () => {
  assert.match(ciSource, /^\s+if: matrix\.coverage$/m);
  assert.match(ciSource, /--experimental-test-coverage/);
  assert.match(ciSource, /^\s+if: always\(\) && matrix\.coverage && steps\.coverage\.outputs\.supported == 'true'$/m);
  assert.match(ciSource, /^\s+uses: actions\/upload-artifact@[0-9a-f]{40} # v\d+\.\d+\.\d+$/m);
});

test("dependabot updates npm and GitHub Actions weekly with limits", () => {
  assert.match(dependabotSource, /^version: 2$/m);
  assert.match(dependabotSource, /^ {2}- package-ecosystem: npm$/m);
  assert.match(dependabotSource, /^ {2}- package-ecosystem: github-actions$/m);
  assert.equal((dependabotSource.match(/interval: weekly/g) ?? []).length, 2);
  const limits = [...dependabotSource.matchAll(/open-pull-requests-limit: (\d+)/g)].map((match) => Number(match[1]));
  assert.equal(limits.length, 2);
  for (const limit of limits) assert.ok(limit > 0 && limit <= 5, "open PR limit: " + limit);
  assert.equal((dependabotSource.match(/^\s+groups:$/gm) ?? []).length, 2);
});
