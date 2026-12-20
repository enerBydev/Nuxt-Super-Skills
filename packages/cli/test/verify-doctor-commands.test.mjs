import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildSnapshot } from "@nuxt-skills/core";
import { binaryPath, runBinary, parseJson, repoRoot } from "../test-support/cli.mjs";
import { DOCTOR_PROBLEM_IDS, validateEnvelope } from "../dist/index.js";

const CORPUS_ROOT = path.join(repoRoot, "packages/core/test/fixtures/corpus");

function sandbox(t, prefix = "nuxt-skills-vd-") {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  mkdirSync(home);
  mkdirSync(project);
  return { root, home, project };
}

function envFor(home) {
  return { HOME: home, NUXT_SKILLS_HOME: home, NUXT_SKILLS_SNAPSHOT: "" };
}

function run(project, home, argv) {
  return runBinary(argv, { cwd: project, env: envFor(home) });
}

function runJson(project, home, argv, status = 0) {
  const result = run(project, home, ["--json", ...argv]);
  assert.equal(result.status, status, result.stderr || result.stdout);
  assert.equal(result.stderr, "", "JSON mode writes nothing to stderr");
  const envelope = parseJson(result);
  assert.deepEqual(validateEnvelope(envelope), []);
  return envelope;
}

function buildStore(home, corpusRoot = CORPUS_ROOT) {
  return buildSnapshot({ corpusRoot, storeDir: path.join(home, "snapshots") }).id;
}

/** A distinct valid snapshot: the fixture corpus with one changed reference. */
function buildVariant(home, root, label) {
  const corpus = path.join(root, `corpus-${label}`);
  cpSync(CORPUS_ROOT, corpus, { recursive: true });
  appendFileSync(
    path.join(corpus, "references", "nuxt-routing", "pages.md"),
    `\nvariantmarker ${label}\n`,
  );
  return buildStore(home, corpus);
}

function snapshotDirectory(home, id) {
  return path.join(home, "snapshots", id.replace(/^sha256:/, "sha256-"));
}

function initProject(project, home, id) {
  const result = run(project, home, ["init", "--snapshot", id]);
  assert.equal(result.status, 0, result.stderr);
  return id;
}

function sessionPath(project) {
  return path.join(project, ".nuxt-skills", "session.json");
}

function configPath(project) {
  return path.join(project, "nuxt-skills.toml");
}

/** Make the project look like the product checkout (doctor scopes docs to it). */
function writeProductCheckout(project) {
  writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "nuxt-super-skills" }) + "\n");
  writeFileSync(
    path.join(project, ".gitmodules"),
    '[submodule "docs/public"]\n\tpath = docs/public\n\turl = https://example.invalid/public.git\n' +
      '[submodule "docs/internal"]\n\tpath = docs/internal\n\turl = https://example.invalid/internal.git\n',
  );
}

function writeDocs(project) {
  writeProductCheckout(project);
  for (const name of ["public", "internal"]) {
    mkdirSync(path.join(project, "docs", name), { recursive: true });
    writeFileSync(path.join(project, "docs", name, "README.md"), `# ${name}\n`);
  }
}

/** Corrupt one unit of a stored snapshot and return its unit path. */
function corruptUnit(home, id) {
  const directory = snapshotDirectory(home, id);
  const manifest = JSON.parse(readFileSync(path.join(directory, "manifest.json"), "utf8"));
  const unitPath = manifest.units[0].path;
  appendFileSync(path.join(directory, ...unitPath.split("/")), "corrupt");
  return unitPath;
}

/**
 * Complete tree state: every entry's type, permission bits, size, nanosecond
 * mtime/ctime and, for files, the SHA-256 of its bytes. Read-only probes must
 * leave it identical.
 */
function treeState(root) {
  const entries = {};
  const visit = (absolute, relative) => {
    const stats = lstatSync(absolute, { bigint: true });
    const record = {
      type: stats.isDirectory()
        ? "directory"
        : stats.isFile()
          ? "file"
          : stats.isSymbolicLink()
            ? "symlink"
            : "other",
      mode: (stats.mode & 0o7777n).toString(8),
      size: stats.size.toString(),
      mtimeNs: stats.mtimeNs.toString(),
      ctimeNs: stats.ctimeNs.toString(),
    };
    if (stats.isFile()) {
      record.sha256 = createHash("sha256").update(readFileSync(absolute)).digest("hex");
    }
    entries[relative] = record;
    if (stats.isDirectory()) {
      for (const name of readdirSync(absolute).sort()) {
        visit(
          path.join(absolute, name),
          relative === "" ? name : `${relative}/${name}`,
        );
      }
    }
  };
  visit(root, "");
  return entries;
}

function assertNoStackTrace(text) {
  assert.doesNotMatch(text, /^\s+at /m, "a stack frame leaked");
  assert.doesNotMatch(text, /node:internal/, "an internal stack leaked");
}

function assertNoHostPaths(text, { root, home, project }) {
  for (const value of [root, home, project, tmpdir()]) {
    assert.ok(!text.includes(value), `output leaked the host path ${value}`);
  }
}

function assertRepeatable(project, home, argv) {
  const first = run(project, home, argv);
  const second = run(project, home, argv);
  assert.equal(first.status, second.status, argv.join(" "));
  assert.equal(first.stdout, second.stdout, argv.join(" "));
  assert.equal(first.stderr, second.stderr, argv.join(" "));
  return first;
}

function problemIds(envelope) {
  return envelope.data.problems.map((problem) => problem.id);
}

/**
 * Run a remediation string exactly as doctor printed it, with a `nuxt-skills`
 * shim on PATH that execs the built binary, so the suggestion itself is tested.
 */
function runRemediation(box, remediation) {
  const bin = path.join(box.root, "bin");
  mkdirSync(bin, { recursive: true });
  const shim = path.join(bin, "nuxt-skills");
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${binaryPath}" "$@"\n`);
  chmodSync(shim, 0o755);
  // Run from outside the project: the printed command must carry its own cd.
  return spawnSync("sh", ["-c", remediation], {
    cwd: box.root,
    encoding: "utf8",
    env: {
      ...process.env,
      ...envFor(box.home),
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      // Sandbox submodule sources are local paths; real URLs need no allowance.
      GIT_ALLOW_PROTOCOL: "file",
    },
    timeout: 30_000,
  });
}

function problem(envelope, id) {
  return envelope.data.problems.find((entry) => entry.id === id);
}

/* ------------------------------------------------------------------ */
/* verify                                                              */
/* ------------------------------------------------------------------ */

test("verify checks the pinned snapshot in both output modes", (t) => {
  const box = sandbox(t);
  const id = initProject(box.project, box.home, buildStore(box.home));

  const human = run(box.project, box.home, ["verify"]);
  assert.equal(human.status, 0, human.stderr);
  assert.equal(human.stderr, "");
  assert.equal(human.stdout, `${id}  OK\n`);

  const envelope = runJson(box.project, box.home, ["verify"]);
  assert.equal(envelope.command, "verify");
  assert.equal(envelope.snapshotId, id);
  assert.deepEqual(envelope.data, {
    action: "verify",
    verified: 1,
    failed: 0,
    snapshots: [{ id, ok: true, errorCode: null, unitPath: null }],
  });
  assertNoHostPaths(JSON.stringify(envelope), box);
  assertRepeatable(box.project, box.home, ["verify", "--json"]);
});

test("verify --all walks every installed snapshot without a session", (t) => {
  const box = sandbox(t);
  const first = buildStore(box.home);
  const second = buildVariant(box.home, box.root, "verify-all");
  const expected = [first, second].sort();

  const human = run(box.project, box.home, ["verify", "--all"]);
  assert.equal(human.status, 0, human.stderr);
  assert.deepEqual(
    human.stdout.trimEnd().split("\n"),
    expected.map((id) => `${id}  OK`),
  );

  const envelope = runJson(box.project, box.home, ["verify", "--all"]);
  assert.equal("snapshotId" in envelope, false);
  assert.equal(envelope.data.verified, 2);
  assert.equal(envelope.data.failed, 0);
  assert.deepEqual(envelope.data.snapshots.map((entry) => entry.id), expected);
  assertRepeatable(box.project, box.home, ["verify", "--all", "--json"]);
});

test("verify reports an altered pinned snapshot as exit 4 with the unit path", (t) => {
  const box = sandbox(t);
  const id = initProject(box.project, box.home, buildStore(box.home));
  const unitPath = corruptUnit(box.home, id);

  const human = run(box.project, box.home, ["verify"]);
  assert.equal(human.status, 4);
  assert.match(human.stderr, /SNAPSHOT_UNIT_/);
  assert.ok(human.stderr.includes(unitPath), "the offending unit path is reported");
  assertNoStackTrace(human.stderr);

  const envelope = runJson(box.project, box.home, ["verify"], 4);
  assert.match(String(envelope.error.code), /^SNAPSHOT_UNIT_/);
  assert.equal(envelope.error.exitCode, 4);
  assert.ok(envelope.error.message.includes(unitPath));
  assert.ok(envelope.error.message.length <= 512);
});

test("verify --all reports every failing snapshot in a bounded message", (t) => {
  const box = sandbox(t);
  const ids = [
    buildStore(box.home),
    buildVariant(box.home, box.root, "verify-broken-a"),
    buildVariant(box.home, box.root, "verify-broken-b"),
  ].sort();
  const unitPaths = ids.map((id) => corruptUnit(box.home, id));

  const human = run(box.project, box.home, ["verify", "--all"]);
  assert.equal(human.status, 4);
  assert.match(human.stderr, /3 of 3 snapshots failed verification/);
  assert.ok(human.stderr.includes("+1 more"), "the aggregate message is bounded");
  assert.ok(human.stderr.includes(unitPaths[0]), "the first offending path is reported");
  assertNoStackTrace(human.stderr);

  const envelope = runJson(box.project, box.home, ["verify", "--all"], 4);
  assert.equal(envelope.error.exitCode, 4);
  assert.ok(envelope.error.message.length <= 512);
  assert.match(envelope.error.message, /^3 of 3 snapshots failed verification: /);
});

test("verify without a snapshot environment is exit 5 with a clean message", (t) => {
  const box = sandbox(t);

  const noSession = run(box.project, box.home, ["verify"]);
  assert.equal(noSession.status, 5);
  assert.match(noSession.stderr, /SESSION_NOT_FOUND/);
  assertNoStackTrace(noSession.stderr);

  const emptyStore = run(box.project, box.home, ["verify", "--all"]);
  assert.equal(emptyStore.status, 5);
  assert.match(emptyStore.stderr, /VERIFY_NO_SNAPSHOTS/);
  assert.match(emptyStore.stderr, /no snapshots are installed/);
  assertNoStackTrace(emptyStore.stderr);

  const emptyJson = runJson(box.project, box.home, ["verify", "--all"], 5);
  assert.equal(emptyJson.error.code, "VERIFY_NO_SNAPSHOTS");
  assert.equal(emptyJson.error.exitCode, 5);

  // A pin whose snapshot was removed is unavailable, not corrupt.
  const id = initProject(box.project, box.home, buildStore(box.home));
  rmSync(snapshotDirectory(box.home, id), { recursive: true, force: true });
  const missing = run(box.project, box.home, ["verify"]);
  assert.equal(missing.status, 5);
  assertNoStackTrace(missing.stderr);

  // An invalid store is unavailable too.
  const storeAsFile = sandbox(t, "nuxt-skills-vd-store-");
  writeFileSync(path.join(storeAsFile.home, "snapshots"), "not a directory");
  const invalid = run(storeAsFile.project, storeAsFile.home, ["verify", "--all"]);
  assert.equal(invalid.status, 5);
  assert.match(invalid.stderr, /SNAPSHOT_STORE_INVALID/);
  assertNoStackTrace(invalid.stderr);
});

test("verify rejects positional arguments and keeps --all command-scoped", (t) => {
  const box = sandbox(t);
  const id = buildStore(box.home);
  for (const argv of [
    ["verify", id],
    ["verify", "extra"],
  ]) {
    const result = run(box.project, box.home, argv);
    assert.equal(result.status, 2, argv.join(" "));
    assert.match(result.stderr, /USAGE_UNEXPECTED_ARGUMENT/);
    const envelope = runJson(box.project, box.home, argv, 2);
    assert.equal(envelope.error.code, "USAGE_UNEXPECTED_ARGUMENT");
  }
  const misplaced = run(box.project, box.home, ["list", "--all"]);
  assert.equal(misplaced.status, 2);
  assert.match(misplaced.stderr, /USAGE_OPTION_NOT_ALLOWED/);
});

/* ------------------------------------------------------------------ */
/* doctor                                                              */
/* ------------------------------------------------------------------ */

test("doctor reports a healthy environment deterministically", (t) => {
  const box = sandbox(t);
  writeDocs(box.project);
  const id = initProject(box.project, box.home, buildStore(box.home));

  const first = run(box.project, box.home, ["doctor"]);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(first.stderr, "");
  const second = run(box.project, box.home, ["doctor"]);
  assert.equal(second.stdout, first.stdout);
  assert.equal(second.stderr, first.stderr);

  const envelope = runJson(box.project, box.home, ["doctor"]);
  assert.equal(envelope.command, "doctor");
  assert.equal("snapshotId" in envelope, false);
  assert.equal(envelope.data.action, "doctor");
  assert.equal(envelope.data.healthy, true);
  assert.deepEqual(envelope.data.problems, []);
  assert.equal(envelope.data.node.version, process.version);
  assert.equal(envelope.data.node.supported, true);
  assert.equal(envelope.data.config.resolved, true);
  assert.equal(envelope.data.config.projectRoot, path.resolve(box.project));
  assert.equal(envelope.data.config.snapshotStore, path.join(box.home, "snapshots"));
  assert.equal(envelope.data.config.configFile, configPath(box.project));
  assert.equal(envelope.data.config.sessionFile, sessionPath(box.project));
  assert.equal(envelope.data.config.configuredSnapshot, id);
  assert.equal(envelope.data.store.snapshotCount, 1);
  assert.equal(envelope.data.store.valid, true);
  assert.equal(envelope.data.session.valid, true);
  assert.equal(envelope.data.session.snapshotId, id);
  assert.deepEqual(envelope.data.snapshot, {
    pinned: id,
    source: "session",
    installed: true,
    verified: true,
    errorCode: null,
    unitPath: null,
  });
  assert.deepEqual(envelope.data.index, {
    persisted: false,
    available: true,
    state: "ready",
    reason: null,
  });
  assert.deepEqual(envelope.data.docs.map((entry) => [entry.name, entry.state]), [
    ["public", "present"],
    ["internal", "present"],
  ]);
  assert.deepEqual(envelope.data.paths.map((entry) => entry.role), [
    "config",
    "session",
    "store",
    "sessionDirectory",
  ]);
  for (const entry of envelope.data.paths) {
    assert.match(entry.mode, /^[0-7]{4}$/, entry.role);
    assert.equal(entry.readable, true, entry.role);
  }
  const serialized = JSON.stringify(envelope);
  assert.doesNotMatch(serialized, /timestamp|hostname|platform|uptime|"pid"/i);
  const repeat = runJson(box.project, box.home, ["doctor"]);
  assert.equal(JSON.stringify(repeat), serialized);
});

test("doctor is read-only: the whole tree, including mtimes, is unchanged", (t) => {
  const box = sandbox(t);
  writeDocs(box.project);
  initProject(box.project, box.home, buildStore(box.home));
  const before = treeState(box.root);

  for (const argv of [["doctor"], ["doctor", "--json"], ["doctor", "--quiet"]]) {
    const result = run(box.project, box.home, argv);
    assert.equal(result.status, 0, argv.join(" "));
  }

  assert.deepEqual(treeState(box.root), before);
});

test("doctor on an empty environment exits 5 with remediation, not a trace", (t) => {
  const box = sandbox(t);
  const human = run(box.project, box.home, ["doctor"]);
  assert.equal(human.status, 5);
  assert.equal(human.stderr, "");
  assert.match(human.stdout, /CONFIG_MISSING/);
  assert.match(human.stdout, /SESSION_MISSING/);
  assert.match(human.stdout, /SNAPSHOT_UNPINNED/);
  assert.match(human.stdout, new RegExp(`fix: cd ${box.project} && nuxt-skills init --force --snapshot`));
  assertNoStackTrace(human.stdout);
  assert.equal(lstatSync(path.join(box.project, ".nuxt-skills"), { throwIfNoEntry: false }), undefined);

  const envelope = runJson(box.project, box.home, ["doctor"], 5);
  assert.equal(envelope.ok, true, "the report is the product, even when unhealthy");
  assert.equal(envelope.data.healthy, false);
  const ids = problemIds(envelope);
  assert.ok(ids.includes("CONFIG_MISSING"));
  assert.ok(ids.includes("SESSION_MISSING"));
  assert.ok(ids.includes("SNAPSHOT_UNPINNED"));
  for (const entry of envelope.data.problems) {
    assert.ok(entry.remediation.length > 0, entry.id);
    assert.ok(human.stdout.includes(entry.id), `human output lacks ${entry.id}`);
    assert.ok(human.stdout.includes(entry.remediation), `human output lacks the fix for ${entry.id}`);
  }
  const configMissing = problem(envelope, "CONFIG_MISSING");
  assert.equal(configMissing.remediation, `cd ${box.project} && nuxt-skills init --force --snapshot <snapshot-id>`);
  assert.equal(configMissing.remediationExecutable, false, "no verified snapshot exists to name");
});

test("doctor reports a missing session with the exact activate remediation", (t) => {
  const box = sandbox(t);
  const id = initProject(box.project, box.home, buildStore(box.home));
  rmSync(sessionPath(box.project));

  const envelope = runJson(box.project, box.home, ["doctor"], 5);
  assert.equal(
    problem(envelope, "SESSION_MISSING").remediation,
    `cd ${box.project} && nuxt-skills snapshot activate ${id}`,
  );
  assert.equal(envelope.data.session.exists, false);
  assert.equal(envelope.data.snapshot.source, "config");
  assert.equal(envelope.data.snapshot.verified, true);
});

test("doctor reports a stale pin as integrity exit 4", (t) => {
  const box = sandbox(t);
  const first = initProject(box.project, box.home, buildStore(box.home));
  const second = buildVariant(box.home, box.root, "doctor-stale");
  const activated = run(box.project, box.home, ["snapshot", "activate", second]);
  assert.equal(activated.status, 0, activated.stderr);

  const envelope = runJson(box.project, box.home, ["doctor"], 4);
  assert.equal(envelope.data.healthy, false);
  const stale = problem(envelope, "SESSION_STALE_PIN");
  assert.ok(stale, "the stale pin is reported");
  assert.equal(stale.remediation, `cd ${box.project} && nuxt-skills init --force --snapshot ${second}`);
  assert.equal(envelope.data.config.configuredSnapshot, first);
  assert.equal(envelope.data.session.snapshotId, second);
  assert.equal(envelope.data.session.valid, false);
  assert.equal(envelope.data.session.errorCode, "SESSION_SNAPSHOT_MISMATCH");
});

test("doctor reports a missing pinned snapshot as exit 5", (t) => {
  const box = sandbox(t);
  const id = initProject(box.project, box.home, buildStore(box.home));
  rmSync(snapshotDirectory(box.home, id), { recursive: true, force: true });

  const envelope = runJson(box.project, box.home, ["doctor"], 5);
  const missing = problem(envelope, "SNAPSHOT_MISSING");
  assert.ok(missing, JSON.stringify(envelope.data.problems));
  assert.match(missing.remediation, /update --bundle/);
  assert.equal(missing.remediationExecutable, false, "the bundle location is not knowable");
  assert.equal(envelope.data.snapshot.installed, false);
  assert.equal(envelope.data.index.state, "unavailable");
});

const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

test(
  "doctor reports wrong permissions with chmod remediation",
  { skip: isRoot ? "permission bits are not enforced for root" : false },
  (t) => {
  const box = sandbox(t);
  initProject(box.project, box.home, buildStore(box.home));
  const session = sessionPath(box.project);
  const store = path.join(box.home, "snapshots");

  chmodSync(session, 0o000);
  try {
    const blocked = runJson(box.project, box.home, ["doctor"], 5);
    const unreadable = problem(blocked, "SESSION_UNREADABLE");
    assert.ok(unreadable, JSON.stringify(blocked.data.problems));
    assert.equal(unreadable.remediation, `chmod 600 ${session}`);
  } finally {
    chmodSync(session, 0o600);
  }

  chmodSync(store, 0o000);
  try {
    const storeBlocked = runJson(box.project, box.home, ["doctor"], 5);
    assert.equal(
      problem(storeBlocked, "STORE_UNREADABLE").remediation,
      `chmod 755 ${store}`,
    );
  } finally {
    chmodSync(store, 0o755);
  }
  },
);

test("doctor reports a symlinked store as an unsupported pin path", (t) => {
  const box = sandbox(t);
  const id = initProject(box.project, box.home, buildStore(box.home));
  const store = path.join(box.home, "snapshots");
  const real = path.join(box.home, "snapshots-real");
  renameSync(store, real);
  symlinkSync(real, store);

  // The store content is listable, but session resolution rejects a
  // symlinked store, so the report names the exact path to replace.
  const envelope = runJson(box.project, box.home, ["doctor"], 4);
  assert.equal(envelope.data.store.exists, true);
  assert.equal(envelope.data.store.readable, true);
  assert.equal(envelope.data.store.snapshotCount, 1);
  const link = problem(envelope, "SESSION_SYMLINK");
  assert.ok(link, JSON.stringify(envelope.data.problems));
  assert.equal(link.remediation, `rm ${store} && cd ${box.project} && nuxt-skills init --force --snapshot ${id}`);
  assert.equal(problem(envelope, "SESSION_INVALID"), undefined);
});

test("doctor reports a store path that is not a directory without a chmod fix", (t) => {
  const box = sandbox(t);
  writeFileSync(path.join(box.home, "snapshots"), "not a directory");
  const envelope = runJson(box.project, box.home, ["doctor"], 5);
  const invalid = problem(envelope, "STORE_INVALID");
  assert.ok(invalid, JSON.stringify(envelope.data.problems));
  assert.match(invalid.remediation, /^mv /);
  assert.equal(problem(envelope, "STORE_UNREADABLE"), undefined);
});

test("doctor reports a configuration path that is not a regular file", (t) => {
  const box = sandbox(t);
  mkdirSync(configPath(box.project));
  const envelope = runJson(box.project, box.home, ["doctor"], 5);
  assert.ok(problem(envelope, "CONFIG_NOT_REGULAR"));
});

test("doctor reports absent docs submodules only in the product checkout", (t) => {
  const box = sandbox(t);
  initProject(box.project, box.home, buildStore(box.home));

  // An end user's project has no docs submodules: nothing is reported.
  const foreignHuman = run(box.project, box.home, ["doctor"]);
  assert.equal(foreignHuman.status, 0, foreignHuman.stdout);
  assert.doesNotMatch(foreignHuman.stdout, /DOCS_/);
  assert.doesNotMatch(foreignHuman.stdout, /^docs:/m);
  const foreign = runJson(box.project, box.home, ["doctor"]);
  assert.equal(foreign.data.healthy, true);
  assert.deepEqual(foreign.data.problems, []);
  assert.deepEqual(foreign.data.docs.map((entry) => entry.state), ["not-applicable", "not-applicable"]);

  // The product checkout owns docs/public and docs/internal.
  writeProductCheckout(box.project);
  const human = run(box.project, box.home, ["doctor"]);
  assert.equal(human.status, 0, human.stdout);
  assert.match(human.stdout, /DOCS_PUBLIC_ABSENT \(warning\)/);
  assert.match(human.stdout, /DOCS_INTERNAL_ABSENT \(warning\)/);
  assert.match(human.stdout, /git submodule update --init docs\/public/);

  const envelope = runJson(box.project, box.home, ["doctor"]);
  assert.equal(envelope.data.healthy, true);
  assert.deepEqual(envelope.data.problems.map((entry) => [entry.id, entry.severity]), [
    ["DOCS_PUBLIC_ABSENT", "warning"],
    ["DOCS_INTERNAL_ABSENT", "warning"],
  ]);
  assert.deepEqual(envelope.data.docs.map((entry) => entry.state), ["absent", "absent"]);
});

test("doctor reports an altered snapshot as exit 4 with an invalid index", (t) => {
  const box = sandbox(t);
  const id = initProject(box.project, box.home, buildStore(box.home));
  const unitPath = corruptUnit(box.home, id);

  const envelope = runJson(box.project, box.home, ["doctor"], 4);
  const invalid = problem(envelope, "SNAPSHOT_INVALID");
  assert.ok(invalid, JSON.stringify(envelope.data.problems));
  assert.ok(invalid.message.includes(unitPath));
  assert.equal(envelope.data.snapshot.verified, false);
  assert.equal(envelope.data.snapshot.unitPath, unitPath);
  assert.deepEqual(envelope.data.index, {
    persisted: false,
    available: false,
    state: "invalid",
    reason: envelope.data.snapshot.errorCode,
  });
});

test("doctor reports an invalid configuration cleanly", (t) => {
  const box = sandbox(t);
  writeFileSync(configPath(box.project), 'snapshot = "not-a-snapshot"\n');
  const result = run(box.project, box.home, ["doctor"]);
  assert.equal(result.status, 5);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /CONFIG_INVALID/);
  assertNoStackTrace(result.stdout);

  const envelope = runJson(box.project, box.home, ["doctor"], 5);
  assert.equal(envelope.data.config.resolved, false);
  assert.equal(envelope.data.config.errorCode, "CONFIG_INVALID_VALUE");
  assert.ok(problem(envelope, "CONFIG_INVALID"));
});

test("doctor's missing-snapshot remediation aligns the config pin and heals the environment", (t) => {
  const box = sandbox(t);
  const first = initProject(box.project, box.home, buildStore(box.home));
  const second = buildVariant(box.home, box.root, "remediation-missing");
  rmSync(snapshotDirectory(box.home, first), { recursive: true, force: true });

  const envelope = runJson(box.project, box.home, ["doctor"], 5);
  const missing = problem(envelope, "SNAPSHOT_MISSING");
  assert.ok(missing, JSON.stringify(envelope.data.problems));
  // snapshot activate would leave the config pin on the broken ID.
  assert.equal(missing.remediation, `cd ${box.project} && nuxt-skills init --force --snapshot ${second}`);

  const ran = runRemediation(box, missing.remediation);
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(run(box.project, box.home, ["doctor"]).status, 0);
  assert.equal(run(box.project, box.home, ["verify"]).status, 0);
});

test("doctor's corrupted-snapshot remediation aligns the config pin and heals the environment", (t) => {
  const box = sandbox(t);
  const first = initProject(box.project, box.home, buildStore(box.home));
  corruptUnit(box.home, first);
  const second = buildVariant(box.home, box.root, "remediation-corrupt");

  const envelope = runJson(box.project, box.home, ["doctor"], 4);
  const invalid = problem(envelope, "SNAPSHOT_INVALID");
  assert.ok(invalid, JSON.stringify(envelope.data.problems));
  assert.equal(invalid.remediation, `cd ${box.project} && nuxt-skills init --force --snapshot ${second}`);

  const ran = runRemediation(box, invalid.remediation);
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(run(box.project, box.home, ["doctor"]).status, 0);
  assert.equal(run(box.project, box.home, ["verify"]).status, 0);
});

test("doctor's remediation uses activate only when no config pin exists", (t) => {
  const box = sandbox(t);
  const first = initProject(box.project, box.home, buildStore(box.home));
  const second = buildVariant(box.home, box.root, "remediation-no-config-pin");
  // Keep a configuration file but drop its snapshot assignment.
  writeFileSync(configPath(box.project), "# no pin here\n");
  rmSync(snapshotDirectory(box.home, first), { recursive: true, force: true });

  const envelope = runJson(box.project, box.home, ["doctor"], 5);
  const missing = problem(envelope, "SNAPSHOT_MISSING");
  assert.ok(missing, JSON.stringify(envelope.data.problems));
  assert.equal(missing.remediation, `cd ${box.project} && nuxt-skills snapshot activate ${second}`);

  const ran = runRemediation(box, missing.remediation);
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(run(box.project, box.home, ["doctor"]).status, 0);
  assert.equal(run(box.project, box.home, ["verify"]).status, 0);
});

test("doctor's invalid-config remediation repairs the document and heals the environment", (t) => {
  const box = sandbox(t);
  const id = buildStore(box.home);
  const config = configPath(box.project);
  writeFileSync(config, 'snapshot = "not-a-snapshot"\n');

  const envelope = runJson(box.project, box.home, ["doctor"], 5);
  const invalid = problem(envelope, "CONFIG_INVALID");
  assert.ok(invalid, JSON.stringify(envelope.data.problems));
  assert.equal(
    invalid.remediation,
    `mv ${config} ${config}.invalid && cd ${box.project} && nuxt-skills init --force --snapshot ${id}`,
  );

  const ran = runRemediation(box, invalid.remediation);
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(run(box.project, box.home, ["doctor"]).status, 0);
  assert.equal(run(box.project, box.home, ["verify"]).status, 0);
});

test("doctor names a verified snapshot when nothing is pinned", (t) => {
  const box = sandbox(t);
  const id = buildStore(box.home);
  const envelope = runJson(box.project, box.home, ["doctor"], 5);
  assert.equal(
    problem(envelope, "CONFIG_MISSING").remediation,
    `cd ${box.project} && nuxt-skills init --force --snapshot ${id}`,
  );
  assert.equal(
    problem(envelope, "SNAPSHOT_UNPINNED").remediation,
    `cd ${box.project} && nuxt-skills init --force --snapshot ${id}`,
  );

  const ran = runRemediation(box, problem(envelope, "CONFIG_MISSING").remediation);
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(run(box.project, box.home, ["doctor"]).status, 0);
});

test("doctor names the probed entry kind in the symlink remediation", (t) => {
  const box = sandbox(t);
  const id = initProject(box.project, box.home, buildStore(box.home));
  const sessionDir = path.join(box.project, ".nuxt-skills");
  const real = path.join(box.project, ".nuxt-skills-real");
  renameSync(sessionDir, real);
  symlinkSync(real, sessionDir);

  const envelope = runJson(box.project, box.home, ["doctor"], 4);
  const link = problem(envelope, "SESSION_SYMLINK");
  assert.ok(link, JSON.stringify(envelope.data.problems));
  assert.equal(
    link.remediation,
    `rm ${sessionDir} && cd ${box.project} && nuxt-skills init --force --snapshot ${id}`,
  );
});

test("doctor rejects positional arguments and --all", (t) => {
  const box = sandbox(t);
  for (const argv of [["doctor", "extra"], ["doctor", "--all"]]) {
    const result = run(box.project, box.home, argv);
    assert.equal(result.status, 2, argv.join(" "));
  }
  assert.match(run(box.project, box.home, ["doctor", "--all"]).stderr, /USAGE_OPTION_NOT_ALLOWED/);
});

/* ------------------------------------------------------------------ */
/* systematic problem table                                            */
/* ------------------------------------------------------------------ */

function runJsonAny(project, home, argv) {
  const result = run(project, home, ["--json", ...argv]);
  assert.equal(result.stderr, "", "JSON mode writes nothing to stderr");
  const envelope = parseJson(result);
  assert.deepEqual(validateEnvelope(envelope), []);
  return { status: result.status, envelope };
}

function runShell(command, cwd) {
  const result = spawnSync("sh", ["-c", command], { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, command + ": " + result.stderr);
  return result;
}

/**
 * Turn the project into a git superproject with docs/<name> registered as a
 * local submodule and then removed from the working tree, so the printed
 * "git submodule update --init" remediation can really run offline.
 */
function prepareDocsSubmodule(box, name) {
  writeFileSync(
    path.join(box.project, "package.json"),
    JSON.stringify({ name: "nuxt-super-skills" }) + "\n",
  );
  const source = path.join(box.root, "docs-source-" + name);
  mkdirSync(source, { recursive: true });
  writeFileSync(path.join(source, "README.md"), "# " + name + "\n");
  runShell("git init -q && git add README.md && git -c user.name=t -c user.email=t@t commit -qm init", source);
  runShell("git init -q", box.project);
  runShell("git config user.name t && git config user.email t@t && git config protocol.file.allow always", box.project);
  runShell(
    "git -c protocol.file.allow=always submodule add -q " + JSON.stringify(source) + " docs/" + name,
    box.project,
  );
  runShell("git add .gitmodules docs/" + name + " && git commit -qm docs", box.project);
  runShell("git submodule deinit -f docs/" + name, box.project);
  rmSync(path.join(box.project, "docs", name), { recursive: true, force: true });
}

function healthyProject(box) {
  return initProject(box.project, box.home, buildStore(box.home));
}

const cases = [];
function problemCase(entry) {
  cases.push(entry);
}

problemCase({
  id: "NODE_UNSUPPORTED",
  kind: "not-constructible",
  why: "the Node version of the runner cannot be changed from a subprocess test",
});

problemCase({
  id: "CONFIG_UNREADABLE",
  requiresNonRoot: true,
  setup(box) {
    healthyProject(box);
    chmodSync(configPath(box.project), 0o000);
    return () => chmodSync(configPath(box.project), 0o644);
  },
});

problemCase({
  id: "CONFIG_SYMLINK",
  setup(box) {
    const id = healthyProject(box);
    const real = path.join(box.root, "config-real.toml");
    renameSync(configPath(box.project), real);
    symlinkSync(real, configPath(box.project));
    box.id = id;
  },
});

problemCase({
  id: "CONFIG_NOT_REGULAR",
  setup(box) {
    healthyProject(box);
    rmSync(configPath(box.project));
    mkdirSync(configPath(box.project));
    return () => rmSync(path.join(box.project, "nuxt-skills.toml.invalid"), { recursive: true, force: true });
  },
});

problemCase({
  id: "CONFIG_NOT_FOUND",
  args(box) {
    return ["--config", path.join(box.project, "missing.toml")];
  },
  setup(box) {
    buildStore(box.home);
  },
});

problemCase({
  id: "CONFIG_INVALID",
  setup(box) {
    buildStore(box.home);
    writeFileSync(configPath(box.project), 'snapshot = "not-a-snapshot"\n');
  },
});

problemCase({
  id: "CONFIG_MISSING",
  setup(box) {
    healthyProject(box);
    rmSync(configPath(box.project));
  },
});

problemCase({
  id: "CONFIG_FILE_ABSENT",
  args(box) {
    return ["--snapshot", box.id];
  },
  setup(box) {
    box.id = healthyProject(box);
    rmSync(configPath(box.project));
    return () => {};
  },
});

problemCase({
  id: "CONFIG_READ_ONLY",
  requiresNonRoot: true,
  setup(box) {
    healthyProject(box);
    chmodSync(configPath(box.project), 0o444);
    return () => chmodSync(configPath(box.project), 0o644);
  },
});

problemCase({
  id: "STORE_MISSING",
  kind: "placeholder",
  why: "no bundle location is knowable, so update --bundle keeps its placeholder",
});

problemCase({
  id: "STORE_INVALID",
  kind: "placeholder",
  why: "no bundle location is knowable, so update --bundle keeps its placeholder",
  setup(box) {
    writeFileSync(path.join(box.home, "snapshots"), "not a directory");
  },
});

problemCase({
  id: "STORE_UNREADABLE",
  requiresNonRoot: true,
  setup(box) {
    healthyProject(box);
    chmodSync(path.join(box.home, "snapshots"), 0o000);
    return () => chmodSync(path.join(box.home, "snapshots"), 0o755);
  },
});

problemCase({
  id: "STORE_READ_ONLY",
  requiresNonRoot: true,
  setup(box) {
    healthyProject(box);
    chmodSync(path.join(box.home, "snapshots"), 0o555);
    return () => chmodSync(path.join(box.home, "snapshots"), 0o755);
  },
});

problemCase({
  id: "SESSION_MISSING",
  setup(box) {
    healthyProject(box);
    rmSync(sessionPath(box.project));
  },
});

problemCase({
  id: "SESSION_UNREADABLE",
  requiresNonRoot: true,
  setup(box) {
    healthyProject(box);
    chmodSync(sessionPath(box.project), 0o000);
    return () => chmodSync(sessionPath(box.project), 0o600);
  },
});

problemCase({
  id: "SESSION_SYMLINK",
  setup(box) {
    healthyProject(box);
    const directory = path.join(box.project, ".nuxt-skills");
    renameSync(directory, path.join(box.project, ".nuxt-skills-real"));
    symlinkSync(path.join(box.project, ".nuxt-skills-real"), directory);
  },
});

problemCase({
  id: "SESSION_STALE_PIN",
  setup(box) {
    healthyProject(box);
    const second = buildVariant(box.home, box.root, "table-stale");
    const activated = run(box.project, box.home, ["snapshot", "activate", second]);
    assert.equal(activated.status, 0, activated.stderr);
    box.id = second;
  },
});

problemCase({
  id: "SESSION_INVALID",
  setup(box) {
    healthyProject(box);
    writeFileSync(sessionPath(box.project), "{not json\n");
  },
});

problemCase({
  id: "SESSION_DIR_READ_ONLY",
  requiresNonRoot: true,
  setup(box) {
    healthyProject(box);
    const directory = path.join(box.project, ".nuxt-skills");
    chmodSync(directory, 0o555);
    return () => chmodSync(directory, 0o700);
  },
});

problemCase({
  id: "SNAPSHOT_UNPINNED",
  setup(box) {
    buildStore(box.home);
    writeFileSync(configPath(box.project), "# no pin here\n");
  },
});

problemCase({
  id: "SNAPSHOT_MISSING",
  setup(box) {
    const first = healthyProject(box);
    buildVariant(box.home, box.root, "table-missing");
    rmSync(snapshotDirectory(box.home, first), { recursive: true, force: true });
  },
});

problemCase({
  id: "SNAPSHOT_INVALID",
  setup(box) {
    const first = healthyProject(box);
    corruptUnit(box.home, first);
    buildVariant(box.home, box.root, "table-invalid");
  },
});

problemCase({
  id: "DOCS_PUBLIC_ABSENT",
  setup(box) {
    healthyProject(box);
    prepareDocsSubmodule(box, "public");
  },
});

problemCase({
  id: "DOCS_PUBLIC_INVALID",
  setup(box) {
    healthyProject(box);
    prepareDocsSubmodule(box, "public");
    mkdirSync(path.join(box.project, "docs"), { recursive: true });
    writeFileSync(path.join(box.project, "docs", "public"), "not a directory\n");
    return () => rmSync(path.join(box.project, "docs", "public.invalid"), { force: true });
  },
});

problemCase({
  id: "DOCS_INTERNAL_ABSENT",
  setup(box) {
    healthyProject(box);
    prepareDocsSubmodule(box, "internal");
  },
});

problemCase({
  id: "DOCS_INTERNAL_INVALID",
  setup(box) {
    healthyProject(box);
    prepareDocsSubmodule(box, "internal");
    mkdirSync(path.join(box.project, "docs"), { recursive: true });
    writeFileSync(path.join(box.project, "docs", "internal"), "not a directory\n");
    return () => rmSync(path.join(box.project, "docs", "internal.invalid"), { force: true });
  },
});

test("the doctor problem table covers every emittable ID", () => {
  assert.deepEqual(
    cases.map((entry) => entry.id).sort(),
    [...DOCTOR_PROBLEM_IDS].sort(),
  );
});

for (const entry of cases) {
  test("doctor problem " + entry.id, (t) => {
    if (entry.kind === "not-constructible") {
      assert.ok(entry.why, entry.id + " must document why it cannot be constructed");
      return;
    }
    if (entry.requiresNonRoot && isRoot) {
      t.skip("permission bits are not enforced for root");
      return;
    }
    const box = sandbox(t);
    const returned = entry.setup === undefined ? undefined : entry.setup(box);
    const cleanup = typeof returned === "function" ? returned : () => {};
    try {
      const args = entry.args === undefined ? [] : entry.args(box);
      const before = runJsonAny(box.project, box.home, ["doctor", ...args]);
      const found = problem(before.envelope, entry.id);
      assert.ok(
        found,
        entry.id + " not reported: " + JSON.stringify(problemIds(before.envelope)),
      );
      const expectedExecutable = entry.kind !== "placeholder";
      assert.equal(found.remediationExecutable, expectedExecutable, entry.id);
      if (entry.kind === "placeholder") {
        assert.ok(entry.why, entry.id + " must document why the remediation is not executable");
        return;
      }
      const ran = runRemediation(box, found.remediation);
      assert.equal(
        ran.status,
        0,
        entry.id + " remediation failed: " + found.remediation + " -> " + (ran.stderr || ran.stdout),
      );
      const after = runJsonAny(box.project, box.home, ["doctor", ...args]);
      assert.equal(after.status, 0, entry.id + " still exits " + after.status);
      assert.equal(
        problemIds(after.envelope).includes(entry.id),
        false,
        entry.id + " is still reported",
      );
    } finally {
      cleanup();
    }
  });
}


test("doctor reports dangling session symlinks as integrity 4 with a runnable action", (t) => {
  const box = sandbox(t);
  const id = initProject(box.project, box.home, buildStore(box.home));

  // A: dangling session.json symlink.
  const session = sessionPath(box.project);
  rmSync(session);
  symlinkSync(path.join(box.root, "nowhere.json"), session);
  const first = runJson(box.project, box.home, ["doctor"], 4);
  const firstProblem = problem(first, "SESSION_SYMLINK");
  assert.ok(firstProblem, JSON.stringify(first.data.problems));
  assert.equal(
    firstProblem.remediation,
    "rm " + session + " && cd " + box.project + " && nuxt-skills init --force --snapshot " + id,
  );
  assert.equal(firstProblem.remediationExecutable, true);
  assert.equal(problem(first, "SESSION_UNREADABLE"), undefined);
  const ranFirst = runRemediation(box, firstProblem.remediation);
  assert.equal(ranFirst.status, 0, ranFirst.stderr);
  assert.equal(run(box.project, box.home, ["doctor"]).status, 0);

  // B: dangling .nuxt-skills directory symlink.
  const directory = path.join(box.project, ".nuxt-skills");
  rmSync(directory, { recursive: true, force: true });
  symlinkSync(path.join(box.root, "nowhere-dir"), directory);
  const second = runJson(box.project, box.home, ["doctor"], 4);
  const secondProblem = problem(second, "SESSION_SYMLINK");
  assert.ok(secondProblem, JSON.stringify(second.data.problems));
  assert.equal(
    secondProblem.remediation,
    "rm " + directory + " && cd " + box.project + " && nuxt-skills init --force --snapshot " + id,
  );
  assert.equal(problem(second, "SESSION_MISSING"), undefined);
  const ranSecond = runRemediation(box, secondProblem.remediation);
  assert.equal(ranSecond.status, 0, ranSecond.stderr);
  assert.equal(run(box.project, box.home, ["doctor"]).status, 0);
});

test("doctor's stale-pin remediation names a verified pin when the session pin is missing", (t) => {
  const box = sandbox(t);
  const first = initProject(box.project, box.home, buildStore(box.home));
  const second = buildVariant(box.home, box.root, "stale-missing");
  const activated = run(box.project, box.home, ["snapshot", "activate", second]);
  assert.equal(activated.status, 0, activated.stderr);
  rmSync(snapshotDirectory(box.home, second), { recursive: true, force: true });

  const envelope = runJson(box.project, box.home, ["doctor"], 4);
  const stale = problem(envelope, "SESSION_STALE_PIN");
  assert.ok(stale, JSON.stringify(envelope.data.problems));
  assert.equal(stale.remediation, "cd " + box.project + " && nuxt-skills init --force --snapshot " + first);

  const ran = runRemediation(box, stale.remediation);
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(run(box.project, box.home, ["doctor"]).status, 0);
  assert.equal(run(box.project, box.home, ["verify"]).status, 0);
});


test("doctor's invalid-config hint honors a custom store from the user config", (t) => {
  const box = sandbox(t);
  const id = buildSnapshot({
    corpusRoot: CORPUS_ROOT,
    storeDir: path.join(box.home, "custom-store"),
  }).id;
  writeFileSync(path.join(box.home, "config.toml"), 'store = "custom-store"\n');
  const config = configPath(box.project);
  writeFileSync(config, 'snapshot = "not-a-snapshot"\n');

  const envelope = runJson(box.project, box.home, ["doctor"], 5);
  const invalid = problem(envelope, "CONFIG_INVALID");
  assert.ok(invalid, JSON.stringify(envelope.data.problems));
  assert.equal(
    invalid.remediation,
    "mv " + config + " " + config + ".invalid && cd " + box.project + " && nuxt-skills init --force --snapshot " + id,
  );

  const ran = runRemediation(box, invalid.remediation);
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(run(box.project, box.home, ["doctor"]).status, 0);
  assert.equal(run(box.project, box.home, ["verify"]).status, 0);
});
