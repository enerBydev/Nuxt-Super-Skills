/**
 * Policy for .github/workflows/host-evidence.yml, the scheduled L2 evidence
 * enforcement. It must run on a schedule and on demand, use least privilege and
 * pinned actions, execute the real host suite, and never hide a failure: a
 * missing host binary is an explicit skip inside the test, not a green step.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(path.join(repoRoot, file), "utf8");
const lines = (text) => text.split(/\r?\n/);

const source = read(".github/workflows/host-evidence.yml");
const hostTest = read("packages/adapters/test/hosts.test.mjs");
const ciSource = read(".github/workflows/ci.yml");

function actionReferences(text) {
  return lines(text)
    .map((line) => line.match(/^\s*-?\s*uses:\s*(\S+)(?:\s+#\s*(\S+))?\s*$/))
    .filter(Boolean)
    .map((match) => ({ action: match[1], comment: match[2] }));
}

test("the host evidence workflow is scheduled and can be dispatched manually", () => {
  assert.match(source, /^name: host-evidence$/m);
  assert.match(source, /^on:\n {2}schedule:\n {4}- cron: "[^"]+"\n {2}workflow_dispatch:$/m);
});

test("every action is pinned by a 40-hex SHA with a version comment shared with ci.yml", () => {
  const references = actionReferences(source);
  assert.ok(references.length > 0);
  const ci = actionReferences(ciSource);
  for (const { action, comment } of references) {
    assert.match(action, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}$/, action);
    assert.match(comment ?? "", /^v\d+\.\d+\.\d+$/, action + " needs a trailing # vX.Y.Z comment");
    const shared = ci.find((reference) => reference.action.split("@")[0] === action.split("@")[0]);
    assert.ok(shared, action + " must also be pinned in ci.yml");
    assert.equal(shared.action, action, action + " must use the same SHA as ci.yml");
  }
});

test("the workflow is least-privilege, secret-free and installs no host", () => {
  assert.match(source, /^permissions:\n {2}contents: read$/m);
  assert.match(source, /^ {4}permissions:\n {6}contents: read$/m);
  assert.doesNotMatch(source, /contents: write|pull-requests: write|id-token: write/);
  assert.doesNotMatch(source, /secrets\./);
  assert.doesNotMatch(source, /^\s+run: npm (?:i|install|add)\b/m);
  assert.match(source, /^ {4}timeout-minutes: \d+$/m);
});

test("the workflow runs the real host suite and never hides its failure", () => {
  assert.match(source, /^\s+run: npm ci$/m);
  assert.match(source, /^\s+run: npm run build$/m);
  assert.match(source, /^\s+run: node --test packages\/adapters\/test\/hosts\.test\.mjs$/m);
  assert.doesNotMatch(source, /continue-on-error/);
  assert.doesNotMatch(source, /\|\| true/);
  assert.match(source, /command -v claude/);
  assert.match(source, /::notice::/);
});

test("the host suite skips explicitly without the binary and demotes on a version mismatch", () => {
  assert.match(hostTest, /t\.skip\("the claude binary is not installed in this environment"\)/);
  assert.match(hostTest, /parseHostVersion\(/);
  assert.match(hostTest, /checkHostEvidence\(/);
  assert.match(hostTest, /assert\.fail\(/);
  assert.match(hostTest, /RISK-009/);
});
