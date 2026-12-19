import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ALLOWED_LICENSES,
  evaluateLicense,
  lockfileViolations,
  tokenizeExpression,
} from "../scripts/check-licenses.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(repoRoot, "scripts/check-licenses.mjs");

function fixture(files) {
  const root = mkdtempSync(path.join(tmpdir(), "nuxt-skills-licenses-"));
  for (const [relative, content] of Object.entries(files)) {
    const absolute = path.join(root, relative);
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, typeof content === "string" ? content : JSON.stringify(content, null, 2) + "\n");
  }
  return root;
}

function lockfile(packages) {
  return { name: "fixture", version: "0.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "fixture", version: "0.0.0" }, ...packages } };
}

test("every allowlisted licence is accepted", () => {
  for (const license of Object.keys(ALLOWED_LICENSES)) {
    assert.equal(evaluateLicense(license).allowed, true, license);
  }
});

test("an unknown licence, a proprietary reference or an empty expression is rejected", () => {
  for (const license of ["LicenseRef-Proprietary", "GPL-3.0-only", "MPL-2.0", "WTFPL"]) {
    assert.equal(evaluateLicense(license).allowed, false, license);
  }
  assert.throws(() => evaluateLicense(""), /empty/);
  assert.throws(() => evaluateLicense("MIT OR"), /unexpectedly|ended/);
  assert.throws(() => evaluateLicense("((MIT)"), /unclosed/);
});

test("SPDX expressions follow OR, AND and WITH semantics", () => {
  assert.equal(evaluateLicense("MIT OR LicenseRef-Proprietary").allowed, true);
  assert.equal(evaluateLicense("LicenseRef-Proprietary OR GPL-3.0-only").allowed, false);
  assert.equal(evaluateLicense("MIT AND Apache-2.0").allowed, true);
  assert.equal(evaluateLicense("MIT AND GPL-3.0-only").allowed, false);
  assert.equal(evaluateLicense("(MIT OR ISC) AND BSD-3-Clause").allowed, true);
  assert.equal(evaluateLicense("MIT WITH Classpath-exception-2.0").allowed, false);
  assert.deepEqual(tokenizeExpression("(MIT OR ISC) AND Apache-2.0").map((token) => token.type), ["(", "id", "or", "id", ")", "and", "id"]);
});

test("a lockfile entry with a disallowed licence is a blocking violation", () => {
  const root = fixture({});
  const violations = lockfileViolations({
    root,
    lockfile: lockfile({
      "node_modules/allowed": { version: "1.0.0", license: "MIT" },
      "node_modules/proprietary": { version: "1.0.0", license: "LicenseRef-Proprietary" },
    }),
  });
  assert.equal(violations.length, 1);
  assert.match(violations[0].message, /proprietary/);
  assert.match(violations[0].message, /LicenseRef-Proprietary is blocked/);
  assert.equal(violations[0].license, "LicenseRef-Proprietary");
});

test("a missing licence falls back to the installed package metadata and otherwise blocks", () => {
  const root = fixture({
    "node_modules/installed/package.json": { name: "installed", version: "1.0.0", license: "ISC" },
    "node_modules/silent/package.json": { name: "silent", version: "1.0.0" },
  });
  const violations = lockfileViolations({
    root,
    lockfile: lockfile({
      "node_modules/installed": { version: "1.0.0" },
      "node_modules/silent": { version: "1.0.0" },
    }),
  });
  assert.equal(violations.length, 1, JSON.stringify(violations));
  assert.match(violations[0].message, /silent: no licence metadata/);
});

test("workspace link entries are skipped and the workspace package entries are checked", () => {
  const violations = lockfileViolations({
    root: fixture({}),
    lockfile: lockfile({
      "node_modules/@fixture/core": { resolved: "packages/core", link: true },
      "packages/core": { name: "@fixture/core", version: "0.0.0", license: "MIT" },
    }),
  });
  assert.deepEqual(violations, []);
});

test("the CLI exits 1 (blocking, not a warning) for a proprietary fixture and 0 when clean", () => {
  const blocked = fixture({ "package-lock.json": lockfile({ "node_modules/evil": { version: "1.0.0", license: "LicenseRef-Proprietary" } }) });
  assert.throws(
    () => execFileSync(process.execPath, [script, "--root", blocked], { encoding: "utf8", stdio: "pipe" }),
    (error) => error.status === 1 && /BLOCKED/.test(error.stderr) && !/WARN/.test(error.stderr),
  );
  const clean = fixture({ "package-lock.json": lockfile({ "node_modules/ok": { version: "1.0.0", license: "MIT" } }) });
  const output = execFileSync(process.execPath, [script, "--root", clean], { encoding: "utf8" });
  assert.match(output, /licence policy OK/);
});

test("the licence check is offline: no network module and no fetch", () => {
  const source = readFileSync(script, "utf8");
  assert.doesNotMatch(source, /from "node:(?:http|https|net|dgram|tls|dns)"/);
  assert.doesNotMatch(source, /\bfetch\s*\(/);
});

test("the repository lockfile passes the licence policy", () => {
  const output = execFileSync(process.execPath, [script], { cwd: repoRoot, encoding: "utf8" });
  assert.match(output, /licence policy OK/);
});
