import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifySnapshot } from "../packages/core/dist/index.js";
import { SNAPSHOT_ID } from "../packages/content/dist/index.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const contentRoot = path.join(repoRoot, "packages", "content");
const FIXTURE_SNAPSHOT_ID = "sha256:5fe2ea3927b5c7563a9aa03800bbaceb9551356b46ac97f6ee423c25eb8e9578";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function temporary(t) {
  const directory = mkdtempSync(path.join(tmpdir(), "nuxt-skills-content-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** Build the content package into a fresh output directory. */
function buildInto(directory) {
  for (const file of ["package.json", "README.md", "LICENSE"]) {
    cpSync(path.join(contentRoot, file), path.join(directory, file));
  }
  execFileSync(process.execPath, ["scripts/build-content-package.mjs", "--output", directory, "--quiet"], {
    cwd: repoRoot,
    timeout: 120_000,
  });
}

/** Pack a content package directory and return the tarball path and digest. */
function pack(directory, destination) {
  mkdirSync(destination, { recursive: true });
  execFileSync("npm", ["pack", directory, "--pack-destination", destination, "--json", "--ignore-scripts"], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 120_000,
  });
  const tarball = readdirSync(destination).find((name) => name.endsWith(".tgz"));
  assert.ok(tarball, "npm pack produced no tarball");
  const file = path.join(destination, tarball);
  return { file, name: tarball, sha256: sha256(readFileSync(file)) };
}

test("the content package carries the verified canonical snapshot", () => {
  const verification = verifySnapshot({ directory: path.join(contentRoot, "snapshot") });
  assert.equal(verification.id, SNAPSHOT_ID, "the entry point names the shipped snapshot");
  assert.notEqual(
    verification.id,
    FIXTURE_SNAPSHOT_ID,
    "the fixture corpus is test-only and is never the release snapshot",
  );
  assert.ok(verification.unitCount >= 27, `${verification.unitCount} units`);
  assert.ok(verification.sourceCount >= 8, `${verification.sourceCount} sources`);
});

test("the checked-out content package is up to date with the canonical corpus", () => {
  const result = spawnSync(process.execPath, ["scripts/build-content-package.mjs", "--check", "--json"], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 120_000,
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.ok, true);
  assert.equal(summary.snapshotId, SNAPSHOT_ID);
});

test("two builds of the same version produce the same content tarball checksum", (t) => {
  const first = temporary(t);
  const second = temporary(t);
  const destination = temporary(t);
  buildInto(path.join(first, "package"));
  buildInto(path.join(second, "package"));
  const packedFirst = pack(path.join(first, "package"), path.join(destination, "first"));
  const packedSecond = pack(path.join(second, "package"), path.join(destination, "second"));
  assert.equal(packedFirst.name, packedSecond.name);
  assert.equal(packedFirst.sha256, packedSecond.sha256, "the content tarball is reproducible");
  const entries = execFileSync("tar", ["-tzf", packedFirst.file], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
  assert.ok(entries.includes("package/snapshot/manifest.json"), "the tarball carries the snapshot manifest");
  assert.ok(entries.includes("package/dist/index.js"), "the tarball carries the generated entry point");
  assert.ok(entries.some((entry) => entry === "package/snapshot/sources/registry.toml"));
});
