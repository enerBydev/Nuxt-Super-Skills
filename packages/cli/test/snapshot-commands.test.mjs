import test from "node:test";
import assert from "node:assert/strict";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  aggregateContentSha256,
  buildSnapshot,
  loadLockfileFile,
  loadRegistryFile,
  parseSourceCitation,
  serializeLock,
  sha256Text,
} from "@nuxt-skills/core";
import { runBinary, parseJson, repoRoot } from "../test-support/cli.mjs";
import { validateEnvelope } from "../dist/index.js";

const CORPUS_ROOT = path.join(repoRoot, "packages/core/test/fixtures/corpus");

function sandbox(t, prefix = "nuxt-skills-cmd-") {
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
  // Put --json before any `--` terminator so it stays an option, not a
  // positional.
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

function initProject(project, home) {
  const id = buildStore(home);
  const result = run(project, home, ["init", "--snapshot", id]);
  assert.equal(result.status, 0, result.stderr);
  return id;
}

function snapshotDirectory(home, id) {
  return path.join(home, "snapshots", id.replace(/^sha256:/, "sha256-"));
}

function initWithId(project, home, id) {
  const result = run(project, home, ["init", "--snapshot", id]);
  assert.equal(result.status, 0, result.stderr);
  return id;
}

/** A POSIX path of exactly `totalLength` characters with segments <= 100. */
function nestedPath(totalLength) {
  let value = "docs";
  while (value.length < totalLength) {
    const remaining = totalLength - value.length;
    value += `/${"a".repeat(Math.min(100, remaining - 1))}`;
  }
  return value;
}

/**
 * Build a real fixture snapshot whose locked source content contains one file
 * at exactly `unitPathLength` characters, using only the public core API.
 */
function buildLongPathSnapshot(home, root, unitPathLength) {
  const corpus = path.join(root, `corpus-long-${unitPathLength}`);
  cpSync(CORPUS_ROOT, corpus, { recursive: true });
  const registryPath = path.join(corpus, "sources", "registry.toml");
  const lockPath = path.join(corpus, "sources", "registry.lock.json");
  const registry = loadRegistryFile(registryPath);
  const lock = loadLockfileFile(lockPath, registry);
  const entry = lock.sources[0];
  const prefix = `${entry.snapshotPath}/`;
  const filePath = nestedPath(unitPathLength - prefix.length);
  const content = "long path unit\n";
  const absolute = path.join(corpus, ...prefix.split("/"), ...filePath.split("/"));
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
  const files = [
    ...entry.files,
    { path: filePath, sha256: sha256Text(content), bytes: Buffer.byteLength(content), text: true },
  ];
  const updated = {
    ...lock,
    sources: lock.sources.map((source) =>
      source.id === entry.id
        ? { ...source, files, contentSha256: aggregateContentSha256(files) }
        : source,
    ),
  };
  writeFileSync(lockPath, serializeLock(updated));
  return { id: buildStore(home, corpus), unitPath: `${prefix}${filePath}` };
}

function buildVariant(home, root, label) {
  const corpus = path.join(root, `corpus-${label}`);
  cpSync(CORPUS_ROOT, corpus, { recursive: true });
  appendFileSync(
    path.join(corpus, "references", "nuxt-routing", "pages.md"),
    `\nvariantmarker ${label}\n`,
  );
  return buildStore(home, corpus);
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

function idsOf(items) {
  return items.map((item) => item.id);
}

function sortedCopy(values) {
  return [...values].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

/* ------------------------------------------------------------------ */
/* list                                                                */
/* ------------------------------------------------------------------ */

test("list renders the pinned skills in both modes, sorted by ID", (t) => {
  const box = sandbox(t);
  const id = initProject(box.project, box.home);

  const human = run(box.project, box.home, ["list"]);
  assert.equal(human.status, 0, human.stderr);
  assert.equal(human.stderr, "");
  const lines = human.stdout.trimEnd().split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^skills\/SKILL\.md {2}nuxt-super-skills {2}router /);
  assert.match(lines[1], /^skills\/nuxt-routing\/SKILL\.md {2}nuxt-routing {2}domain /);

  const envelope = runJson(box.project, box.home, ["list"]);
  assert.equal(envelope.command, "list");
  assert.equal(envelope.snapshotId, id);
  assert.equal(envelope.data.kind, "skill");
  assert.deepEqual(Object.keys(envelope.data), ["kind", "items"]);
  assert.deepEqual(Object.keys(envelope.data.items[0]), [
    "id",
    "name",
    "role",
    "sourceIds",
    "licence",
  ]);
  const ids = idsOf(envelope.data.items);
  assert.deepEqual(ids, sortedCopy(ids));
  assert.deepEqual(ids, lines.map((line) => line.split("  ")[0]));
  assertNoHostPaths(human.stdout, box);
  assertNoHostPaths(JSON.stringify(envelope), box);
  assertRepeatable(box.project, box.home, ["list", "--json"]);
});

test("list --kind document covers every retrievable text unit only", (t) => {
  const box = sandbox(t);
  initProject(box.project, box.home);
  const envelope = runJson(box.project, box.home, ["list", "--kind", "document"]);
  const items = envelope.data.items;
  assert.equal(items.length, 9);
  const ids = idsOf(items);
  assert.deepEqual(ids, sortedCopy(ids));
  assert.ok(ids.includes("references/nuxt-routing/pages.md"));
  assert.ok(ids.includes("skills/SKILL.md"));
  assert.ok(ids.includes("sources/content/nuxt-docs/docs/routing.md"));
  assert.ok(!ids.includes("sources/content/nuxt-docs/docs/logo.png"), "binary units are not documents");
  assert.ok(!ids.includes("sources/registry.toml"), "registry is plumbing");
  assert.ok(!ids.includes("sources/registry.lock.json"), "lockfile is plumbing");
  for (const item of items) {
    assert.deepEqual(Object.keys(item), ["id", "kind", "skill", "sourceIds", "licence"]);
    assert.ok(["skill", "reference", "source"].includes(item.kind));
    assert.equal(typeof item.licence, "string");
    assert.deepEqual(item.sourceIds, sortedCopy(item.sourceIds));
    assert.equal(new Set(item.sourceIds).size, item.sourceIds.length);
  }
  const human = run(box.project, box.home, ["list", "--kind", "document"]);
  assert.equal(human.status, 0, human.stderr);
  assert.equal(human.stdout.trimEnd().split("\n").length, items.length);
});

test("list --kind source lists the pinned sources with their units", (t) => {
  const box = sandbox(t);
  initProject(box.project, box.home);
  const envelope = runJson(box.project, box.home, ["list", "--kind", "source"]);
  const items = envelope.data.items;
  assert.equal(items.length, 5);
  assert.deepEqual(idsOf(items), sortedCopy(idsOf(items)));
  const nuxtDocs = items.find((item) => item.id === "nuxt-docs");
  assert.equal(nuxtDocs.units, 3, "two text files and one binary image are locked");
  assert.equal(nuxtDocs.licence, "CC-BY-4.0");
  assert.match(nuxtDocs.url, /^https:\/\//);
  assert.match(nuxtDocs.contentSha256, /^[0-9a-f]{64}$/);
  for (const item of items) {
    assert.deepEqual(Object.keys(item), [
      "id",
      "url",
      "version",
      "commit",
      "licence",
      "retrievedAt",
      "contentSha256",
      "units",
    ]);
  }
  const human = run(box.project, box.home, ["list", "--kind", "source"]);
  assert.equal(human.stdout.trimEnd().split("\n").length, 5);
});

test("list --kind snapshot summarizes exactly the pinned snapshot", (t) => {
  const box = sandbox(t);
  const id = initProject(box.project, box.home);
  const envelope = runJson(box.project, box.home, ["list", "--kind", "snapshot"]);
  assert.equal(envelope.data.items.length, 1);
  const item = envelope.data.items[0];
  assert.equal(item.id, id);
  assert.equal(item.sourceCount, 5);
  assert.equal(item.unitCount, 12);
  assert.ok(item.byteCount > 0);
  const human = run(box.project, box.home, ["list", "--kind", "snapshot"]);
  assert.match(human.stdout, new RegExp(id));
});

test("list rejects an unknown kind and positional arguments", (t) => {
  const box = sandbox(t);
  initProject(box.project, box.home);
  const kind = run(box.project, box.home, ["list", "--kind", "bogus"]);
  assert.equal(kind.status, 2);
  assert.match(kind.stderr, /USAGE_INVALID_KIND/);
  const extra = run(box.project, box.home, ["list", "extra"]);
  assert.equal(extra.status, 2);
  assert.match(extra.stderr, /USAGE_UNEXPECTED_ARGUMENT/);
  for (const argv of [
    ["list", "--kind", "bogus"],
    ["list", "extra"],
  ]) {
    const envelope = runJson(box.project, box.home, argv, 2);
    assert.equal(envelope.command, "list");
    assert.equal(envelope.error.exitCode, 2);
  }
});

/* ------------------------------------------------------------------ */
/* get                                                                 */
/* ------------------------------------------------------------------ */

test("get returns a document and its chunk with citations and licence", (t) => {
  const box = sandbox(t);
  const id = initProject(box.project, box.home);

  const human = run(box.project, box.home, ["get", "skills/nuxt-routing/SKILL.md"]);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /^skills\/nuxt-routing\/SKILL\.md\nkind: skill\nlicence: MIT\n/);
  assert.match(human.stdout, /citation: nuxt-skills-source-v1 \| id=nuxt-docs \|/);
  assert.match(human.stdout, /citation: nuxt-skills-source-v1 \| id=vue-router-docs \|/);
  assert.ok(human.stdout.includes("---\n---\nname: nuxt-routing"), "content follows the separator");

  const document = runJson(box.project, box.home, ["get", "skills/nuxt-routing/SKILL.md"]);
  assert.equal(document.snapshotId, id);
  assert.deepEqual(Object.keys(document.data), [
    "id",
    "documentId",
    "chunkId",
    "ordinal",
    "kind",
    "sourceIds",
    "licence",
    "citations",
    "contentSha256",
    "content",
  ]);
  assertNoHostPaths(JSON.stringify(document), box);
  assert.equal(document.data.chunkId, null);
  assert.equal(document.data.ordinal, null);
  assert.equal(document.data.licence, "MIT");
  assert.deepEqual(document.data.sourceIds, ["nuxt-docs", "vue-router-docs"]);
  assert.equal(document.data.citations.length, 2);
  assert.deepEqual(
    document.data.citations.map((citation) => parseSourceCitation(citation).id),
    ["nuxt-docs", "vue-router-docs"],
  );
  assert.match(document.data.contentSha256, /^[0-9a-f]{64}$/);
  assert.ok(document.data.content.startsWith("---\nname: nuxt-routing"));

  const chunk = runJson(box.project, box.home, ["get", "skills/nuxt-routing/SKILL.md#0"]);
  assert.equal(chunk.data.chunkId, "skills/nuxt-routing/SKILL.md#0");
  assert.equal(chunk.data.ordinal, 0);
  assert.equal(chunk.data.documentId, document.data.documentId);
  assert.equal(chunk.data.content, document.data.content);
  assert.deepEqual(chunk.data.citations, document.data.citations);

  const reference = runJson(box.project, box.home, ["get", "references/nuxt-routing/pages.md"]);
  assert.equal(reference.data.licence, "CC-BY-4.0");
  assert.equal(reference.data.kind, "reference");

  const source = runJson(box.project, box.home, ["get", "sources/content/vue-core/packages/runtime-core/src/ref.ts.txt"]);
  assert.equal(source.data.kind, "source");
  assert.equal(source.data.licence, "MIT");

  assertRepeatable(box.project, box.home, ["get", "skills/SKILL.md#0", "--json"]);
});

test("get rejects malformed IDs with one stable code", (t) => {
  const box = sandbox(t);
  initProject(box.project, box.home);
  const cases = [
    "",
    "#0",
    "skills/x.md#",
    "skills/x.md#01",
    "skills/x.md#1#2",
    "skills//x.md",
    "skills/./x.md",
    "skills/../x.md",
    "../x",
    "/absolute",
    "C:/windows",
    "a".repeat(600),
    "skills/x.md#99999999999999999999",
    "skills/x.md#-1",
  ];
  for (const value of cases) {
    const result = run(box.project, box.home, ["get", value]);
    assert.equal(result.status, 2, JSON.stringify(value));
    assert.match(result.stderr, /USAGE_GET_ID_INVALID/, JSON.stringify(value));
  }
  const json = runJson(box.project, box.home, ["get", "#0"], 2);
  assert.equal(json.error.code, "USAGE_GET_ID_INVALID");
  assert.equal(json.error.exitCode, 2);
});

test("get rejects missing and extra positional arguments", (t) => {
  const box = sandbox(t);
  initProject(box.project, box.home);
  const missing = run(box.project, box.home, ["get"]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /USAGE_GET_ID_REQUIRED/);
  const extra = run(box.project, box.home, ["get", "skills/SKILL.md", "extra"]);
  assert.equal(extra.status, 2);
  assert.match(extra.stderr, /USAGE_UNEXPECTED_ARGUMENT/);
});

test("get returns exit 3 with the offending ID for unknown documents and chunks", (t) => {
  const box = sandbox(t);
  initProject(box.project, box.home);
  const document = run(box.project, box.home, ["get", "skills/nope/SKILL.md"]);
  assert.equal(document.status, 3);
  assert.match(document.stderr, /NOT_FOUND_DOCUMENT: unknown document: skills\/nope\/SKILL\.md/);
  const chunk = run(box.project, box.home, ["get", "skills/SKILL.md#1"]);
  assert.equal(chunk.status, 3);
  assert.match(chunk.stderr, /NOT_FOUND_CHUNK: unknown chunk: skills\/SKILL\.md#1/);
  for (const [argv, code] of [
    [["get", "missing.md"], "NOT_FOUND_DOCUMENT"],
    [["get", "skills/SKILL.md#7"], "NOT_FOUND_CHUNK"],
  ]) {
    const envelope = runJson(box.project, box.home, argv, 3);
    assert.equal(envelope.command, "get");
    assert.equal(envelope.error.code, code);
    assert.equal(envelope.error.exitCode, 3);
  }
  // Binary units are not retrievable text documents.
  const binary = run(box.project, box.home, ["get", "sources/content/nuxt-docs/docs/logo.png"]);
  assert.equal(binary.status, 3);
  assert.match(binary.stderr, /NOT_FOUND_DOCUMENT/);
});

test("long IDs never produce a JSON error envelope the schema rejects", (t) => {
  const box = sandbox(t);
  initProject(box.project, box.home);
  const id = "a".repeat(512);
  for (const value of [id, `${id}#0`, `${id}#9007199254740991`]) {
    const envelope = runJson(box.project, box.home, ["get", value], 3);
    assert.deepEqual(validateEnvelope(envelope), []);
    assert.ok(envelope.error.message.length <= 512, `message length ${envelope.error.message.length}`);
    assert.ok(!envelope.error.message.includes(id), "the ID must be abbreviated in the message");
  }
  // The malformed-ID path echoes the ID through the same bounded formatting.
  const invalid = runJson(box.project, box.home, ["get", `${id}#01`], 2);
  assert.equal(invalid.error.code, "USAGE_GET_ID_INVALID");
  assert.deepEqual(validateEnvelope(invalid), []);
  assert.ok(invalid.error.message.length <= 512);
  assert.ok(!invalid.error.message.includes(id));

  // An ID beyond the whole-ID bound is rejected with the same bounded form.
  const oversized = runJson(box.project, box.home, ["get", "b".repeat(600)], 2);
  assert.equal(oversized.error.code, "USAGE_GET_ID_INVALID");
  assert.deepEqual(validateEnvelope(oversized), []);
  assert.ok(oversized.error.message.length <= 512);
});

test("boundary ID lengths always keep the envelope valid", (t) => {
  const box = sandbox(t);
  initProject(box.project, box.home);
  for (const length of [80, 81, 510, 511, 512]) {
    const id = "a".repeat(length);
    for (const [value, status] of [
      [id, 3],
      [`${id}#0`, 3],
      [`${id}#9007199254740991`, 3],
      [`${id}#`, 2],
    ]) {
      const envelope = runJson(box.project, box.home, ["get", value], status);
      assert.deepEqual(validateEnvelope(envelope), [], `${value.slice(0, 12)}... (${length})`);
      assert.ok(envelope.error.message.length <= 512);
    }
  }
});

/* ------------------------------------------------------------------ */
/* session and snapshot failures                                       */
/* ------------------------------------------------------------------ */

const READ_COMMANDS = [
  ["list"],
  ["get", "skills/SKILL.md"],
  ["search", "route"],
];

test("read commands return 5 when the session is missing", (t) => {
  const box = sandbox(t);
  initProject(box.project, box.home);
  rmSync(path.join(box.project, ".nuxt-skills"), { recursive: true, force: true });
  for (const argv of READ_COMMANDS) {
    const result = run(box.project, box.home, argv);
    assert.equal(result.status, 5, argv.join(" "));
    const envelope = runJson(box.project, box.home, argv, 5);
    assert.equal(envelope.error.code, "SESSION_NOT_FOUND");
    assert.equal(envelope.error.exitCode, 5);
  }
});

test("read commands return 4 when the session is corrupt", (t) => {
  const box = sandbox(t);
  initProject(box.project, box.home);
  writeFileSync(path.join(box.project, ".nuxt-skills", "session.json"), "{not json");
  for (const argv of READ_COMMANDS) {
    const result = run(box.project, box.home, argv);
    assert.equal(result.status, 4, argv.join(" "));
    const envelope = runJson(box.project, box.home, argv, 4);
    assert.equal(envelope.error.exitCode, 4);
  }
});

test("read commands return 5 when the pinned snapshot is not installed", (t) => {
  const box = sandbox(t);
  const id = initProject(box.project, box.home);
  rmSync(snapshotDirectory(box.home, id), { recursive: true, force: true });
  for (const argv of READ_COMMANDS) {
    const result = run(box.project, box.home, argv);
    assert.equal(result.status, 5, argv.join(" "));
    const envelope = runJson(box.project, box.home, argv, 5);
    assert.equal(envelope.error.code, "SESSION_SNAPSHOT_UNAVAILABLE");
  }
});

test("read commands return 4 when the pinned snapshot is corrupt", (t) => {
  const box = sandbox(t);
  const id = initProject(box.project, box.home);
  appendFileSync(path.join(snapshotDirectory(box.home, id), "content", "skills", "SKILL.md"), "\n");
  for (const argv of READ_COMMANDS) {
    const result = run(box.project, box.home, argv);
    assert.equal(result.status, 4, argv.join(" "));
    const envelope = runJson(box.project, box.home, argv, 4);
    assert.match(String(envelope.error.code), /^SNAPSHOT_UNIT_(SIZE|HASH)_MISMATCH$/);
    assert.equal(envelope.error.exitCode, 4);
  }
});

test("corrupt units with long paths still produce valid envelopes", (t) => {
  for (const length of [80, 81, 494, 495, 510, 511, 512]) {
    const box = sandbox(t);
    const { id, unitPath } = buildLongPathSnapshot(box.home, box.root, length);
    assert.equal(unitPath.length, length);
    initWithId(box.project, box.home, id);
    appendFileSync(path.join(snapshotDirectory(box.home, id), ...unitPath.split("/")), "\n");

    const commands =
      length === 512 ? [["list"], ["get", unitPath], ["search", "export"]] : [["list"]];
    for (const argv of commands) {
      const envelope = runJson(box.project, box.home, argv, 4);
      assert.deepEqual(validateEnvelope(envelope), [], `${length} ${argv.join(" ")}`);
      assert.ok(envelope.error.message.length <= 512);
      assert.match(envelope.error.message, /^SNAPSHOT_UNIT_/);
      if (length >= 494) {
        assert.ok(envelope.error.message.endsWith("…"), "long messages are marked as truncated");
      }
    }
    const human = run(box.project, box.home, ["list"]);
    assert.equal(human.status, 4);
    assert.ok(human.stderr.length < 700, "the human error line is bounded too");
  }
});

test("a symlinked pinned snapshot directory is a session integrity error", (t) => {
  const box = sandbox(t);
  const pinned = initProject(box.project, box.home);
  const other = buildVariant(box.home, box.root, "symlink");
  const target = snapshotDirectory(box.home, pinned);
  rmSync(target, { recursive: true, force: true });
  symlinkSync(snapshotDirectory(box.home, other), target, "dir");
  const envelope = runJson(box.project, box.home, ["list"], 4);
  assert.equal(envelope.error.code, "SESSION_SYMLINK_NOT_ALLOWED");
  assert.match(envelope.error.message, /\.nuxt-skills\/session\.json/);
  assert.equal(envelope.error.exitCode, 4);
});

test("a different valid snapshot swapped under the pin is refused", (t) => {
  const box = sandbox(t);
  const pinned = initProject(box.project, box.home);
  const other = buildVariant(box.home, box.root, "pin");
  assert.notEqual(pinned, other);

  // Both snapshots are installed; the session pins one, so the other's
  // unique marker must not appear in any result.
  const leak = runJson(box.project, box.home, ["search", "variantmarker"]);
  assert.equal(leak.data.totalHits, 0);

  // An explicit --snapshot cannot silently switch away from the pin.
  const mismatch = runJson(box.project, box.home, ["--snapshot", other, "list"], 4);
  assert.equal(mismatch.error.code, "SESSION_SNAPSHOT_MISMATCH");
  assert.equal(runJson(box.project, box.home, ["--snapshot", pinned, "list"]).data.kind, "skill");

  // Swapping the pinned directory for another valid snapshot is refused by
  // the expected-ID check, not accepted because the directory exists.
  const target = snapshotDirectory(box.home, pinned);
  rmSync(target, { recursive: true, force: true });
  cpSync(snapshotDirectory(box.home, other), target, { recursive: true });
  const swapped = runJson(box.project, box.home, ["list"], 4);
  assert.equal(swapped.error.code, "SNAPSHOT_ID_MISMATCH");
  assert.ok(!JSON.stringify(swapped).includes("variantmarker"));
});

/* ------------------------------------------------------------------ */
/* search                                                              */
/* ------------------------------------------------------------------ */

function assertRankingOrder(hits) {
  for (let index = 1; index < hits.length; index += 1) {
    const previous = hits[index - 1];
    const current = hits[index];
    const ordered =
      previous.score > current.score ||
      (previous.score === current.score &&
        (previous.sourcePriority > current.sourcePriority ||
          (previous.sourcePriority === current.sourcePriority &&
            (previous.documentId < current.documentId ||
              (previous.documentId === current.documentId &&
                previous.ordinal < current.ordinal)))));
    assert.ok(ordered, `hits are not in total order at ${index}`);
  }
}

test("search ranks through the core pipeline and repeats byte for byte", (t) => {
  const box = sandbox(t);
  const id = initProject(box.project, box.home);
  const envelope = runJson(box.project, box.home, ["search", "route", "middleware"]);
  assert.equal(envelope.snapshotId, id);
  assert.equal(envelope.data.query, "route middleware");
  assert.equal(envelope.data.rankingVersion, "bm25-v1");
  assert.equal(envelope.data.limit, 10);
  assert.deepEqual(envelope.data.filters, { skill: null, source: null });
  assert.ok(envelope.data.totalHits >= envelope.data.hits.length);
  assert.ok(envelope.data.hits.length > 0);
  assert.ok(envelope.data.hits.length <= 10);
  assertRankingOrder(envelope.data.hits);
  for (const hit of envelope.data.hits) {
    assert.deepEqual(Object.keys(hit), [
      "chunkId",
      "documentId",
      "ordinal",
      "score",
      "skill",
      "source",
      "sourcePriority",
      "sourceIds",
      "licence",
    ]);
    assert.equal(hit.chunkId, `${hit.documentId}#${hit.ordinal}`);
    assert.equal(hit.ordinal, 0);
    assert.deepEqual(hit.sourceIds, sortedCopy(hit.sourceIds));
  }
  assertNoHostPaths(JSON.stringify(envelope), box);
  assert.deepEqual(Object.keys(envelope.data), [
    "query",
    "filters",
    "rankingVersion",
    "totalHits",
    "limit",
    "hits",
    "pack",
  ]);
  assertRepeatable(box.project, box.home, ["search", "route", "middleware", "--json"]);
  assertRepeatable(box.project, box.home, ["search", "route", "middleware"]);

  const empty = runJson(box.project, box.home, ["search", ""]);
  assert.equal(empty.data.totalHits, 0);
  assert.deepEqual(empty.data.hits, []);
  assert.equal(empty.data.pack, null);
  const unknown = runJson(box.project, box.home, ["search", "zzzznotpresent"]);
  assert.deepEqual(unknown.data.hits, []);
});

test("search --limit validates its range and keeps totalHits stable", (t) => {
  const box = sandbox(t);
  initProject(box.project, box.home);
  const one = runJson(box.project, box.home, ["search", "route", "--limit", "1"]);
  const fifty = runJson(box.project, box.home, ["search", "route", "--limit", "50"]);
  assert.equal(one.data.limit, 1);
  assert.equal(fifty.data.limit, 50);
  assert.ok(one.data.hits.length <= 1);
  assert.ok(fifty.data.hits.length <= 50);
  assert.equal(one.data.totalHits, fifty.data.totalHits);
  const duplicate = run(box.project, box.home, ["search", "route", "--limit", "1", "--limit", "2"]);
  assert.equal(duplicate.status, 2);
  assert.match(duplicate.stderr, /USAGE_DUPLICATE_OPTION/);
  for (const value of ["0", "51", "abc", "1.5", "01", "1e2", ""]) {
    const result = run(box.project, box.home, ["search", "route", "--limit", value]);
    assert.equal(result.status, 2, `--limit ${value}`);
    assert.match(result.stderr, value === "" ? /USAGE_EMPTY_VALUE/ : /USAGE_INVALID_LIMIT/);
  }
  // A dash value is consumed by the parser as a missing value, never as -1.
  const negative = run(box.project, box.home, ["search", "route", "--limit", "-1"]);
  assert.equal(negative.status, 2);
  assert.match(negative.stderr, /USAGE_MISSING_VALUE/);
});

test("search --max-tokens validates its range and respects one token short", (t) => {
  const box = sandbox(t);
  initProject(box.project, box.home);
  const full = runJson(box.project, box.home, [
    "search", "routing", "--source", "vue-router-docs", "--limit", "1", "--max-tokens", "32000",
  ]);
  assert.equal(full.data.pack.packed.length, 1);
  const cost = full.data.pack.packed[0].totalTokens;
  assert.ok(cost >= 65 && cost <= 32000, `cost ${cost} must allow cost-1 >= 64`);
  assert.equal(full.data.pack.usedTokens, cost);
  assert.equal(full.data.pack.remainingTokens, 32000 - cost);

  const exact = runJson(box.project, box.home, ["search", "routing", "--source", "vue-router-docs", "--limit", "1", "--max-tokens", String(cost)]);
  assert.equal(exact.data.pack.packed.length, 1);
  assert.equal(exact.data.pack.usedTokens, cost);
  assert.equal(exact.data.pack.remainingTokens, 0);

  const short = runJson(box.project, box.home, ["search", "routing", "--source", "vue-router-docs", "--limit", "1", "--max-tokens", String(cost - 1)]);
  assert.equal(short.data.pack.packed.length, 0);
  assert.equal(short.data.pack.reason, "BUDGET_INSUFFICIENT");
  assert.ok(short.data.pack.usedTokens <= cost - 1);

  const noHits = runJson(box.project, box.home, ["search", "zzzznotpresent", "--max-tokens", "64"]);
  assert.equal(noHits.data.pack.reason, "NO_HITS");
  assert.deepEqual(noHits.data.pack.packed, []);

  for (const value of ["63", "32001", "abc", "64.0", "0"]) {
    const result = run(box.project, box.home, ["search", "route", "--max-tokens", value]);
    assert.equal(result.status, 2, `--max-tokens ${value}`);
    assert.match(result.stderr, /USAGE_INVALID_MAX_TOKENS/);
  }
  for (const value of ["64", "32000"]) {
    const envelope = runJson(box.project, box.home, ["search", "route", "--max-tokens", value]);
    assert.equal(envelope.data.pack.maxTokens, Number(value));
    assert.ok(envelope.data.pack.usedTokens <= Number(value));
  }
});

test("search filters by skill and source before limiting", (t) => {
  const box = sandbox(t);
  initProject(box.project, box.home);

  // The unfiltered top hit is not the vue-core document, so a filter applied
  // after the limit would return nothing instead of it.
  const unfiltered = runJson(box.project, box.home, ["search", "value", "--limit", "1"]);
  assert.notEqual(unfiltered.data.hits[0]?.documentId, "sources/content/vue-core/packages/runtime-core/src/ref.ts.txt");
  const filtered = runJson(box.project, box.home, ["search", "value", "--source", "vue-core", "--limit", "1"]);
  assert.equal(filtered.data.hits.length, 1);
  assert.equal(filtered.data.hits[0].documentId, "sources/content/vue-core/packages/runtime-core/src/ref.ts.txt");
  assert.equal(filtered.data.totalHits, 1);

  // A multi-source document matches every source it cites, not only the first.
  const multi = runJson(box.project, box.home, ["search", "routing", "--source", "vue-router-docs"]);
  assert.ok(multi.data.hits.some((hit) => hit.documentId === "skills/nuxt-routing/SKILL.md"));

  const bySkill = runJson(box.project, box.home, ["search", "route", "--skill", "nuxt-routing"]);
  assert.ok(bySkill.data.hits.length > 0);
  for (const hit of bySkill.data.hits) assert.equal(hit.skill, "nuxt-routing");

  const combined = runJson(box.project, box.home, ["search", "route", "--skill", "nuxt-routing", "--source", "vue-router-docs"]);
  for (const hit of combined.data.hits) {
    assert.equal(hit.skill, "nuxt-routing");
    assert.ok(hit.sourceIds.includes("vue-router-docs"));
  }

  // Query filters and flags are ANDed, never unioned.
  const contradictory = runJson(box.project, box.home, ["search", "route skill:nuxt-routing", "--skill", "nuxt-super-skills"]);
  assert.deepEqual(contradictory.data.hits, []);

  const unknown = runJson(box.project, box.home, ["search", "route", "--source", "no-such-source"]);
  assert.deepEqual(unknown.data.hits, []);
  assert.equal(unknown.data.totalHits, 0);
});

test("source: query filters and --source flags are exact and equivalent", (t) => {
  const box = sandbox(t);
  initProject(box.project, box.home);
  const flag = runJson(box.project, box.home, ["search", "pages", "--source", "vue-router-docs"]);
  const query = runJson(box.project, box.home, ["search", "pages source:vue-router-docs"]);
  const both = runJson(box.project, box.home, [
    "search", "pages source:vue-router-docs", "--source", "vue-router-docs",
  ]);
  assert.deepEqual(query.data.hits, flag.data.hits);
  assert.equal(query.data.totalHits, flag.data.totalHits);
  assert.deepEqual(both.data.hits, flag.data.hits);
  assert.ok(
    flag.data.hits.some((hit) => hit.documentId === "skills/nuxt-routing/SKILL.md"),
    "a multi-source document must match every source it cites",
  );

  // Two different required sources are an AND: no document can satisfy both.
  const contradictory = runJson(box.project, box.home, [
    "search", "pages source:vue-router-docs", "--source", "vue-core",
  ]);
  assert.deepEqual(contradictory.data.hits, []);
  assert.equal(contradictory.data.totalHits, 0);
});

test("search rejects invalid filter values", (t) => {
  const box = sandbox(t);
  initProject(box.project, box.home);
  for (const argv of [
    ["search", "route", "--skill", "x".repeat(513)],
    ["search", "route", "--source", " leading"],
    ["search", "route", "--skill", "trailing "],
    ["search", "route", "--skill", ""],
  ]) {
    const result = run(box.project, box.home, argv);
    assert.equal(result.status, 2, argv.join(" "));
    assert.match(result.stderr, /USAGE_(INVALID_FILTER|EMPTY_VALUE)/);
  }
});

test("search rejects an invalid or missing query", (t) => {
  const box = sandbox(t);
  initProject(box.project, box.home);
  const missing = run(box.project, box.home, ["search"]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /USAGE_QUERY_REQUIRED/);

  const cases = [
    [["search", "x".repeat(513)], "QUERY_TOO_LONG"],
    [["search", "--", "-negated"], "QUERY_UNSUPPORTED_OPERATOR"],
    [["search", "foo:bar"], "QUERY_UNKNOWN_FIELD"],
    [["search", "skill:a skill:b"], "QUERY_DUPLICATE_FILTER"],
    [["search", "__proto__:x"], "QUERY_FORBIDDEN_KEY"],
    [["search", "\"quoted phrase\""], "QUERY_UNSUPPORTED_OPERATOR"],
  ];
  for (const [argv, code] of cases) {
    const envelope = runJson(box.project, box.home, argv, 2);
    assert.equal(envelope.error.code, code, argv.join(" "));
    assert.equal(envelope.error.exitCode, 2);
  }
});

/* ------------------------------------------------------------------ */
/* cross-cutting                                                       */
/* ------------------------------------------------------------------ */

test("command options stay scoped to their command", (t) => {
  const box = sandbox(t);
  initProject(box.project, box.home);
  for (const argv of [
    ["list", "--limit", "1"],
    ["search", "route", "--kind", "skill"],
    ["get", "skills/SKILL.md", "--max-tokens", "64"],
    ["get", "skills/SKILL.md", "--limit", "1"],
  ]) {
    const result = run(box.project, box.home, argv);
    assert.equal(result.status, 2, argv.join(" "));
    assert.match(result.stderr, /USAGE_OPTION_NOT_ALLOWED/, argv.join(" "));
  }
});

test("--quiet suppresses the human summary but never JSON or errors", (t) => {
  const box = sandbox(t);
  initProject(box.project, box.home);
  const quiet = run(box.project, box.home, ["list", "--quiet"]);
  assert.equal(quiet.status, 0);
  assert.equal(quiet.stdout, "");
  const json = runJson(box.project, box.home, ["list", "--quiet"]);
  assert.equal(json.ok, true);
  const error = run(box.project, box.home, ["get", "missing.md", "--quiet"]);
  assert.equal(error.status, 3);
  assert.match(error.stderr, /NOT_FOUND_DOCUMENT/);
});

test("human and JSON renderings agree on every command", (t) => {
  const box = sandbox(t);
  initProject(box.project, box.home);

  const listJson = runJson(box.project, box.home, ["list", "--kind", "document"]);
  const listHuman = run(box.project, box.home, ["list", "--kind", "document"]);
  const humanIds = listHuman.stdout.trimEnd().split("\n").map((line) => line.split("  ")[0]);
  assert.deepEqual(humanIds, idsOf(listJson.data.items));

  const getJson = runJson(box.project, box.home, ["get", "skills/SKILL.md"]);
  const getHuman = run(box.project, box.home, ["get", "skills/SKILL.md"]);
  assert.ok(getHuman.stdout.includes(getJson.data.documentId));
  assert.ok(getHuman.stdout.includes(`licence: ${getJson.data.licence}`));
  for (const citation of getJson.data.citations) assert.ok(getHuman.stdout.includes(citation));

  const searchJson = runJson(box.project, box.home, ["search", "route", "--limit", "3", "--max-tokens", "32000"]);
  const searchHuman = run(box.project, box.home, ["search", "route", "--limit", "3", "--max-tokens", "32000"]);
  for (const hit of searchJson.data.hits) assert.ok(searchHuman.stdout.includes(hit.chunkId));
  const packedLines = searchHuman.stdout.split("\n").filter((line) => line.startsWith("packed: "));
  assert.equal(packedLines.length, searchJson.data.pack.packedCount);
  assert.match(searchHuman.stdout, new RegExp(`total: ${searchJson.data.totalHits}  limit: 3`));
});
