import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Repository root: test/ -> root.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const core = await import(path.join(repoRoot, "packages/core/dist/index.js"));
const { replaceRegistryLicense } = await import("../scripts/ingest-sources.mjs");
const { parseArgs, planPublish, publishPlan, renderLockSummary, runPublish } = await import(
  "../scripts/publish-snapshot.mjs"
);

const SCRIPT = path.join(repoRoot, "scripts", "publish-snapshot.mjs");
const CLI = path.join(repoRoot, "packages", "cli", "dist", "main.js");
const FIXTURE = path.join(repoRoot, "packages", "core", "test", "fixtures", "corpus");
const TAMPERED_UNIT = "content/skills/nuxt-routing/SKILL.md";
const LOCK_REL = "sources/registry.lock.json";
const REGISTRY_REL = "sources/registry.toml";

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

function makeSandbox(t) {
  const directory = mkdtempSync(path.join(tmpdir(), "nuxt-skills-publish-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** A temporary repository whose registry and locked content are the fixture corpus. */
function makeRepository(t) {
  const root = makeSandbox(t);
  const repo = path.join(root, "repo");
  cpSync(FIXTURE, repo, { recursive: true });
  mkdirSync(path.join(root, "home"), { recursive: true });
  return {
    root,
    repo,
    snapshotStore: path.join(root, "snapshots"),
    distributionStore: path.join(root, "home", "distribution"),
    home: path.join(root, "home"),
  };
}

function buildCandidate(environment, corpusRoot = environment.repo) {
  return core.buildSnapshot({ corpusRoot, storeDir: environment.snapshotStore });
}

/**
 * Build a second candidate from a copy of the repository with a metadata-only
 * lockfile refresh: the content hashes are unchanged, the upstream version and
 * retrieval date are not.
 */
function buildRefreshedCandidate(environment, sourceId = "nuxt-docs", patch = { version: "4.3.0", retrievedAt: "2026-12-19" }) {
  const corpus = path.join(environment.root, "candidate-corpus");
  rmSync(corpus, { recursive: true, force: true });
  cpSync(environment.repo, corpus, { recursive: true });
  const registry = core.parseRegistry(readFileSync(path.join(corpus, REGISTRY_REL), "utf8"));
  const lock = core.parseLockfile(readFileSync(path.join(corpus, LOCK_REL), "utf8"), registry);
  const sources = lock.sources.map((entry) => (entry.id === sourceId ? { ...entry, ...patch } : entry));
  writeFileSync(path.join(corpus, LOCK_REL), core.serializeLock({ schemaVersion: 1, sources }));
  return buildCandidate(environment, corpus);
}

/** Copy a published snapshot and corrupt one byte of one unit in place. */
function tamperCopy(environment, candidate) {
  const copy = path.join(environment.root, "tampered");
  rmSync(copy, { recursive: true, force: true });
  cpSync(candidate.directory, copy, { recursive: true });
  const file = path.join(copy, ...TAMPERED_UNIT.split("/"));
  const bytes = readFileSync(file);
  bytes[0] = bytes[0] === 0x23 ? 0x24 : 0x23;
  writeFileSync(file, bytes);
  return copy;
}

function capture() {
  return {
    text: "",
    write(value) {
      this.text += value;
    },
  };
}

function run(environment, options) {
  const stdout = capture();
  const stderr = capture();
  const code = runPublish(
    { mode: "dry-run", snapshot: null, id: null, store: null, json: false, quiet: false, help: false, ...options },
    { repoRoot: environment.repo, stdout, stderr },
  );
  return { code, stdout: stdout.text, stderr: stderr.text };
}

/** Every file below a root with its exact bytes and mtime, or null when absent. */
function fingerprint(root) {
  if (!existsSync(root)) return null;
  const tree = {};
  const walk = (directory, prefix) => {
    const entries = [...readdirSync(directory, { withFileTypes: true })].sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    );
    for (const entry of entries) {
      const relative = prefix === "" ? entry.name : prefix + "/" + entry.name;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(absolute, relative);
      else tree[relative] = { bytes: readFileSync(absolute).toString("base64"), mtimeMs: statSync(absolute).mtimeMs };
    }
  };
  walk(root, "");
  return tree;
}

/* ------------------------------------------------------------------ */
/* Arguments                                                           */
/* ------------------------------------------------------------------ */

test("--dry-run is the default and the modes are mutually exclusive", () => {
  assert.equal(parseArgs([]).mode, "dry-run");
  assert.equal(parseArgs(["--check"]).mode, "check");
  assert.equal(parseArgs(["--publish"]).mode, "publish");
  assert.equal(parseArgs(["--dry-run"]).mode, "dry-run");
  assert.throws(() => parseArgs(["--check", "--publish"]), (error) => error.code === "PUBLISH_USAGE");
  assert.throws(() => parseArgs(["--snapshot"]), (error) => error.code === "PUBLISH_USAGE");
  assert.throws(() => parseArgs(["--bogus"]), (error) => error.code === "PUBLISH_USAGE");
  assert.equal(parseArgs(["--snapshot", "some/dir"]).snapshot, path.resolve("some/dir"));
});

/* ------------------------------------------------------------------ */
/* Publication                                                         */
/* ------------------------------------------------------------------ */

test("a verified snapshot publishes into a new distribution store and verifies afterwards", (t) => {
  const environment = makeRepository(t);
  const candidate = buildCandidate(environment);
  const plan = planPublish({
    repoRoot: environment.repo,
    snapshotDir: candidate.directory,
    storeDir: environment.distributionStore,
  });
  assert.equal(plan.snapshotId, candidate.id);
  assert.equal(plan.lockChanged, false);
  assert.deepEqual(plan.store.snapshotIds, []);
  const commit = publishPlan(plan);
  assert.equal(commit.id, candidate.id);
  assert.equal(commit.created, true);
  const stored = core.listSnapshots(environment.distributionStore);
  assert.deepEqual(stored.map((entry) => entry.id), [candidate.id]);
  assert.equal(core.verifySnapshot({ directory: stored[0].directory, expectedId: candidate.id }).id, candidate.id);
});

test("republishing identical content keeps the same ID and one store entry", (t) => {
  const environment = makeRepository(t);
  const candidate = buildCandidate(environment);
  const options = { repoRoot: environment.repo, snapshotDir: candidate.directory, storeDir: environment.distributionStore };
  const first = publishPlan(planPublish(options));
  const second = publishPlan(planPublish(options));
  assert.equal(first.id, second.id);
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(core.listSnapshots(environment.distributionStore).length, 1);
});

test("publishing a newer snapshot keeps the previous one available for rollback", (t) => {
  const environment = makeRepository(t);
  const previous = buildCandidate(environment);
  publishPlan(planPublish({ repoRoot: environment.repo, snapshotDir: previous.directory, storeDir: environment.distributionStore }));
  const next = buildRefreshedCandidate(environment);
  const commit = publishPlan(
    planPublish({ repoRoot: environment.repo, snapshotDir: next.directory, storeDir: environment.distributionStore }),
  );
  assert.notEqual(next.id, previous.id);
  assert.equal(commit.created, true);
  const ids = core.listSnapshots(environment.distributionStore).map((entry) => entry.id);
  assert.deepEqual(ids, [previous.id, next.id].sort());
  assert.equal(core.verifySnapshot({ directory: previous.directory, expectedId: previous.id }).id, previous.id);
});

test("snapshot activate rolls the session back to the previous published ID", (t) => {
  const environment = makeRepository(t);
  const previous = buildCandidate(environment);
  publishPlan(planPublish({ repoRoot: environment.repo, snapshotDir: previous.directory, storeDir: environment.distributionStore }));
  const next = buildRefreshedCandidate(environment);
  publishPlan(planPublish({ repoRoot: environment.repo, snapshotDir: next.directory, storeDir: environment.distributionStore }));

  const project = path.join(environment.root, "project");
  mkdirSync(project, { recursive: true });
  writeFileSync(
    path.join(project, "nuxt-skills.toml"),
    'snapshot = "' + next.id + '"\nstore = "distribution"\n',
  );
  const env = { ...process.env, HOME: environment.home, USERPROFILE: environment.home, NUXT_SKILLS_HOME: environment.home };
  delete env.NUXT_SKILLS_SNAPSHOT;
  const invoke = (args) => spawnSync(process.execPath, [CLI, ...args], { cwd: project, env, encoding: "utf8" });
  const init = invoke(["--json", "init", "--force"]);
  assert.equal(init.status, 0, init.stderr);
  const sessionFile = path.join(project, ".nuxt-skills", "session.json");
  assert.equal(JSON.parse(readFileSync(sessionFile, "utf8")).snapshotId, next.id);

  const rollback = invoke(["--json", "snapshot", "activate", previous.id]);
  assert.equal(rollback.status, 0, rollback.stderr);
  assert.equal(JSON.parse(readFileSync(sessionFile, "utf8")).snapshotId, previous.id);
  // Both snapshots survive the rollback.
  const ids = core.listSnapshots(environment.distributionStore).map((entry) => entry.id);
  assert.deepEqual(ids, [previous.id, next.id].sort());
  for (const id of ids) {
    assert.equal(core.verifySnapshot({ directory: core.resolveSnapshotDirectory(environment.distributionStore, id), expectedId: id }).id, id);
  }
});

/* ------------------------------------------------------------------ */
/* Refusal paths                                                       */
/* ------------------------------------------------------------------ */

test("a wrong unit hash is refused with exit 4, the unit path and no writes", (t) => {
  const environment = makeRepository(t);
  const candidate = buildCandidate(environment);
  const tampered = tamperCopy(environment, candidate);
  const lockBefore = fingerprint(path.join(environment.repo, "sources"));
  const result = run(environment, { mode: "publish", snapshot: tampered, store: environment.distributionStore });
  assert.equal(result.code, 4);
  assert.match(result.stderr, /SNAPSHOT_UNIT_HASH_MISMATCH/);
  assert.ok(result.stderr.includes(TAMPERED_UNIT), result.stderr);
  assert.equal(existsSync(environment.distributionStore), false);
  assert.deepEqual(fingerprint(path.join(environment.repo, "sources")), lockBefore);

  // The process-level exit code is the documented one.
  const spawned = spawnSync(
    process.execPath,
    [SCRIPT, "--publish", "--snapshot", tampered, "--store", environment.distributionStore],
    { encoding: "utf8" },
  );
  assert.equal(spawned.status, 4, spawned.stdout + spawned.stderr);
  assert.equal(existsSync(environment.distributionStore), false);
});

test("a manifest identity mismatch or a missing snapshot is refused", (t) => {
  const environment = makeRepository(t);
  const candidate = buildCandidate(environment);
  const wrongName = path.join(environment.root, "sha256-" + "0".repeat(64));
  cpSync(candidate.directory, wrongName, { recursive: true });
  const renamed = run(environment, { mode: "check", snapshot: wrongName });
  assert.equal(renamed.code, 4);
  assert.match(renamed.stderr, /SNAPSHOT_ID_MISMATCH/);

  const wrongId = run(environment, { mode: "check", snapshot: candidate.directory, id: "sha256:" + "0".repeat(64) });
  assert.equal(wrongId.code, 4);
  assert.match(wrongId.stderr, /SNAPSHOT_ID_MISMATCH/);

  const missing = run(environment, { mode: "check", snapshot: path.join(environment.root, "absent") });
  assert.equal(missing.code, 5);
  assert.equal(existsSync(environment.distributionStore), false);
});

test("a manifest pin mismatch is refused before anything is written", (t) => {
  const environment = makeRepository(t);
  const candidate = buildCandidate(environment);
  const registryPath = path.join(environment.repo, REGISTRY_REL);
  writeFileSync(registryPath, replaceRegistryLicense(readFileSync(registryPath, "utf8"), "nuxt-docs", "Apache-2.0"));
  const lockBefore = fingerprint(path.join(environment.repo, "sources"));
  const result = run(environment, { mode: "publish", snapshot: candidate.directory, store: environment.distributionStore });
  assert.equal(result.code, 4);
  assert.match(result.stderr, /PUBLISH_PIN_MISMATCH/);
  assert.match(result.stderr, /nuxt-docs/);
  assert.match(result.stderr, /license/);
  assert.equal(existsSync(environment.distributionStore), false);
  assert.deepEqual(fingerprint(path.join(environment.repo, "sources")), lockBefore);
});

test("a tampered repository base is refused before anything is written", (t) => {
  const environment = makeRepository(t);
  const candidate = buildCandidate(environment);
  const locked = path.join(environment.repo, "sources/content/nuxt-docs/docs/routing.md");
  writeFileSync(locked, readFileSync(locked, "utf8") + "tampered\n");
  const result = run(environment, { mode: "publish", snapshot: candidate.directory, store: environment.distributionStore });
  assert.equal(result.code, 4);
  assert.match(result.stderr, /INTEGRITY_MISMATCH/);
  assert.equal(existsSync(environment.distributionStore), false);
});

/* ------------------------------------------------------------------ */
/* Modes, lockfile and review output                                   */
/* ------------------------------------------------------------------ */

test("--check exits 0 without drift and 1 on lockfile drift, writing nothing", (t) => {
  const environment = makeRepository(t);
  const candidate = buildCandidate(environment);
  const clean = run(environment, { mode: "check", snapshot: candidate.directory });
  assert.equal(clean.code, 0);
  assert.match(clean.stdout, /check: OK/);

  const refreshed = buildRefreshedCandidate(environment);
  const lockBefore = fingerprint(path.join(environment.repo, "sources"));
  const drift = run(environment, { mode: "check", snapshot: refreshed.directory });
  assert.equal(drift.code, 1);
  assert.match(drift.stdout, /check: DRIFT/);
  assert.match(drift.stdout, /--- a\/sources\/registry.lock.json/);
  assert.match(drift.stdout, /\+\+\+ b\/sources\/registry.lock.json/);
  assert.match(drift.stdout, /@@ /);
  assert.match(drift.stdout, /\| nuxt-docs \|/);
  assert.equal(existsSync(environment.distributionStore), false);
  assert.deepEqual(fingerprint(path.join(environment.repo, "sources")), lockBefore);
});

test("--dry-run is the default and writes nothing", (t) => {
  const environment = makeRepository(t);
  const refreshed = buildRefreshedCandidate(environment);
  const sourcesBefore = fingerprint(path.join(environment.repo, "sources"));
  const result = run(environment, { snapshot: refreshed.directory });
  assert.equal(result.code, 0);
  assert.match(result.stdout, /dry-run: nothing written/);
  assert.match(result.stdout, /would change/);
  assert.equal(existsSync(environment.distributionStore), false);
  assert.deepEqual(fingerprint(path.join(environment.repo, "sources")), sourcesBefore);
});

test("--publish refreshes the lockfile to the snapshot bytes and the pins match the manifest", (t) => {
  const environment = makeRepository(t);
  const refreshed = buildRefreshedCandidate(environment);
  const result = run(environment, { mode: "publish", snapshot: refreshed.directory, store: environment.distributionStore });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /published sha256:/);
  assert.match(result.stdout, /lockfile updated: sources\/registry.lock.json/);
  const repoLockText = readFileSync(path.join(environment.repo, LOCK_REL), "utf8");
  const snapshotLockText = readFileSync(path.join(refreshed.directory, ...LOCK_REL.split("/")), "utf8");
  assert.equal(repoLockText, snapshotLockText);
  const registry = core.parseRegistry(readFileSync(path.join(environment.repo, REGISTRY_REL), "utf8"));
  const lock = core.parseLockfile(repoLockText, registry);
  core.verifyLockedContent(environment.repo, registry, lock);
  const manifest = core.readSnapshotManifest(refreshed.directory);
  const project = (entry) => ({
    id: entry.id,
    version: entry.version,
    commit: entry.commit,
    retrievedAt: entry.retrievedAt,
    contentSha256: entry.contentSha256,
    snapshotPath: entry.snapshotPath,
  });
  assert.deepEqual(lock.sources.map(project), manifest.sources.map(project));
});

test("the review diff and summary render every changed source", (t) => {
  const environment = makeRepository(t);
  const before = core.parseLockfile(readFileSync(path.join(environment.repo, LOCK_REL), "utf8"), core.parseRegistry(readFileSync(path.join(environment.repo, REGISTRY_REL), "utf8")));
  const refreshed = buildRefreshedCandidate(environment);
  const plan = planPublish({ repoRoot: environment.repo, snapshotDir: refreshed.directory, storeDir: environment.distributionStore });
  const after = plan.lock;
  const summary = renderLockSummary(before, after);
  assert.equal(summary.changed, 1);
  assert.match(summary.text, /\| Source \| Version \| Commit \| Retrieved \| Content SHA-256 \| Snapshot path \| Files \|/);
  assert.match(summary.text, /\| nuxt-docs \| 4\.2\.0 -> 4\.3\.0 \|/);
  assert.deepEqual(plan.changedSources, ["nuxt-docs"]);
  assert.match(plan.diff, /^--- a\/sources\/registry.lock.json/m);
  assert.match(plan.diff, /^\+\+\+ b\/sources\/registry.lock.json/m);
  assert.match(plan.diff, /^@@ /m);
  assert.match(plan.diff, /-.*"version": "4\.2\.0"/);
  assert.match(plan.diff, /\+.*"version": "4\.3\.0"/);
  assert.deepEqual(renderLockSummary(before, before), { text: "No lockfile source changes.\n", changed: 0 });
});

test("--json emits one object without host paths", (t) => {
  const environment = makeRepository(t);
  const refreshed = buildRefreshedCandidate(environment);
  const result = run(environment, { snapshot: refreshed.directory, json: true });
  assert.equal(result.code, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.command, "publish-snapshot");
  assert.equal(payload.mode, "dry-run");
  assert.equal(payload.snapshotId, refreshed.id);
  assert.equal(payload.store.published, false);
  assert.equal(payload.store.exists, false);
  assert.equal(payload.lock.changed, true);
  assert.deepEqual(payload.lock.changedSources, ["nuxt-docs"]);
  assert.equal(typeof payload.lock.diff, "string");
  assert.equal(typeof payload.lock.summary, "string");
  assert.ok(!result.stdout.includes(environment.root), "the JSON output contains a host path");
});

/* ------------------------------------------------------------------ */
/* Offline                                                             */
/* ------------------------------------------------------------------ */

test("the publication path never performs a network request", (t) => {
  const environment = makeRepository(t);
  const candidate = buildCandidate(environment);
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = () => {
    calls += 1;
    throw new Error("network access is forbidden");
  };
  try {
    const result = run(environment, { mode: "publish", snapshot: candidate.directory, store: environment.distributionStore });
    assert.equal(result.code, 0, result.stderr);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(calls, 0);
});

/* ------------------------------------------------------------------ */
/* Lockfile compare-and-swap                                           */
/* ------------------------------------------------------------------ */

function publishOptions(environment, snapshotDir) {
  return { repoRoot: environment.repo, snapshotDir, storeDir: environment.distributionStore };
}

test("a lockfile edited after planning is refused with PUBLISH_LOCK_CHANGED and keeps the edit", (t) => {
  const environment = makeRepository(t);
  const refreshed = buildRefreshedCandidate(environment);
  const plan = planPublish(publishOptions(environment, refreshed.directory));
  assert.equal(plan.lockChanged, true);
  const lockPath = path.join(environment.repo, LOCK_REL);
  const edited = plan.repository.lockText + "\n";
  writeFileSync(lockPath, edited);
  assert.throws(() => publishPlan(plan), (error) => error.code === "PUBLISH_LOCK_CHANGED");
  assert.equal(readFileSync(lockPath, "utf8"), edited, "the concurrent edit was overwritten");
  assert.deepEqual(
    readdirSync(path.join(environment.repo, "sources")).filter((name) => name.includes("publish")),
    [],
    "a lock or temporary file was left behind",
  );
});

test("a held publication guard makes the publisher fail with PUBLISH_LOCK_BUSY", (t) => {
  const environment = makeRepository(t);
  const refreshed = buildRefreshedCandidate(environment);
  const plan = planPublish(publishOptions(environment, refreshed.directory));
  const lockPath = path.join(environment.repo, LOCK_REL);
  const guard = lockPath + ".publish-lock";
  writeFileSync(guard, String(process.pid));
  try {
    assert.throws(() => publishPlan(plan), (error) => error.code === "PUBLISH_LOCK_BUSY");
    assert.equal(readFileSync(lockPath, "utf8"), plan.repository.lockText);
    assert.equal(readFileSync(guard, "utf8"), String(process.pid), "the loser removed a live guard");
  } finally {
    rmSync(guard, { force: true });
  }
});

test("two publications planned from the same bytes: exactly one wins", (t) => {
  const environment = makeRepository(t);
  const first = buildRefreshedCandidate(environment, "nuxt-docs", { version: "4.3.0", retrievedAt: "2026-12-19" });
  const second = buildRefreshedCandidate(environment, "nuxt-docs", { version: "4.4.0", retrievedAt: "2026-12-19" });
  const planA = planPublish(publishOptions(environment, first.directory));
  const planB = planPublish(publishOptions(environment, second.directory));
  assert.equal(planA.lockChanged, true);
  assert.equal(planB.lockChanged, true);
  assert.notEqual(planA.lockText, planB.lockText);
  publishPlan(planA);
  assert.throws(() => publishPlan(planB), (error) => error.code === "PUBLISH_LOCK_CHANGED");
  const lockText = readFileSync(path.join(environment.repo, LOCK_REL), "utf8");
  assert.equal(lockText, planA.lockText, "the winner's bytes are not the ones on disk");
  const registry = core.parseRegistry(readFileSync(path.join(environment.repo, REGISTRY_REL), "utf8"));
  core.verifyLockedContent(environment.repo, registry, core.parseLockfile(lockText, registry));
});

test("the lockfile temporary name is unique: a fixed-name sentinel survives", (t) => {
  const environment = makeRepository(t);
  const refreshed = buildRefreshedCandidate(environment);
  const plan = planPublish(publishOptions(environment, refreshed.directory));
  const sentinel = plan.repository.lockPath + ".publish-tmp";
  writeFileSync(sentinel, "sentinel");
  try {
    publishPlan(plan);
    assert.equal(readFileSync(sentinel, "utf8"), "sentinel", "the fixed temporary name was reused");
    assert.equal(readFileSync(plan.repository.lockPath, "utf8"), plan.lockText);
  } finally {
    rmSync(sentinel, { force: true });
  }
});

test("a UTF-8 BOM in the lockfile does not defeat the compare-and-swap", (t) => {
  const environment = makeRepository(t);
  const refreshed = buildRefreshedCandidate(environment);
  const lockPath = path.join(environment.repo, LOCK_REL);
  writeFileSync(lockPath, "\uFEFF" + readFileSync(lockPath, "utf8"));
  const plan = planPublish(publishOptions(environment, refreshed.directory));
  assert.equal(plan.lockChanged, true);
  publishPlan(plan);
  assert.equal(readFileSync(lockPath, "utf8"), plan.lockText);
});
