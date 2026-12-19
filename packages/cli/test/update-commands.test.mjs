import test from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import {
  closeSync,
  cpSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  SNAPSHOT_LIMITS,
  buildSnapshot,
  canonicalJson,
  readSnapshotManifest,
  verifySnapshot,
} from "@nuxt-skills/core";
import { cliRoot, parseJson, repoRoot, runBinary } from "../test-support/cli.mjs";
import { validateEnvelope } from "../dist/index.js";

const CORPUS_ROOT = path.join(repoRoot, "packages/core/test/fixtures/corpus");
const READER = path.join(cliRoot, "test-support", "long-reader.mjs");
const DOCUMENT = "references/nuxt-routing/pages.md";
const UNIT = "content/references/nuxt-routing/pages.md";

/* ------------------------------------------------------------------ */
/* Fixtures and assertions                                             */
/* ------------------------------------------------------------------ */

function sandbox(t, prefix = "nuxt-skills-update-") {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  mkdirSync(home);
  mkdirSync(project);
  return { root, home, project };
}

function envFor(home) {
  return { HOME: home, NUXT_SKILLS_HOME: home, NUXT_SKILLS_SNAPSHOT: "", NUXT_SKILLS_CONTENT_DIR: "" };
}

function run(project, home, argv) {
  return runBinary(argv, { cwd: project, env: envFor(home) });
}

function runWith(project, home, argv, extraEnv) {
  return runBinary(argv, { cwd: project, env: { ...envFor(home), ...extraEnv } });
}

function runJson(project, home, argv, status = 0) {
  const result = run(project, home, ["--json", ...argv]);
  assert.equal(result.status, status, result.stderr || result.stdout);
  assert.equal(result.stderr, "", "JSON mode writes nothing to stderr");
  const envelope = parseJson(result);
  assert.deepEqual(validateEnvelope(envelope), []);
  return envelope;
}

function snapshotDirectory(home, id) {
  return path.join(home, "snapshots", id.replace(/^sha256:/, "sha256-"));
}

/** Build the fixture corpus into the home store and return its snapshot ID. */
function buildStore(home, corpusRoot = CORPUS_ROOT) {
  return buildSnapshot({ corpusRoot, storeDir: path.join(home, "snapshots") }).id;
}

/** Copy the fixture corpus, change one reference, return the variant root. */
function corpusVariant(root, label) {
  const corpus = path.join(root, `corpus-${label}`);
  cpSync(CORPUS_ROOT, corpus, { recursive: true });
  writeFileSync(
    path.join(corpus, "references", "nuxt-routing", "pages.md"),
    readFileSync(path.join(corpus, "references", "nuxt-routing", "pages.md"), "utf8") +
      `\nvariantmarker ${label}\n`,
  );
  return corpus;
}

/**
 * Build a snapshot through the public core API in a store of its own and copy
 * the resulting snapshot directory as a bundle, so installing it is the first
 * time the project store sees that ID.
 */
function bundleFrom(root, label, corpusRoot = CORPUS_ROOT) {
  const store = path.join(root, `bundle-store-${label}`);
  const id = buildSnapshot({ corpusRoot, storeDir: store }).id;
  const bundle = path.join(root, `bundle-${label}`);
  cpSync(path.join(store, id.replace(/^sha256:/, "sha256-")), bundle, { recursive: true });
  return { id, bundle };
}

function copyBundle(source, root, label) {
  const target = path.join(root, `corrupt-${label}`);
  cpSync(source, target, { recursive: true });
  return target;
}

function firstTextUnit(directory) {
  const manifest = readSnapshotManifest(directory);
  const unit = manifest.units.find((candidate) => candidate.text && candidate.kind === "skill");
  assert.ok(unit, "the fixture has a text skill unit");
  return { relative: unit.path, absolute: path.join(directory, ...unit.path.split("/")) };
}

function publishedEntries(home) {
  const store = path.join(home, "snapshots");
  if (!existsSync(store)) return [];
  return readdirSync(store).filter((name) => name !== ".staging").sort();
}

function stagingEntries(home) {
  const staging = path.join(home, "snapshots", ".staging");
  return existsSync(staging) ? readdirSync(staging).sort() : [];
}

function sessionPath(project) {
  return path.join(project, ".nuxt-skills", "session.json");
}

function configPath(project) {
  return path.join(project, "nuxt-skills.toml");
}

function readSession(project) {
  return JSON.parse(readFileSync(sessionPath(project), "utf8"));
}

function fileState(target) {
  const stats = statSync(target, { bigint: true });
  return { bytes: readFileSync(target), mtimeNs: stats.mtimeNs, size: stats.size };
}

function assertUnchanged(target, before) {
  const after = fileState(target);
  assert.deepEqual(after.bytes, before.bytes, `${target} bytes changed`);
  assert.equal(after.mtimeNs, before.mtimeNs, `${target} mtime changed`);
  assert.equal(after.size, before.size, `${target} size changed`);
}

function assertRepeatable(project, home, argv) {
  const first = run(project, home, argv);
  const second = run(project, home, argv);
  assert.equal(first.status, second.status, argv.join(" "));
  assert.equal(first.stdout, second.stdout, argv.join(" "));
  assert.equal(first.stderr, second.stderr, argv.join(" "));
  return first;
}

/* ------------------------------------------------------------------ */
/* update                                                              */
/* ------------------------------------------------------------------ */

test("update installs a verified bundle without activating, then --activate pins it", (t) => {
  const box = sandbox(t);
  const first = buildStore(box.home);
  const second = bundleFrom(box.root, "second", corpusVariant(box.root, "second"));
  assert.equal(run(box.project, box.home, ["snapshot", "activate", first]).status, 0);
  const before = fileState(sessionPath(box.project));

  const human = run(box.project, box.home, ["update", "--bundle", second.bundle]);
  assert.equal(human.status, 0, human.stderr);
  assert.equal(human.stderr, "");
  assert.equal(
    human.stdout,
    `installed ${second.id} (created)\nsession unchanged (pass --activate to pin it)\n`,
  );
  assertUnchanged(sessionPath(box.project), before);
  assert.equal(
    verifySnapshot({ directory: snapshotDirectory(box.home, second.id), expectedId: second.id }).id,
    second.id,
  );
  assert.deepEqual(
    readFileSync(path.join(snapshotDirectory(box.home, second.id), "meta.json")),
    readFileSync(path.join(second.bundle, "meta.json")),
    "the bundle metadata is preserved",
  );

  const again = runJson(box.project, box.home, ["update", "--bundle", second.bundle]);
  assert.equal(again.command, "update");
  assert.equal(again.snapshotId, second.id);
  assert.deepEqual(Object.keys(again.data), [
    "action",
    "snapshotId",
    "created",
    "activated",
    "previousSnapshotId",
    "sessionFile",
  ]);
  assert.equal(again.data.action, "update");
  assert.equal(again.data.created, false);
  assert.equal(again.data.activated, false);
  assert.equal(again.data.previousSnapshotId, null);
  assert.equal(again.data.sessionFile, null);
  assertUnchanged(sessionPath(box.project), before);

  const activated = runJson(box.project, box.home, ["update", "--bundle", second.bundle, "--activate"]);
  assert.equal(activated.data.activated, true);
  assert.equal(activated.data.previousSnapshotId, first);
  assert.equal(activated.data.sessionFile, sessionPath(box.project).split(path.sep).join("/"));
  assert.equal(readSession(box.project).snapshotId, second.id);
  const pinned = run(box.project, box.home, ["get", DOCUMENT]);
  assert.equal(pinned.status, 0, pinned.stderr);
  assert.match(pinned.stdout, /variantmarker second/);

  const repeated = runJson(box.project, box.home, ["update", "--bundle", second.bundle, "--activate"]);
  assert.equal(repeated.data.previousSnapshotId, second.id);
  assert.equal(repeated.data.created, false);

  const repeatedHuman = run(box.project, box.home, ["update", "--bundle", second.bundle, "--activate"]);
  assert.equal(repeatedHuman.status, 0, repeatedHuman.stderr);
  assert.equal(
    repeatedHuman.stdout,
    `installed ${second.id} (already installed)\nactivated ${second.id}\n  session: ${sessionPath(box.project).split(path.sep).join("/")}\n  previous: ${second.id}\n`,
  );
});

test("update --activate creates the session and a stale config pin fails closed", (t) => {
  const box = sandbox(t);
  const first = buildStore(box.home);
  const second = bundleFrom(box.root, "pin", corpusVariant(box.root, "pin"));

  const created = runJson(box.project, box.home, ["update", "--bundle", second.bundle, "--activate"]);
  assert.equal(created.data.previousSnapshotId, null);
  assert.equal(readSession(box.project).snapshotId, second.id);
  assert.equal(existsSync(configPath(box.project)), false, "update never writes the configuration");

  // init pins the configuration to the old ID. update --activate succeeds
  // because the session is authoritative, and later reads fail closed until
  // the configuration is updated (the documented limitation shared with
  // snapshot activate).
  rmSync(path.join(box.project, ".nuxt-skills"), { recursive: true });
  assert.equal(run(box.project, box.home, ["init", "--snapshot", first]).status, 0);
  const updated = runJson(box.project, box.home, ["update", "--bundle", second.bundle, "--activate"]);
  assert.equal(updated.data.previousSnapshotId, first);
  const refused = runJson(box.project, box.home, ["list"], 4);
  assert.equal(refused.error.code, "SESSION_SNAPSHOT_MISMATCH");
  assert.equal(refused.error.exitCode, 4);
  assert.equal(runJson(box.project, box.home, ["--snapshot", second.id, "list"]).snapshotId, second.id);
});

test("update refuses every corrupt bundle shape with exit 4 and touches nothing", (t) => {
  const box = sandbox(t);
  const first = buildStore(box.home);
  const good = bundleFrom(box.root, "good", corpusVariant(box.root, "good"));
  assert.equal(run(box.project, box.home, ["snapshot", "activate", first]).status, 0);
  const sessionBefore = fileState(sessionPath(box.project));
  const storeBefore = publishedEntries(box.home);
  const otherManifest = readFileSync(path.join(snapshotDirectory(box.home, first), "manifest.json"));

  const corruptions = [
    ["manifest-missing", (directory) => unlinkSync(path.join(directory, "manifest.json"))],
    [
      "manifest-not-canonical",
      (directory) => {
        const manifest = JSON.parse(readFileSync(path.join(directory, "manifest.json"), "utf8"));
        writeFileSync(path.join(directory, "manifest.json"), JSON.stringify(manifest, null, 2));
      },
    ],
    [
      "manifest-swapped",
      (directory) => writeFileSync(path.join(directory, "manifest.json"), otherManifest),
    ],
    [
      "manifest-traversal",
      (directory) => {
        const manifest = JSON.parse(readFileSync(path.join(directory, "manifest.json"), "utf8"));
        manifest.units[0].path = "../escape";
        writeFileSync(path.join(directory, "manifest.json"), canonicalJson(manifest));
      },
    ],
    [
      "unit-altered",
      (directory) => {
        const unit = firstTextUnit(directory);
        const bytes = readFileSync(unit.absolute);
        bytes[bytes.length - 1] ^= 1;
        writeFileSync(unit.absolute, bytes);
      },
    ],
    ["unit-missing", (directory) => unlinkSync(firstTextUnit(directory).absolute)],
    ["unit-extra", (directory) => writeFileSync(path.join(directory, "extra.txt"), "junk\n")],
    ["directory-extra", (directory) => mkdirSync(path.join(directory, "junk"))],
    [
      "unit-symlink",
      (directory) => {
        const unit = firstTextUnit(directory);
        unlinkSync(unit.absolute);
        symlinkSync("/etc/passwd", unit.absolute);
      },
    ],
    [
      "unit-fifo",
      (directory) => {
        const unit = firstTextUnit(directory);
        unlinkSync(unit.absolute);
        execFileSync("mkfifo", [unit.absolute]);
      },
    ],
    [
      "unit-oversized",
      (directory) => {
        const unit = firstTextUnit(directory);
        const descriptor = openSync(unit.absolute, "r+");
        try {
          ftruncateSync(descriptor, SNAPSHOT_LIMITS.maxUnitBytes + 1);
        } finally {
          closeSync(descriptor);
        }
      },
    ],
    [
      "meta-invalid",
      (directory) => writeFileSync(path.join(directory, "meta.json"), '{"schemaVersion":1}\n'),
    ],
  ].filter(([label]) => label !== "unit-fifo" || process.platform !== "win32");
  // Windows has no FIFOs; every other corrupt shape still runs there.

  for (const [label, mutate] of corruptions) {
    const directory = copyBundle(good.bundle, box.root, label);
    mutate(directory);
    const envelope = runJson(box.project, box.home, ["update", "--bundle", directory, "--activate"], 4);
    assert.equal(envelope.command, "update", label);
    assert.equal(envelope.error.exitCode, 4, label);
    assert.match(envelope.error.code, /^(SNAPSHOT_|USAGE_)/, `${label}: ${envelope.error.code}`);
    assertUnchanged(sessionPath(box.project), sessionBefore);
    assert.deepEqual(publishedEntries(box.home), storeBefore, label);
    assert.deepEqual(stagingEntries(box.home), [], label);
  }

  // The untouched bundle still installs afterwards.
  assert.equal(run(box.project, box.home, ["update", "--bundle", good.bundle]).status, 0);
});

test("update installs the bundled content when --bundle is omitted", (t) => {
  const box = sandbox(t);
  const bundled = bundleFrom(box.root, "bundled");
  const first = runWith(box.project, box.home, ["--json", "update", "--activate"], {
    NUXT_SKILLS_CONTENT_DIR: bundled.bundle,
  });
  assert.equal(first.status, 0, first.stderr);
  const envelope = parseJson(first);
  assert.equal(envelope.snapshotId, bundled.id);
  assert.equal(envelope.data.created, true);
  assert.equal(envelope.data.activated, true);
  const second = runWith(box.project, box.home, ["--json", "update"], { NUXT_SKILLS_CONTENT_DIR: bundled.bundle });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(parseJson(second).data.created, false, "an installed snapshot is reused");
  assert.ok(existsSync(snapshotDirectory(box.home, bundled.id)));
});

test("update classifies missing, invalid and conflicting arguments as 2 or 3", (t) => {
  const box = sandbox(t);
  const good = bundleFrom(box.root, "args");

  const missing = runJson(box.project, box.home, ["update", "--bundle", path.join(box.root, "absent")], 3);
  assert.equal(missing.error.code, "NOT_FOUND_BUNDLE");
  assert.equal(missing.error.exitCode, 3);

  const plain = path.join(box.root, "plain.txt");
  writeFileSync(plain, "not a bundle\n");
  const notDirectory = runJson(box.project, box.home, ["update", "--bundle", plain], 2);
  assert.equal(notDirectory.error.code, "USAGE_BUNDLE_INVALID");

  const noBundle = runJson(box.project, box.home, ["update"], 2);
  assert.equal(noBundle.error.code, "USAGE_BUNDLE_REQUIRED");

  const conflict = runJson(
    box.project,
    box.home,
    ["update", "--bundle", good.bundle, "--snapshot", `sha256:${"0".repeat(64)}`],
    2,
  );
  assert.equal(conflict.error.code, "USAGE_SNAPSHOT_CONFLICT");
  assert.deepEqual(publishedEntries(box.home), [], "a rejected update writes nothing");

  const agreeing = runJson(box.project, box.home, ["update", "--bundle", good.bundle, "--snapshot", good.id]);
  assert.equal(agreeing.snapshotId, good.id);

  const extra = runJson(box.project, box.home, ["update", "extra"], 2);
  assert.equal(extra.error.code, "USAGE_UNEXPECTED_ARGUMENT");

  const misplacedActivate = runJson(box.project, box.home, ["list", "--activate"], 2);
  assert.equal(misplacedActivate.error.code, "USAGE_OPTION_NOT_ALLOWED");
  const misplacedBundle = runJson(box.project, box.home, ["list", "--bundle", good.bundle], 2);
  assert.equal(misplacedBundle.error.code, "USAGE_OPTION_NOT_ALLOWED");
});

test("update never overwrites an existing invalid snapshot in the store", (t) => {
  const box = sandbox(t);
  const first = buildStore(box.home);
  const good = bundleFrom(box.root, "existing", corpusVariant(box.root, "existing"));
  assert.equal(run(box.project, box.home, ["snapshot", "activate", first]).status, 0);
  assert.equal(run(box.project, box.home, ["update", "--bundle", good.bundle]).status, 0);
  const sessionBefore = fileState(sessionPath(box.project));
  const storeBefore = publishedEntries(box.home);

  const installed = snapshotDirectory(box.home, good.id);
  const manifest = readSnapshotManifest(installed);
  const unit = manifest.units.find((candidate) => candidate.text && candidate.kind === "skill");
  assert.ok(unit);
  const absolute = path.join(installed, ...unit.path.split("/"));
  writeFileSync(absolute, "tampered\n");
  const tampered = fileState(absolute);
  const manifestBefore = fileState(path.join(installed, "manifest.json"));

  const envelope = runJson(box.project, box.home, ["update", "--bundle", good.bundle, "--activate"], 4);
  assert.equal(envelope.error.code, "SNAPSHOT_EXISTS_INVALID");
  assert.equal(envelope.error.exitCode, 4);
  assertUnchanged(sessionPath(box.project), sessionBefore);
  assertUnchanged(absolute, tampered);
  assertUnchanged(path.join(installed, "manifest.json"), manifestBefore);
  assert.deepEqual(publishedEntries(box.home), storeBefore);
  assert.deepEqual(stagingEntries(box.home), []);
});

test("rollback through snapshot activate restores the previous snapshot end to end", (t) => {
  const box = sandbox(t);
  const first = buildStore(box.home);
  const second = bundleFrom(box.root, "rollback", corpusVariant(box.root, "rollback"));
  assert.equal(run(box.project, box.home, ["snapshot", "activate", first]).status, 0);

  const update = runJson(box.project, box.home, ["update", "--bundle", second.bundle, "--activate"]);
  assert.equal(update.data.previousSnapshotId, first);
  assert.match(run(box.project, box.home, ["get", DOCUMENT]).stdout, /variantmarker rollback/);

  const rollback = runJson(
    box.project,
    box.home,
    ["snapshot", "activate", String(update.data.previousSnapshotId)],
  );
  assert.equal(rollback.data.snapshotId, first);
  assert.equal(rollback.data.previousSnapshotId, second.id);
  const old = run(box.project, box.home, ["get", DOCUMENT]);
  assert.equal(old.status, 0, old.stderr);
  assert.doesNotMatch(old.stdout, /variantmarker/);

  assert.equal(
    runJson(box.project, box.home, ["snapshot", "activate", second.id]).data.snapshotId,
    second.id,
  );
  assert.match(run(box.project, box.home, ["get", DOCUMENT]).stdout, /variantmarker rollback/);
});

/* ------------------------------------------------------------------ */
/* Process-scoped pinning                                              */
/* ------------------------------------------------------------------ */

function lineReader(stream) {
  let buffer = "";
  const pending = [];
  const waiters = [];
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      const waiter = waiters.shift();
      if (waiter === undefined) pending.push(line);
      else waiter(line);
    }
  });
  return () => {
    if (pending.length > 0) return Promise.resolve(pending.shift());
    return new Promise((resolve) => waiters.push(resolve));
  };
}

function startReader(project, home, unit) {
  const child = spawn(process.execPath, [READER], {
    cwd: repoRoot,
    env: {
      ...process.env,
      ...envFor(home),
      NUXT_SKILLS_PROJECT: project,
      NUXT_SKILLS_READ_UNIT: unit,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  return {
    child,
    nextLine: lineReader(child.stdout),
    stderr: () => stderr,
    exited: once(child, "exit"),
  };
}

test(
  "a running process keeps reading its pinned snapshot while update activates another",
  { timeout: 60_000 },
  async (t) => {
    const box = sandbox(t);
    const first = buildStore(box.home);
    const second = bundleFrom(box.root, "reader", corpusVariant(box.root, "reader"));
    assert.equal(run(box.project, box.home, ["snapshot", "activate", first]).status, 0);

    const reader = startReader(box.project, box.home, UNIT);
    t.after(() => {
      if (reader.child.exitCode === null) reader.child.kill("SIGKILL");
    });
    const ready = JSON.parse(await reader.nextLine());
    assert.deepEqual(ready, { phase: "ready", snapshotId: first });

    // Another process installs and activates a different snapshot while the
    // reader is waiting with its own pin already loaded.
    const update = runJson(box.project, box.home, ["update", "--bundle", second.bundle, "--activate"]);
    assert.equal(update.data.snapshotId, second.id);
    assert.equal(readSession(box.project).snapshotId, second.id);

    reader.child.stdin.write("go\n");
    const result = JSON.parse(await reader.nextLine());
    assert.equal(reader.stderr(), "");
    assert.equal(result.phase, "result");
    assert.equal(result.snapshotId, first, "the running process keeps its loaded pin");
    assert.doesNotMatch(result.text, /variantmarker reader/);
    await reader.exited;

    const fresh = run(box.project, box.home, ["get", DOCUMENT]);
    assert.equal(fresh.status, 0, fresh.stderr);
    assert.match(fresh.stdout, /variantmarker reader/, "a new process reads the new pin");
  },
);

/* ------------------------------------------------------------------ */
/* Determinism                                                         */
/* ------------------------------------------------------------------ */

test("update output is deterministic and repeatable", (t) => {
  const box = sandbox(t);
  const bundle = bundleFrom(box.root, "repeat");
  assert.equal(run(box.project, box.home, ["update", "--bundle", bundle.bundle]).status, 0);
  assertRepeatable(box.project, box.home, ["update", "--bundle", bundle.bundle]);
  assertRepeatable(box.project, box.home, ["update", "--bundle", bundle.bundle, "--json"]);
  assert.equal(run(box.project, box.home, ["update", "--bundle", bundle.bundle, "--activate"]).status, 0);
  assertRepeatable(box.project, box.home, ["update", "--bundle", bundle.bundle, "--activate"]);
  assertRepeatable(box.project, box.home, ["update", "--bundle", bundle.bundle, "--activate", "--json"]);
});
