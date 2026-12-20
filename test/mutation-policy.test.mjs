/**
 * Policy for scripts/mutation-check.mjs: every documented mutation must be
 * executable - a unique id, an embedded patch that still matches its source
 * exactly once, and a designated test file that exists - and the documented
 * set must cover core security, MCP security and determinism. The destructive
 * execution (copy, patch, rebuild, require failure) is run by the script
 * itself, never by this policy test.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MUTATIONS, REPO_ROOT, mutationIssues } from "../scripts/mutation-check.mjs";

const REQUIRED_CATEGORIES = ["core-security", "mcp-security", "determinism"];

test("every documented mutation is valid: unique id, single-match patch and existing test", () => {
  assert.ok(MUTATIONS.length >= 3, "at least three mutations are documented");
  assert.deepEqual(mutationIssues(), []);
});

test("the documented mutations cover core security, MCP security and determinism", () => {
  const categories = new Set(MUTATIONS.map((mutation) => mutation.category));
  for (const category of REQUIRED_CATEGORIES) {
    assert.ok(categories.has(category), "missing category " + category);
  }
  const ids = new Set(MUTATIONS.map((mutation) => mutation.id));
  assert.equal(ids.size, MUTATIONS.length);
});

test("the validator rejects a patch that no longer applies and a missing test", () => {
  const root = mkdtempSync(path.join(tmpdir(), "nss-mutation-policy-"));
  try {
    mkdirSync(path.join(root, "src"));
    writeFileSync(path.join(root, "src", "a.ts"), "const a = 1;\n");
    const fake = [
      {
        id: "fake",
        category: "core-security",
        issue: "fake",
        description: "fake",
        file: "src/a.ts",
        find: "const b = 2;",
        replace: "const b = 3;",
        test: "test/missing.test.mjs",
      },
    ];
    const issues = mutationIssues(root, fake);
    assert.ok(issues.some((issue) => /matches 0 times/.test(issue)), "a stale patch is reported");
    assert.ok(issues.some((issue) => /designated test/.test(issue)), "a missing test is reported");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a duplicated mutation id is rejected", () => {
  const first = MUTATIONS[0];
  const issues = mutationIssues(REPO_ROOT, [first, first]);
  assert.ok(issues.some((issue) => /duplicate id/.test(issue)));
});

test("the CLI lists every mutation and rejects an unknown one with exit 2", () => {
  const list = spawnSync(process.execPath, ["scripts/mutation-check.mjs", "--list"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.equal(list.status, 0, list.stderr);
  for (const mutation of MUTATIONS) assert.match(list.stdout, new RegExp(mutation.id));

  const unknown = spawnSync(
    process.execPath,
    ["scripts/mutation-check.mjs", "--mutation", "does-not-exist"],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /Unknown mutation/);
});
