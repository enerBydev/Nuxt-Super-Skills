import test from "node:test";
import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildSnapshot,
  loadSession,
  parseSourceCitation,
  readSnapshotManifest,
  resolveConfig,
  verifySnapshot,
} from "@nuxt-skills/core";
import { runBinary, parseJson, repoRoot } from "../test-support/cli.mjs";
import { loadSnapshotRegistry, validateEnvelope } from "../dist/index.js";

const CORPUS_ROOT = path.join(repoRoot, "packages/core/test/fixtures/corpus");

function sandbox(t, prefix = "nuxt-skills-ss-") {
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

function buildVariant(home, root, label) {
  const corpus = path.join(root, `corpus-${label}`);
  cpSync(CORPUS_ROOT, corpus, { recursive: true });
  writeFileSync(
    path.join(corpus, "references", "nuxt-routing", "pages.md"),
    readFileSync(path.join(corpus, "references", "nuxt-routing", "pages.md"), "utf8") +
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

function corruptUnit(home, id) {
  const directory = snapshotDirectory(home, id);
  const manifest = readSnapshotManifest(directory);
  const unit = manifest.units.find((candidate) => candidate.text);
  assert.ok(unit, "the fixture has at least one text unit");
  writeFileSync(path.join(directory, ...unit.path.split("/")), "corrupted\n");
  return unit.path;
}

/* ------------------------------------------------------------------ */
/* source                                                              */
/* ------------------------------------------------------------------ */

test("source shows the full provenance and every derived unit, human and JSON", (t) => {
  const box = sandbox(t);
  const id = initProject(box.project, box.home, buildStore(box.home));

  const human = run(box.project, box.home, ["source", "nuxt-docs"]);
  assert.equal(human.status, 0, human.stderr);
  assert.equal(human.stderr, "");
  for (const label of ["title:", "url:", "version:", "commit:", "licence:", "retrieved:", "content:"]) {
    assert.ok(human.stdout.includes(label), label);
  }
  assert.match(human.stdout, /^nuxt-docs\n/);
  assert.match(human.stdout, /title: Nuxt documentation\n/);
  assert.match(human.stdout, /url: https:\/\/nuxt\.com\/docs\n/);
  assert.match(human.stdout, /licence: CC-BY-4\.0\n/);
  assert.match(human.stdout, /retrieved: \d{4}-\d{2}-\d{2}\n/);
  assert.match(human.stdout, /content: sha256:[0-9a-f]{64}\n/);
  assert.match(human.stdout, /citation: nuxt-skills-source-v1 \| id=nuxt-docs \|/);
  assertNoHostPaths(human.stdout, box);

  const envelope = runJson(box.project, box.home, ["source", "nuxt-docs"]);
  assert.equal(envelope.command, "source");
  assert.equal(envelope.snapshotId, id);
  assert.deepEqual(Object.keys(envelope.data), ["provenance", "citation", "units"]);
  const record = envelope.data.provenance;
  assert.deepEqual(Object.keys(record), [
    "id",
    "title",
    "url",
    "version",
    "commit",
    "licence",
    "retrievedAt",
    "contentSha256",
  ]);
  assert.equal(record.id, "nuxt-docs");
  assert.deepEqual(parseSourceCitation(envelope.data.citation), record);

  // Independent oracle: every manifest unit attributed to the source, by path.
  const manifest = readSnapshotManifest(snapshotDirectory(box.home, id));
  const expected = manifest.units.filter((unit) => unit.sourceIds.includes("nuxt-docs"));
  assert.ok(expected.length > 0);
  assert.deepEqual(
    envelope.data.units.map((unit) => unit.path),
    [...expected.map((unit) => unit.path)].sort(),
  );
  const unitLines = human.stdout.trimEnd().split("\n").slice(10);
  assert.equal(unitLines.length, envelope.data.units.length, "human and JSON list the same units");
  for (const [index, unit] of envelope.data.units.entries()) {
    assert.ok(unitLines[index].startsWith(`  ${unit.path}  `), unit.path);
  }
  for (const unit of envelope.data.units) {
    const original = expected.find((candidate) => candidate.path === unit.path);
    assert.deepEqual(Object.keys(unit), ["path", "kind", "bytes", "sha256", "text"]);
    assert.equal(unit.kind, original.kind);
    assert.equal(unit.bytes, original.bytes);
    assert.equal(unit.sha256, original.sha256);
    assert.equal(unit.text, original.text);
  }
  assert.ok(envelope.data.units.some((unit) => !unit.text), "the binary unit is included");
  assert.ok(
    envelope.data.units.some((unit) => unit.kind === "skill"),
    "authored units attributed to the source are included",
  );
  assertNoHostPaths(JSON.stringify(envelope), box);
  assertRepeatable(box.project, box.home, ["source", "nuxt-docs"]);
  assertRepeatable(box.project, box.home, ["source", "nuxt-docs", "--json"]);
});

test("source agrees with the pinned manifest pins and the source list", (t) => {
  const box = sandbox(t);
  const id = initProject(box.project, box.home, buildStore(box.home));
  const manifest = readSnapshotManifest(snapshotDirectory(box.home, id));
  const listed = runJson(box.project, box.home, ["list", "--kind", "source"]).data.items;
  for (const item of listed) {
    const record = runJson(box.project, box.home, ["source", item.id]).data.provenance;
    const pin = manifest.sources.find((source) => source.id === item.id);
    assert.ok(pin, item.id);
    assert.equal(record.url, item.url);
    assert.equal(record.version, item.version);
    assert.equal(record.commit, item.commit);
    assert.equal(record.licence, item.licence);
    assert.equal(record.retrievedAt, item.retrievedAt);
    assert.equal(record.contentSha256, item.contentSha256);
    assert.equal(record.url, pin.url);
    assert.equal(record.licence, pin.license);
  }
});

test("source returns exit 3 with the offending ID for an unknown source", (t) => {
  const box = sandbox(t);
  initProject(box.project, box.home, buildStore(box.home));
  const unknown = run(box.project, box.home, ["source", "not-a-source"]);
  assert.equal(unknown.status, 3);
  assert.match(unknown.stderr, /NOT_FOUND_SOURCE: unknown source: not-a-source/);

  const envelope = runJson(box.project, box.home, ["source", "not-a-source"], 3);
  assert.equal(envelope.command, "source");
  assert.equal(envelope.error.code, "NOT_FOUND_SOURCE");
  assert.equal(envelope.error.exitCode, 3);
  assert.match(envelope.error.message, /not-a-source/);

  // The longest valid ID is still bounded and identifiable.
  const longest = "a".repeat(64);
  const long = runJson(box.project, box.home, ["source", longest], 3);
  assert.equal(long.error.exitCode, 3);
  assert.match(long.error.message, new RegExp(longest));
});

test("source rejects malformed IDs and wrong arity with exit 2", (t) => {
  const box = sandbox(t);
  initProject(box.project, box.home, buildStore(box.home));
  for (const value of ["", "Nuxt-Docs", "nuxt_docs", "a".repeat(65), "trailing-", "two words"]) {
    const result = run(box.project, box.home, ["source", value]);
    assert.equal(result.status, 2, JSON.stringify(value));
    assert.match(result.stderr, /USAGE_SOURCE_ID_INVALID/, JSON.stringify(value));
  }
  // A leading dash is an option unless the terminator is explicit; then it is
  // rejected by the source-ID grammar.
  const dash = run(box.project, box.home, ["source", "--", "-leading"]);
  assert.equal(dash.status, 2);
  assert.match(dash.stderr, /USAGE_SOURCE_ID_INVALID/);
  const missing = run(box.project, box.home, ["source"]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /USAGE_SOURCE_ID_REQUIRED/);
  const extra = run(box.project, box.home, ["source", "nuxt-docs", "other"]);
  assert.equal(extra.status, 2);
  assert.match(extra.stderr, /USAGE_UNEXPECTED_ARGUMENT/);
  for (const [argv, code] of [
    [["source", "Nuxt-Docs"], "USAGE_SOURCE_ID_INVALID"],
    [["source"], "USAGE_SOURCE_ID_REQUIRED"],
    [["source", "nuxt-docs", "other"], "USAGE_UNEXPECTED_ARGUMENT"],
  ]) {
    const envelope = runJson(box.project, box.home, argv, 2);
    assert.equal(envelope.error.code, code);
    assert.equal(envelope.error.exitCode, 2);
  }
});

test("source requires the session and a verified pinned snapshot", (t) => {
  const box = sandbox(t);
  const id = initProject(box.project, box.home, buildStore(box.home));
  rmSync(path.join(box.project, ".nuxt-skills"), { recursive: true, force: true });
  const missing = run(box.project, box.home, ["source", "nuxt-docs"]);
  assert.equal(missing.status, 5);
  assert.match(missing.stderr, /SESSION_NOT_FOUND/);

  assert.equal(run(box.project, box.home, ["snapshot", "activate", id]).status, 0);
  writeFileSync(path.join(snapshotDirectory(box.home, id), "content", "skills", "SKILL.md"), "x");
  const corrupt = runJson(box.project, box.home, ["source", "nuxt-docs"], 4);
  assert.match(String(corrupt.error.code), /^SNAPSHOT_UNIT_/);
  assert.equal(corrupt.error.exitCode, 4);
});

test("the registry units are re-checked against the manifest before provenance", (t) => {
  const box = sandbox(t);
  const id = buildStore(box.home);
  const directory = snapshotDirectory(box.home, id);
  const manifest = readSnapshotManifest(directory);
  const registryPath = path.join(directory, "sources", "registry.toml");
  writeFileSync(registryPath, readFileSync(registryPath, "utf8") + "\n");
  assert.throws(
    () => loadSnapshotRegistry({ directory, manifest }),
    (error) => error.code === "SNAPSHOT_UNIT_CHANGED",
  );
  assert.throws(
    () => loadSnapshotRegistry({ directory, manifest: { ...manifest, units: manifest.units.filter((unit) => unit.path !== "sources/registry.toml") } }),
    (error) => error.code === "SNAPSHOT_REGISTRY_MISSING",
  );
});

/* ------------------------------------------------------------------ */
/* snapshot list                                                       */
/* ------------------------------------------------------------------ */

test("snapshot list reports every installed snapshot in ID order with its status", (t) => {
  const box = sandbox(t);
  const first = buildStore(box.home);
  const second = buildVariant(box.home, box.root, "list");
  assert.notEqual(first, second);
  corruptUnit(box.home, second);
  const expected = [first, second].sort();

  const human = run(box.project, box.home, ["snapshot", "list"]);
  assert.equal(human.status, 0, human.stderr);
  assert.equal(human.stderr, "");
  const lines = human.stdout.trimEnd().split("\n");
  assert.equal(lines.length, 2);
  assert.ok(lines[0].startsWith(`${expected[0]}  `));
  assert.ok(lines[1].startsWith(`${expected[1]}  `));

  const envelope = runJson(box.project, box.home, ["snapshot", "list"]);
  assert.equal(envelope.command, "snapshot");
  assert.equal("snapshotId" in envelope, false, "a list belongs to no single snapshot");
  assert.deepEqual(Object.keys(envelope.data), ["action", "snapshots"]);
  assert.equal(envelope.data.action, "list");
  assert.deepEqual(
    envelope.data.snapshots.map((entry) => entry.id),
    expected,
  );
  for (const entry of envelope.data.snapshots) {
    assert.deepEqual(Object.keys(entry), ["id", "status", "errorCode"]);
    if (entry.id === first) {
      assert.equal(entry.status, "verified");
      assert.equal(entry.errorCode, null);
    } else {
      assert.equal(entry.status, "broken");
      assert.match(String(entry.errorCode), /^SNAPSHOT_/);
    }
  }
  assert.deepEqual(
    lines.map((line) => line.split("  ")[0]),
    envelope.data.snapshots.map((entry) => entry.id),
    "human and JSON agree",
  );
  assertNoHostPaths(human.stdout, box);
  assertNoHostPaths(JSON.stringify(envelope), box);
  assertRepeatable(box.project, box.home, ["snapshot", "list"]);
  assertRepeatable(box.project, box.home, ["snapshot", "list", "--json"]);
});

test("snapshot list is empty and successful on an empty store", (t) => {
  const box = sandbox(t);
  const human = run(box.project, box.home, ["snapshot", "list"]);
  assert.equal(human.status, 0, human.stderr);
  assert.equal(human.stdout, "no snapshots installed\n");
  const envelope = runJson(box.project, box.home, ["snapshot", "list"]);
  assert.deepEqual(envelope.data.snapshots, []);
});

test("snapshot list refuses an unexpected store entry with exit 5", (t) => {
  const box = sandbox(t);
  mkdirSync(path.join(box.home, "snapshots"), { recursive: true });
  writeFileSync(path.join(box.home, "snapshots", "junk"), "x");
  const result = run(box.project, box.home, ["snapshot", "list"]);
  assert.equal(result.status, 5);
  assert.match(result.stderr, /SNAPSHOT_STORE_INVALID/);
});

/* ------------------------------------------------------------------ */
/* snapshot show                                                       */
/* ------------------------------------------------------------------ */

test("snapshot show prints the manifest summary of an installed snapshot", (t) => {
  const box = sandbox(t);
  const id = buildStore(box.home);
  const manifest = readSnapshotManifest(snapshotDirectory(box.home, id));
  const bytes = manifest.units.reduce((total, unit) => total + unit.bytes, 0);

  const human = run(box.project, box.home, ["snapshot", "show", id]);
  assert.equal(human.status, 0, human.stderr);
  assert.equal(
    human.stdout,
    [id, `sources: ${manifest.sources.length}`, `units: ${manifest.units.length}`, `bytes: ${bytes}`].join("\n") + "\n",
  );

  const envelope = runJson(box.project, box.home, ["snapshot", "show", id]);
  assert.equal(envelope.snapshotId, id);
  assert.deepEqual(envelope.data, {
    action: "show",
    snapshot: {
      id,
      sourceCount: manifest.sources.length,
      unitCount: manifest.units.length,
      byteCount: bytes,
    },
  });
  assertRepeatable(box.project, box.home, ["snapshot", "show", id, "--json"]);
});

test("snapshot show distinguishes unknown, malformed and broken snapshots", (t) => {
  const box = sandbox(t);
  const id = buildStore(box.home);
  const unknown = `sha256:${"0".repeat(64)}`;
  const missing = runJson(box.project, box.home, ["snapshot", "show", unknown], 3);
  assert.equal(missing.error.code, "NOT_FOUND_SNAPSHOT");
  assert.equal(missing.error.exitCode, 3);
  assert.match(missing.error.message, new RegExp(unknown));

  const malformed = runJson(box.project, box.home, ["snapshot", "show", "sha256:abc"], 2);
  assert.equal(malformed.error.code, "USAGE_SNAPSHOT_ID_INVALID");
  assert.equal(malformed.error.exitCode, 2);

  // The longest argv ID still produces a valid, bounded envelope.
  const oversized = runJson(box.project, box.home, ["snapshot", "show", "a".repeat(4096)], 2);
  assert.equal(oversized.error.code, "USAGE_SNAPSHOT_ID_INVALID");
  assert.ok(oversized.error.message.length <= 512);

  // A directory whose manifest claims another identity is refused, not shown.
  const other = buildVariant(box.home, box.root, "show");
  const target = snapshotDirectory(box.home, id);
  writeFileSync(
    path.join(target, "manifest.json"),
    readFileSync(path.join(snapshotDirectory(box.home, other), "manifest.json")),
  );
  const swapped = runJson(box.project, box.home, ["snapshot", "show", id], 4);
  assert.equal(swapped.error.code, "SNAPSHOT_ID_MISMATCH");

  // A malformed manifest is an integrity error, not an unknown snapshot.
  writeFileSync(path.join(target, "manifest.json"), "{not json");
  const broken = runJson(box.project, box.home, ["snapshot", "show", id], 4);
  assert.match(String(broken.error.code), /^SNAPSHOT_MANIFEST_/);
});

/* ------------------------------------------------------------------ */
/* snapshot verify                                                     */
/* ------------------------------------------------------------------ */

test("snapshot verify checks one ID, the session pin or every snapshot", (t) => {
  const box = sandbox(t);
  const first = buildStore(box.home);
  const second = buildVariant(box.home, box.root, "verify");
  initProject(box.project, box.home, first);
  const expected = [first, second].sort();

  for (const argv of [
    ["snapshot", "verify", first],
    ["snapshot", "verify"],
    ["snapshot", "verify", "--all"],
  ]) {
    const human = run(box.project, box.home, argv);
    assert.equal(human.status, 0, `${argv.join(" ")}: ${human.stderr}`);
    assert.match(human.stdout, /verified/);
    const envelope = runJson(box.project, box.home, argv);
    assert.equal(envelope.data.action, "verify");
    assert.equal(envelope.data.failed, 0);
    assert.equal(envelope.data.verified, argv.includes("--all") ? 2 : 1);
    assert.deepEqual(
      envelope.data.snapshots.map((entry) => entry.id),
      argv.includes("--all") ? expected : [first],
    );
    for (const entry of envelope.data.snapshots) {
      assert.deepEqual(entry, { id: entry.id, ok: true, errorCode: null, unitPath: null });
    }
    assertRepeatable(box.project, box.home, [...argv, "--json"]);
  }
  const single = runJson(box.project, box.home, ["snapshot", "verify", first]);
  assert.equal(single.snapshotId, first);
  const all = runJson(box.project, box.home, ["snapshot", "verify", "--all"]);
  assert.equal("snapshotId" in all, false);
});

test("snapshot verify reports an altered snapshot as exit 4 with the unit path", (t) => {
  const box = sandbox(t);
  const id = buildStore(box.home);
  initProject(box.project, box.home, id);
  const corrupted = corruptUnit(box.home, id);

  for (const argv of [
    ["snapshot", "verify", id],
    ["snapshot", "verify"],
    ["snapshot", "verify", "--all"],
  ]) {
    const human = run(box.project, box.home, argv);
    assert.equal(human.status, 4, argv.join(" "));
    assert.match(human.stderr, /SNAPSHOT_UNIT_/);
    assert.ok(human.stderr.includes(corrupted), "the offending unit path is reported");

    const envelope = runJson(box.project, box.home, argv, 4);
    assert.match(String(envelope.error.code), /^SNAPSHOT_UNIT_/);
    assert.equal(envelope.error.exitCode, 4);
    assert.ok(envelope.error.message.includes(corrupted));
    assert.ok(envelope.error.message.length <= 512);
  }
});

test("snapshot verify --all still reports every snapshot when more than one is broken", (t) => {
  const box = sandbox(t);
  const first = buildStore(box.home);
  const second = buildVariant(box.home, box.root, "verify-all-broken");
  corruptUnit(box.home, first);
  corruptUnit(box.home, second);
  const envelope = runJson(box.project, box.home, ["snapshot", "verify", "--all"], 4);
  assert.equal(envelope.error.exitCode, 4);
  assert.match(envelope.error.message, /2 of 2 snapshots failed verification/);
  assert.ok(envelope.error.message.includes([first, second].sort()[0]));
  assert.ok(envelope.error.message.length <= 512);
});

test("snapshot verify distinguishes missing, malformed and unavailable targets", (t) => {
  const box = sandbox(t);
  const unknown = `sha256:${"0".repeat(64)}`;
  const missing = runJson(box.project, box.home, ["snapshot", "verify", unknown], 3);
  assert.equal(missing.error.code, "NOT_FOUND_SNAPSHOT");
  assert.equal(missing.error.exitCode, 3);

  const malformed = runJson(box.project, box.home, ["snapshot", "verify", "nope"], 2);
  assert.equal(malformed.error.code, "USAGE_SNAPSHOT_ID_INVALID");

  // No session: the pinned form is unavailable, --all and an explicit ID are not.
  const pinned = runJson(box.project, box.home, ["snapshot", "verify"], 5);
  assert.equal(pinned.error.code, "SESSION_NOT_FOUND");
  assert.equal(pinned.error.exitCode, 5);
  assert.equal(runJson(box.project, box.home, ["snapshot", "verify", "--all"]).data.verified, 0);
});

test("snapshot verify rejects --all misuse and extra arguments", (t) => {
  const box = sandbox(t);
  const id = buildStore(box.home);
  for (const [argv, code] of [
    [["snapshot", "verify", id, "--all"], "USAGE_OPTION_NOT_ALLOWED"],
    [["snapshot", "verify", id, "extra"], "USAGE_UNEXPECTED_ARGUMENT"],
    [["snapshot", "list", "--all"], "USAGE_OPTION_NOT_ALLOWED"],
    [["snapshot", "show", id, "--all"], "USAGE_OPTION_NOT_ALLOWED"],
    [["snapshot", "activate", id, "--all"], "USAGE_OPTION_NOT_ALLOWED"],
    [["snapshot", "bogus"], "USAGE_UNKNOWN_SUBCOMMAND"],
    [["snapshot"], "USAGE_SNAPSHOT_SUBCOMMAND_REQUIRED"],
    [["snapshot", "show"], "USAGE_SNAPSHOT_ID_REQUIRED"],
    [["snapshot", "activate"], "USAGE_SNAPSHOT_ID_REQUIRED"],
    [["snapshot", "list", "extra"], "USAGE_UNEXPECTED_ARGUMENT"],
  ]) {
    const result = run(box.project, box.home, argv);
    assert.equal(result.status, 2, argv.join(" "));
    assert.match(result.stderr, new RegExp(code), argv.join(" "));
    const envelope = runJson(box.project, box.home, argv, 2);
    assert.equal(envelope.error.code, code, argv.join(" "));
  }
});

/* ------------------------------------------------------------------ */
/* snapshot activate                                                   */
/* ------------------------------------------------------------------ */

test("snapshot activate writes a canonical session pin and leaves snapshots untouched", (t) => {
  const box = sandbox(t);
  const first = buildStore(box.home);
  const second = buildVariant(box.home, box.root, "activate");
  initProject(box.project, box.home, first);
  const before = readSession(box.project);
  const configBefore = fileState(configPath(box.project));
  const secondDirectory = snapshotDirectory(box.home, second);
  const manifestBefore = fileState(path.join(secondDirectory, "manifest.json"));
  const unitBefore = fileState(path.join(secondDirectory, "content", "skills", "SKILL.md"));

  // An in-memory session loaded by another consumer must not change: the CLI
  // is a separate process and activation only replaces the session file.
  const config = resolveConfig({
    overrides: { home: box.home },
    cwd: box.project,
    env: envFor(box.home),
  });
  const inMemory = loadSession(config);
  assert.ok(Object.isFrozen(inMemory));
  const inMemoryCopy = { ...inMemory };

  const human = run(box.project, box.home, ["snapshot", "activate", second]);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, new RegExp(`activated ${second}`));
  assert.match(human.stdout, new RegExp(`previous: ${first}`));

  const after = readSession(box.project);
  assert.equal(after.snapshotId, second);
  assert.equal(after.schemaVersion, before.schemaVersion);
  assert.equal(after.toolVersion, before.toolVersion);
  assert.equal(after.configHash, before.configHash);
  assert.match(after.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  const raw = readFileSync(sessionPath(box.project), "utf8");
  assert.ok(!raw.endsWith("\n"), "the session stays canonical JSON without a trailing newline");
  assert.deepEqual(Object.keys(after), ["configHash", "createdAt", "schemaVersion", "snapshotId", "toolVersion"]);
  const projected = { ...after };
  delete projected.snapshotId;
  delete projected.createdAt;
  const projectedBefore = { ...before };
  delete projectedBefore.snapshotId;
  delete projectedBefore.createdAt;
  assert.deepEqual(projected, projectedBefore);

  assert.deepEqual({ ...inMemory }, inMemoryCopy, "the in-memory session is unchanged");
  const fresh = resolveConfig({
    overrides: { home: box.home, snapshot: second },
    cwd: box.project,
    env: envFor(box.home),
  });
  assert.equal(loadSession(fresh).snapshotId, second, "a new load sees the new pin");

  assertUnchanged(configPath(box.project), configBefore);
  assertUnchanged(path.join(secondDirectory, "manifest.json"), manifestBefore);
  assertUnchanged(path.join(secondDirectory, "content", "skills", "SKILL.md"), unitBefore);
  assert.equal(verifySnapshot({ directory: snapshotDirectory(box.home, first), expectedId: first }).id, first);
  assert.equal(verifySnapshot({ directory: secondDirectory, expectedId: second }).id, second);
});

test("snapshot activate creates the session when none exists", (t) => {
  const box = sandbox(t);
  const id = buildStore(box.home);
  const envelope = runJson(box.project, box.home, ["snapshot", "activate", id]);
  assert.equal(envelope.snapshotId, id);
  assert.deepEqual(Object.keys(envelope.data), [
    "action",
    "snapshotId",
    "previousSnapshotId",
    "sessionFile",
  ]);
  assert.equal(envelope.data.action, "activate");
  assert.equal(envelope.data.snapshotId, id);
  assert.equal(envelope.data.previousSnapshotId, null);
  assert.equal(envelope.data.sessionFile, sessionPath(box.project).split(path.sep).join("/"));
  const session = readSession(box.project);
  assert.equal(session.snapshotId, id);
  assert.equal(existsSync(configPath(box.project)), false, "activate never writes configuration");
});

test("snapshot activate refuses a missing snapshot with exit 5 and keeps the session", (t) => {
  const box = sandbox(t);
  const id = buildStore(box.home);
  initProject(box.project, box.home, id);
  const before = fileState(sessionPath(box.project));
  const unknown = `sha256:${"0".repeat(64)}`;
  const envelope = runJson(box.project, box.home, ["snapshot", "activate", unknown], 5);
  assert.equal(envelope.error.code, "SESSION_SNAPSHOT_UNAVAILABLE");
  assert.equal(envelope.error.exitCode, 5);
  assertUnchanged(sessionPath(box.project), before);
});

test("snapshot activate refuses a corrupt target with exit 4 and keeps the session", (t) => {
  const box = sandbox(t);
  const first = buildStore(box.home);
  const second = buildVariant(box.home, box.root, "activate-corrupt");
  initProject(box.project, box.home, first);
  corruptUnit(box.home, second);
  const before = fileState(sessionPath(box.project));
  for (const argv of [
    ["snapshot", "activate", second],
    ["snapshot", "activate", second, "--json"],
  ]) {
    const result = run(box.project, box.home, argv);
    assert.equal(result.status, 4, argv.join(" "));
    assertUnchanged(sessionPath(box.project), before);
  }
  const envelope = runJson(box.project, box.home, ["snapshot", "activate", second], 4);
  assert.equal(envelope.error.code, "SESSION_SNAPSHOT_INVALID");
  assert.equal(envelope.error.exitCode, 4);
  assert.equal(readSession(box.project).snapshotId, first);
});

test("snapshot activate repairs a corrupt session and rejects a conflicting --snapshot", (t) => {
  const box = sandbox(t);
  const id = buildStore(box.home);
  mkdirSync(path.join(box.project, ".nuxt-skills"), { recursive: true });
  writeFileSync(sessionPath(box.project), "{not json");
  const repaired = runJson(box.project, box.home, ["snapshot", "activate", id]);
  assert.equal(repaired.data.previousSnapshotId, null);
  assert.equal(readSession(box.project).snapshotId, id);

  const before = fileState(sessionPath(box.project));
  const conflict = runJson(
    box.project,
    box.home,
    ["--snapshot", `sha256:${"0".repeat(64)}`, "snapshot", "activate", id],
    2,
  );
  assert.equal(conflict.error.code, "USAGE_SNAPSHOT_CONFLICT");
  assertUnchanged(sessionPath(box.project), before);
  assert.equal(run(box.project, box.home, ["--snapshot", id, "snapshot", "activate", id]).status, 0);
});

test("snapshot activate rejects a malformed ID with exit 2 and keeps the session", (t) => {
  const box = sandbox(t);
  const id = buildStore(box.home);
  initProject(box.project, box.home, id);
  const before = fileState(sessionPath(box.project));
  const envelope = runJson(box.project, box.home, ["snapshot", "activate", "sha256:xyz"], 2);
  assert.equal(envelope.error.code, "USAGE_SNAPSHOT_ID_INVALID");
  assertUnchanged(sessionPath(box.project), before);
});

test("a stale config pin is refused by later reads after activation (documented limitation)", (t) => {
  const box = sandbox(t);
  const first = buildStore(box.home);
  const second = buildVariant(box.home, box.root, "activate-pin");
  initProject(box.project, box.home, first);
  assert.equal(run(box.project, box.home, ["snapshot", "activate", second]).status, 0);
  assert.equal(readSession(box.project).snapshotId, second);

  // The config still pins the old snapshot: reads fail closed instead of
  // silently serving either one.
  const refused = runJson(box.project, box.home, ["list"], 4);
  assert.equal(refused.error.code, "SESSION_SNAPSHOT_MISMATCH");
  assert.equal(refused.error.exitCode, 4);
  // The explicit override agrees with the new pin and is accepted.
  const explicit = runJson(box.project, box.home, ["--snapshot", second, "list"]);
  assert.equal(explicit.snapshotId, second);
});

test("snapshot activate replaces the pin deterministically", (t) => {
  const box = sandbox(t);
  const first = buildStore(box.home);
  const second = buildVariant(box.home, box.root, "activate-repeat");
  initProject(box.project, box.home, first);
  const one = runJson(box.project, box.home, ["snapshot", "activate", second]);
  const two = runJson(box.project, box.home, ["snapshot", "activate", second]);
  assert.equal(one.data.snapshotId, two.data.snapshotId);
  assert.equal(two.data.previousSnapshotId, second);
  assert.equal(readSession(box.project).snapshotId, second);
  // Activating the previous ID is the rollback path.
  const rollback = runJson(box.project, box.home, ["snapshot", "activate", first]);
  assert.equal(rollback.data.snapshotId, first);
  assert.equal(rollback.data.previousSnapshotId, second);
  assert.equal(readSession(box.project).snapshotId, first);
});
