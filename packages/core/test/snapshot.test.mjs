import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  FsSafeError,
  JsonError,
  SnapshotError,
  buildSnapshot,
  canonicalJson,
  commitSnapshot,
  createSnapshotManifest,
  createSnapshotMeta,
  discardStagedSnapshot,
  isFsSafeError,
  isJsonError,
  isSnapshotError,
  listSnapshots,
  parseJsonStrict,
  parseSnapshotManifest,
  readSnapshotManifest,
  serializeSnapshotManifest,
  sha256,
  snapshotDirectoryName,
  snapshotId,
  snapshotIdFromDirectoryName,
  stageSnapshot,
  validateSnapshotManifest,
  verifySnapshot,
  writeFileExclusive,
} from "../dist/index.js";

const FIXTURE_ROOT = fileURLToPath(new URL("./fixtures/corpus/", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const BUILD_SCRIPT = join(REPO_ROOT, "scripts/build-snapshot.mjs");
const VERIFY_SCRIPT = join(REPO_ROOT, "scripts/verify-snapshot.mjs");
const CORE_ENTRY = join(REPO_ROOT, "packages/core/dist/index.js");
const HAS_ROOT_SCRIPTS = existsSync(BUILD_SCRIPT) && existsSync(VERIFY_SCRIPT);
const NO_SCRIPTS = "repository-root scripts are not part of the isolated core workspace";

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function tempDir(t, prefix = "nuxt-skills-snapshot-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function copyCorpus(t) {
  const destination = join(tempDir(t), "corpus");
  cpSync(FIXTURE_ROOT, destination, { recursive: true });
  return destination;
}

function fixtureStore(t) {
  return join(tempDir(t), "store");
}

function stagingEntries(store) {
  try {
    return readdirSync(join(store, ".staging")).sort();
  } catch {
    return [];
  }
}

function readText(path) {
  return readFileSync(path, "utf8");
}

function manifestObject(directory) {
  return JSON.parse(readText(join(directory, "manifest.json")));
}

function writeManifestObject(directory, object) {
  writeFileSync(join(directory, "manifest.json"), canonicalJson(object));
}

function flipByte(path, offset = 0) {
  const data = readFileSync(path);
  assert.ok(data.byteLength > offset, `${path} is long enough`);
  data[offset] = data[offset] === 0x41 ? 0x42 : 0x41;
  writeFileSync(path, data);
}

function expectSnapshotError(fn, code, check = () => {}) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof SnapshotError, `expected SnapshotError, got ${String(error)}`);
    assert.ok(isSnapshotError(error));
    assert.equal(error.code, code);
    check(error);
    return error;
  }
  return assert.fail(`expected ${code} to be thrown`);
}

function expectJsonError(fn, code, check = () => {}) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof JsonError, `expected JsonError, got ${String(error)}`);
    assert.ok(isJsonError(error));
    assert.equal(error.code, code);
    check(error);
    return error;
  }
  return assert.fail(`expected ${code} to be thrown`);
}

function expectFsError(fn, code) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof FsSafeError, `expected FsSafeError, got ${String(error)}`);
    assert.ok(isFsSafeError(error));
    assert.equal(error.code, code);
    return error;
  }
  return assert.fail(`expected ${code} to be thrown`);
}

function runNodeBounded(code, timeout = 5000) {
  return spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", timeout });
}

function buildFixture(store, corpusRoot = FIXTURE_ROOT, meta) {
  return buildSnapshot({
    corpusRoot,
    storeDir: store,
    ...(meta === undefined ? {} : { meta }),
  });
}

function copyBuiltSnapshot(t) {
  const store = fixtureStore(t);
  const result = buildFixture(store);
  const copy = join(tempDir(t), "snapshot-copy");
  cpSync(result.directory, copy, { recursive: true });
  return { store, result, copy };
}

function runScript(script, args = []) {
  return spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
}

function jsonOutput(result) {
  assert.equal(result.error, undefined, String(result.error));
  try {
    return JSON.parse(result.stdout);
  } catch {
    return assert.fail(`expected JSON output, got: ${result.stdout}\n${result.stderr}`);
  }
}

/* ------------------------------------------------------------------ */
/* Canonical JSON                                                      */
/* ------------------------------------------------------------------ */

test("canonical JSON sorts object keys and preserves explicit array order", () => {
  const first = { b: 1, a: { d: 4, c: 3 } };
  const second = { a: { c: 3, d: 4 }, b: 1 };
  assert.equal(canonicalJson(first), '{"a":{"c":3,"d":4},"b":1}');
  assert.equal(canonicalJson(first), canonicalJson(second));
  assert.equal(canonicalJson([2, 1]), "[2,1]");
  assert.notEqual(canonicalJson([2, 1]), canonicalJson([1, 2]));
  assert.equal(canonicalJson([[1, 2], [3]]), "[[1,2],[3]]");
});

test("canonical JSON escapes strings deterministically and round-trips", () => {
  const values = ["plain", "quote\"backslash\\", "line\nbreak\t", "áéí", "\uD800", "\u0000\u001f\u007f"];
  for (const value of values) {
    const text = canonicalJson(value);
    assert.equal(parseJsonStrict(text), value);
  }
  assert.equal(canonicalJson("\uD800"), '"\\ud800"');
  assert.equal(canonicalJson(-0), "0");
  assert.equal(canonicalJson(1e21), "1e+21");
});

test("canonical JSON rejects values outside the JSON domain", () => {
  for (const value of [NaN, Infinity, -Infinity]) {
    expectJsonError(() => canonicalJson(value), "JSON_NON_FINITE_NUMBER");
  }
  for (const value of [undefined, () => {}, Symbol("s"), 1n, new Map(), new Date(0)]) {
    expectJsonError(() => canonicalJson(value), "JSON_UNSUPPORTED_VALUE");
  }
  const sparse = new Array(3);
  sparse[0] = 1;
  sparse[2] = 3;
  expectJsonError(() => canonicalJson(sparse), "JSON_UNSUPPORTED_VALUE");
  expectJsonError(() => canonicalJson({ a: undefined }), "JSON_UNSUPPORTED_VALUE");
  const accessor = {};
  Object.defineProperty(accessor, "a", { enumerable: true, get: () => 1 });
  expectJsonError(() => canonicalJson(accessor), "JSON_UNSUPPORTED_VALUE");
  const deep = "[".repeat(40) + "]".repeat(40);
  expectJsonError(() => canonicalJson(JSON.parse(deep)), "JSON_TOO_DEEP");
});

test("canonical JSON handles prototypes and hostile keys safely", () => {
  const parsed = JSON.parse('{"__proto__":{"polluted":true}}');
  expectJsonError(() => canonicalJson(parsed), "JSON_UNSAFE_KEY");
  expectJsonError(() => canonicalJson({ constructor: 1 }), "JSON_UNSAFE_KEY");
  expectJsonError(() => canonicalJson({ prototype: 1 }), "JSON_UNSAFE_KEY");
  assert.equal({}.polluted, undefined);
  assert.equal(Object.getPrototypeOf({}), Object.prototype);

  const nullPrototype = Object.create(null);
  nullPrototype.a = 1;
  assert.equal(canonicalJson(nullPrototype), '{"a":1}');
  expectJsonError(() => canonicalJson(Object.create({ inherited: 1 })), "JSON_UNSUPPORTED_VALUE");
});

test("strict JSON parsing rejects duplicates, overflow numbers and unsafe keys", () => {
  expectJsonError(() => parseJsonStrict('{"a":1,"a":2}'), "JSON_DUPLICATE_KEY");
  expectJsonError(() => parseJsonStrict("1e400"), "JSON_NON_FINITE_NUMBER");
  expectJsonError(() => parseJsonStrict('{"__proto__":1}'), "JSON_UNSAFE_KEY");
  expectJsonError(() => parseJsonStrict(""), "JSON_INVALID");
  expectJsonError(() => parseJsonStrict("{"), "JSON_INVALID");
  expectJsonError(() => parseJsonStrict("[".repeat(40) + "]".repeat(40)), "JSON_TOO_DEEP");
  expectJsonError(() => parseJsonStrict('"1234567890"', { maxBytes: 4 }), "JSON_TOO_LARGE");
  assert.deepEqual(parseJsonStrict('{"b":2,"a":[1,true,null]}'), { b: 2, a: [1, true, null] });
});

/* ------------------------------------------------------------------ */
/* Manifest and ID                                                     */
/* ------------------------------------------------------------------ */

test("snapshot IDs are sha256 of the canonical manifest", (t) => {
  const result = buildFixture(fixtureStore(t));
  const manifest = readSnapshotManifest(result.directory);
  assert.match(result.id, /^sha256:[0-9a-f]{64}$/);
  assert.equal(result.id, `sha256:${sha256(serializeSnapshotManifest(manifest))}`);
  assert.equal(result.id, snapshotId(manifest));
  assert.equal(snapshotDirectoryName(result.id), `sha256-${result.id.slice(7)}`);
  assert.equal(snapshotIdFromDirectoryName(snapshotDirectoryName(result.id)), result.id);
  assert.equal(snapshotIdFromDirectoryName("not-a-snapshot"), null);
  expectSnapshotError(() => snapshotDirectoryName("sha256:ABC"), "SNAPSHOT_ID_INVALID");
});

test("manifest identity ignores insertion order but keeps explicit array order", (t) => {
  const result = buildFixture(fixtureStore(t));
  const manifest = readSnapshotManifest(result.directory);

  const reorderedKeys = {};
  for (const key of ["units", "sources", "schema"]) reorderedKeys[key] = manifest[key];
  assert.equal(snapshotId(reorderedKeys), result.id);

  const reversedUnits = [...manifest.units].reverse();
  assert.notEqual(snapshotId({ ...manifest, units: reversedUnits }), result.id);

  const normalized = createSnapshotManifest({ sources: [...manifest.sources].reverse(), units: reversedUnits });
  assert.equal(snapshotId(normalized), result.id);

  const [first] = manifest.units;
  assert.ok(first);
  const reversedSourceIds = createSnapshotManifest({
    sources: manifest.sources,
    units: manifest.units.map((unit) =>
      unit.path === first.path ? { ...unit, sourceIds: [...unit.sourceIds].reverse() } : unit,
    ),
  });
  assert.equal(snapshotId(reversedSourceIds), result.id);
});

test("meta.json is operational metadata and never affects identity", (t) => {
  const storeA = fixtureStore(t);
  const storeB = fixtureStore(t);
  const first = buildFixture(storeA, FIXTURE_ROOT, { createdAt: "2026-01-01T00:00:00.000Z", toolVersion: "1.0.0" });
  const second = buildFixture(storeB, FIXTURE_ROOT, { createdAt: "2026-02-02T02:02:02.000Z", toolVersion: "9.9.9" });
  assert.equal(first.id, second.id);
  assert.deepEqual(
    readFileSync(join(first.directory, "manifest.json")),
    readFileSync(join(second.directory, "manifest.json")),
  );
  assert.notDeepEqual(
    readFileSync(join(first.directory, "meta.json")),
    readFileSync(join(second.directory, "meta.json")),
  );

  const before = readSnapshotManifest(first.directory);
  writeFileSync(join(first.directory, "meta.json"), '{"anything":true}\n');
  assert.equal(snapshotId(before), first.id);
  assert.equal(verifySnapshot({ directory: first.directory }).id, first.id);
  unlinkSync(join(first.directory, "meta.json"));
  assert.equal(verifySnapshot({ directory: first.directory }).id, first.id);
});

test("meta timestamps are exact UTC calendar values", () => {
  for (const value of ["2026-12-15T00:00:00Z", "2026-12-15T23:59:59.999Z", "2028-02-29T12:30:45.123Z"]) {
    assert.equal(createSnapshotMeta({ createdAt: value }).createdAt, value);
  }
  const invalid = [
    "2026-02-30T00:00:00Z",
    "2026-12-15T24:00:00Z",
    "2026-12-15T23:60:00Z",
    "2026-12-15T23:59:60Z",
    "2026-13-01T00:00:00Z",
    "2027-02-29T00:00:00Z",
    "2026-12-15T00:00:00.0000Z",
    "2026-12-15T00:00:00",
    "2026-12-15T00:00:00Z\n",
  ];
  for (const value of invalid) {
    expectSnapshotError(() => createSnapshotMeta({ createdAt: value }), "SNAPSHOT_META_INVALID");
  }
});

test("a manifest that is not canonical is rejected", (t) => {
  const result = buildFixture(fixtureStore(t));
  const text = readText(join(result.directory, "manifest.json"));
  expectSnapshotError(() => parseSnapshotManifest(`${JSON.stringify(JSON.parse(text), null, 2)}\n`), "SNAPSHOT_MANIFEST_NOT_CANONICAL");
  expectSnapshotError(() => parseSnapshotManifest(`${text}\n`), "SNAPSHOT_MANIFEST_NOT_CANONICAL");
  const reordered = JSON.parse(text);
  const shuffled = {};
  for (const key of ["units", "sources", "schema"]) shuffled[key] = reordered[key];
  expectSnapshotError(() => parseSnapshotManifest(JSON.stringify(shuffled)), "SNAPSHOT_MANIFEST_NOT_CANONICAL");
  assert.equal(parseSnapshotManifest(text).units.length, result.unitCount);
});

test("manifest read failures keep their documented codes", (t) => {
  const empty = join(tempDir(t), "snapshot");
  mkdirSync(empty);
  expectSnapshotError(() => verifySnapshot({ directory: empty }), "SNAPSHOT_MANIFEST_MISSING");

  const linked = copyBuiltSnapshot(t);
  const manifestPath = join(linked.result.directory, "manifest.json");
  const outside = join(tempDir(t), "outside-manifest.json");
  writeFileSync(outside, readText(manifestPath));
  unlinkSync(manifestPath);
  symlinkSync(outside, manifestPath);
  expectSnapshotError(
    () => verifySnapshot({ directory: linked.result.directory }),
    "SNAPSHOT_SYMLINK_NOT_ALLOWED",
  );

  const directoryManifest = copyBuiltSnapshot(t);
  const directoryPath = join(directoryManifest.result.directory, "manifest.json");
  unlinkSync(directoryPath);
  mkdirSync(directoryPath);
  expectSnapshotError(
    () => verifySnapshot({ directory: directoryManifest.result.directory }),
    "SNAPSHOT_MANIFEST_INVALID",
  );
});

test("a FIFO manifest cannot hang verification or commit", (t) => {
  if (process.platform === "win32") {
    t.skip("mkfifo is not available on Windows");
    return;
  }
  const source = buildFixture(fixtureStore(t));
  const snapshot = join(tempDir(t), "snapshot");
  mkdirSync(snapshot);
  execFileSync("mkfifo", [join(snapshot, "manifest.json")]);

  const verifyCode = `import { verifySnapshot } from ${JSON.stringify(CORE_ENTRY)};
try {
  verifySnapshot({ directory: ${JSON.stringify(snapshot)} });
  console.log("NO_ERROR");
} catch (error) {
  console.log(String(error.name) + ":" + String(error.code));
}`;
  const verified = runNodeBounded(verifyCode);
  assert.equal(verified.error, undefined, "verifySnapshot must not time out on a FIFO");
  assert.equal(verified.status, 0, verified.stderr);
  assert.equal(verified.stdout.trim(), "SnapshotError:SNAPSHOT_MANIFEST_INVALID");

  const store = fixtureStore(t);
  mkdirSync(join(store, ".staging"), { recursive: true });
  const staging = join(store, ".staging", "stage.fifo");
  mkdirSync(staging);
  execFileSync("mkfifo", [join(staging, "manifest.json")]);
  const commitCode = `import { commitSnapshot } from ${JSON.stringify(CORE_ENTRY)};
try {
  commitSnapshot({
    id: ${JSON.stringify(source.id)},
    storeDir: ${JSON.stringify(store)},
    stagingDirectory: ${JSON.stringify(staging)},
    manifest: null,
    unitCount: 0,
    byteCount: 0,
  });
  console.log("NO_ERROR");
} catch (error) {
  console.log(String(error.name) + ":" + String(error.code));
}`;
  const committed = runNodeBounded(commitCode);
  assert.equal(committed.error, undefined, "commitSnapshot must not time out on a FIFO");
  assert.equal(committed.status, 0, committed.stderr);
  assert.equal(committed.stdout.trim(), "SnapshotError:SNAPSHOT_MANIFEST_INVALID");
});

test("malformed and hostile manifests fail closed", (t) => {
  const { copy } = copyBuiltSnapshot(t);
  const base = manifestObject(copy);

  const cases = [
    ["unknown root field", (object) => { object.extra = true; }, "SNAPSHOT_MANIFEST_INVALID"],
    ["missing schema", (object) => { delete object.schema; }, "SNAPSHOT_MANIFEST_INVALID"],
    ["wrong schema name", (object) => { object.schema.name = "other"; }, "SNAPSHOT_MANIFEST_INVALID"],
    ["wrong schema version", (object) => { object.schema.version = 2; }, "SNAPSHOT_MANIFEST_INVALID"],
    ["duplicate unit path", (object) => { object.units[1].path = object.units[0].path; }, "SNAPSHOT_UNIT_DUPLICATE"],
    ["unsorted units", (object) => { [object.units[0], object.units[1]] = [object.units[1], object.units[0]]; }, "SNAPSHOT_UNIT_DUPLICATE"],
    ["bad hash", (object) => { object.units[0].sha256 = "xyz"; }, "SNAPSHOT_MANIFEST_INVALID"],
    ["negative bytes", (object) => { object.units[0].bytes = -1; }, "SNAPSHOT_MANIFEST_INVALID"],
    ["fractional bytes", (object) => { object.units[0].bytes = 1.5; }, "SNAPSHOT_MANIFEST_INVALID"],
    ["bad kind", (object) => { object.units[0].kind = "chunk"; }, "SNAPSHOT_MANIFEST_INVALID"],
    ["duplicate source id", (object) => { object.sources[1].id = object.sources[0].id; }, "SNAPSHOT_MANIFEST_INVALID"],
    ["unknown unit source", (object) => { object.units[0].sourceIds = ["unknown-source"]; }, "SNAPSHOT_SOURCE_MISMATCH"],
    ["source unit outside pin", (object) => {
      const source = object.units.find((unit) => unit.kind === "source");
      source.path = "sources/content/zzz.txt";
    }, "SNAPSHOT_SOURCE_MISMATCH"],
    ["traversal path", (object) => { object.units[0].path = "../escape.md"; }, "SNAPSHOT_UNSAFE_PATH"],
    ["windows separator", (object) => { object.units[0].path = "content\\\\skills\\\\SKILL.md"; }, "SNAPSHOT_UNSAFE_PATH"],
    ["drive letter", (object) => { object.units[0].path = "C:/escape.md"; }, "SNAPSHOT_UNSAFE_PATH"],
    ["absolute path", (object) => { object.units[0].path = "/etc/passwd"; }, "SNAPSHOT_UNSAFE_PATH"],
    ["NUL path", (object) => { object.units[0].path = "content/skills/SKILL.md\\u0000"; }, "SNAPSHOT_UNSAFE_PATH"],
    ["parent segment", (object) => { object.units[0].path = "content/../escape.md"; }, "SNAPSHOT_UNSAFE_PATH"],
  ];
  for (const [label, mutate, code] of cases) {
    const object = structuredClone(base);
    mutate(object);
    expectSnapshotError(() => parseSnapshotManifest(canonicalJson(object)), code, (error) => {
      assert.ok(error.message.length > 0, label);
    });
  }

  expectSnapshotError(() => parseSnapshotManifest('{"schema":1,"schema":2}'), "SNAPSHOT_MANIFEST_MALFORMED");
  expectSnapshotError(() => parseSnapshotManifest('{"__proto__":1}'), "SNAPSHOT_MANIFEST_MALFORMED");
  expectSnapshotError(() => parseSnapshotManifest("not json"), "SNAPSHOT_MANIFEST_MALFORMED");
  expectSnapshotError(() => validateSnapshotManifest(null), "SNAPSHOT_MANIFEST_INVALID");
});

/* ------------------------------------------------------------------ */
/* Build, verify and atomicity                                         */
/* ------------------------------------------------------------------ */

test("build and verify the fixture snapshot", (t) => {
  const store = fixtureStore(t);
  const result = buildFixture(store);
  assert.equal(result.created, true);
  assert.match(result.id, /^sha256:[0-9a-f]{64}$/);
  assert.equal(result.unitCount, 12);
  assert.equal(result.sourceCount, 5);
  assert.ok(result.byteCount > 0);
  assert.equal(result.directory, join(store, snapshotDirectoryName(result.id)));
  assert.ok(existsSync(join(result.directory, "manifest.json")));
  assert.ok(existsSync(join(result.directory, "meta.json")));
  assert.equal(stagingEntries(store).length, 0);

  const verification = verifySnapshot({ directory: result.directory, expectedId: result.id });
  assert.equal(verification.id, result.id);
  assert.equal(verification.unitCount, 12);
  assert.equal(verification.sourceCount, 5);
  assert.equal(verification.byteCount, result.byteCount);
  assert.equal(verification.directoryName, snapshotDirectoryName(result.id));

  const listed = listSnapshots(store);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.id, result.id);
});

test("repeat builds are deterministic and idempotent", (t) => {
  const store = fixtureStore(t);
  const first = buildFixture(store);
  const second = buildFixture(store);
  assert.equal(first.id, second.id);
  assert.equal(second.created, false);
  assert.equal(listSnapshots(store).length, 1);
  assert.equal(stagingEntries(store).length, 0);

  const other = fixtureStore(t);
  const third = buildFixture(other);
  assert.equal(third.id, first.id);
  assert.deepEqual(
    readFileSync(join(first.directory, "manifest.json")),
    readFileSync(join(third.directory, "manifest.json")),
  );
});

test("a changed unit fails old verification and rebuilding gives a new ID", (t) => {
  const store = fixtureStore(t);
  const original = buildFixture(store);
  const manifest = readSnapshotManifest(original.directory);
  const unit = manifest.units.find((candidate) => candidate.kind === "skill");
  assert.ok(unit);
  flipByte(join(original.directory, unit.path));
  expectSnapshotError(
    () => verifySnapshot({ directory: original.directory, expectedId: original.id }),
    "SNAPSHOT_UNIT_HASH_MISMATCH",
  );

  const alteredCorpus = copyCorpus(t);
  const skillPath = join(alteredCorpus, unit.path.slice("content/".length));
  flipByte(skillPath, readFileSync(skillPath).byteLength - 2);
  const rebuilt = buildFixture(join(tempDir(t), "store"), alteredCorpus);
  assert.notEqual(rebuilt.id, original.id);
});

test("missing, extra and duplicate units are rejected", (t) => {
  const { store, result } = copyBuiltSnapshot(t);
  const manifest = readSnapshotManifest(result.directory);

  const missing = [...manifest.units][0];
  assert.ok(missing);
  unlinkSync(join(result.directory, missing.path));
  expectSnapshotError(
    () => verifySnapshot({ directory: result.directory }),
    "SNAPSHOT_UNIT_MISSING",
    (error) => assert.equal(error.path, missing.path),
  );
  assert.equal(listSnapshots(store).length, 1);
});

test("extra files and directories are rejected", (t) => {
  const { result } = copyBuiltSnapshot(t);
  writeFileSync(join(result.directory, "content", "extra.md"), "extra\n");
  expectSnapshotError(() => verifySnapshot({ directory: result.directory }), "SNAPSHOT_UNIT_EXTRA", (error) => {
    assert.equal(error.path, "content/extra.md");
  });
  unlinkSync(join(result.directory, "content", "extra.md"));
  mkdirSync(join(result.directory, "content", "empty-directory"));
  expectSnapshotError(() => verifySnapshot({ directory: result.directory }), "SNAPSHOT_UNIT_EXTRA", (error) => {
    assert.equal(error.path, "content/empty-directory");
  });
});

test("unit hash, size and text metadata are verified", (t) => {
  const { result, copy } = copyBuiltSnapshot(t);
  const manifest = readSnapshotManifest(copy);
  const unit = manifest.units.find((candidate) => candidate.bytes > 1);
  assert.ok(unit);

  flipByte(join(result.directory, unit.path));
  expectSnapshotError(() => verifySnapshot({ directory: result.directory }), "SNAPSHOT_UNIT_HASH_MISMATCH");

  const truncated = readFileSync(join(copy, unit.path)).subarray(0, 1);
  writeFileSync(join(copy, unit.path), truncated);
  expectSnapshotError(() => verifySnapshot({ directory: copy }), "SNAPSHOT_UNIT_SIZE_MISMATCH");

  const { copy: textCopy } = copyBuiltSnapshot(t);
  const textObject = manifestObject(textCopy);
  const textUnit = textObject.units.find((candidate) => candidate.text === true);
  assert.ok(textUnit);
  textUnit.text = false;
  writeManifestObject(textCopy, textObject);
  expectSnapshotError(() => verifySnapshot({ directory: textCopy }), "SNAPSHOT_MANIFEST_INVALID");
});

test("symlinks and special files are rejected", (t) => {
  const { result } = copyBuiltSnapshot(t);
  const manifest = readSnapshotManifest(result.directory);
  const unit = manifest.units[0];
  assert.ok(unit);
  const outside = join(tempDir(t), "outside.txt");
  writeFileSync(outside, "outside\n");
  unlinkSync(join(result.directory, unit.path));
  symlinkSync(outside, join(result.directory, unit.path));
  expectSnapshotError(() => verifySnapshot({ directory: result.directory }), "SNAPSHOT_SYMLINK_NOT_ALLOWED");

  const second = copyBuiltSnapshot(t);
  symlinkSync(outside, join(second.result.directory, "content", "link.md"));
  expectSnapshotError(() => verifySnapshot({ directory: second.result.directory }), "SNAPSHOT_SYMLINK_NOT_ALLOWED");

  if (process.platform !== "win32") {
    const third = copyBuiltSnapshot(t);
    const fifo = join(third.result.directory, "content", "pipe");
    execFileSync("mkfifo", [fifo]);
    expectSnapshotError(() => verifySnapshot({ directory: third.result.directory }), "SNAPSHOT_UNIT_NOT_REGULAR");
  }

  const fourth = copyBuiltSnapshot(t);
  const directoryUnit = readSnapshotManifest(fourth.result.directory).units[0];
  assert.ok(directoryUnit);
  unlinkSync(join(fourth.result.directory, directoryUnit.path));
  mkdirSync(join(fourth.result.directory, directoryUnit.path));
  expectSnapshotError(() => verifySnapshot({ directory: fourth.result.directory }), "SNAPSHOT_UNIT_EXTRA");
});

test("path attacks and unsafe on-disk names are rejected", (t) => {
  const { result } = copyBuiltSnapshot(t);
  writeFileSync(join(result.directory, "evil\\name"), "x");
  expectSnapshotError(() => verifySnapshot({ directory: result.directory }), "SNAPSHOT_UNSAFE_PATH");

  const second = copyBuiltSnapshot(t).result.directory;
  const manifest = manifestObject(second);
  manifest.units[0].path = "../../etc/passwd";
  writeManifestObject(second, manifest);
  expectSnapshotError(() => verifySnapshot({ directory: second }), "SNAPSHOT_UNSAFE_PATH");
});

test("exclusive writes never remove a pre-existing file", (t) => {
  const directory = tempDir(t);
  const target = join(directory, "existing.txt");
  writeFileSync(target, "original bytes");
  expectFsError(() => writeFileExclusive(target, "replacement"), "WRITE_FAILED");
  assert.equal(readText(target), "original bytes");

  const readOnly = join(directory, "read-only");
  mkdirSync(readOnly);
  chmodSync(readOnly, 0o500);
  try {
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      expectFsError(() => writeFileExclusive(join(readOnly, "new.txt"), "x"), "WRITE_FAILED");
      assert.deepEqual(readdirSync(readOnly), []);
    }
  } finally {
    chmodSync(readOnly, 0o700);
  }
});

test("an interrupted stage is invisible and failures are cleaned up", (t) => {
  const store = fixtureStore(t);
  const built = buildFixture(fixtureStore(t));
  const manifest = readSnapshotManifest(built.directory);
  const readUnit = (unit) => readFileSync(join(built.directory, unit.path));

  const staged = stageSnapshot({ storeDir: store, manifest, readUnit });
  assert.equal(staged.id, built.id);
  assert.equal(listSnapshots(store).length, 0);
  assert.equal(existsSync(join(store, snapshotDirectoryName(staged.id))), false);
  assert.equal(stagingEntries(store).length, 1);
  expectSnapshotError(
    () => verifySnapshot({ directory: join(store, snapshotDirectoryName(staged.id)) }),
    "SNAPSHOT_NOT_FOUND",
  );
  discardStagedSnapshot(staged);
  discardStagedSnapshot(staged);
  assert.equal(stagingEntries(store).length, 0);

  let reads = 0;
  expectSnapshotError(
    () =>
      stageSnapshot({
        storeDir: store,
        manifest,
        readUnit: (unit) => {
          reads += 1;
          if (reads > 2) throw new Error("simulated interruption");
          return readUnit(unit);
        },
      }),
    "SNAPSHOT_UNIT_READ_FAILED",
  );
  assert.equal(stagingEntries(store).length, 0);
  assert.equal(listSnapshots(store).length, 0);
});

test("staging rejects file/directory unit conflicts with the snapshot taxonomy", (t) => {
  const source = buildFixture(fixtureStore(t));
  const manifest = readSnapshotManifest(source.directory);
  const unit = manifest.units[0];
  assert.ok(unit);
  const conflicting = {
    ...manifest,
    units: [...manifest.units, { ...unit, path: `${unit.path}/nested` }].sort((left, right) =>
      left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
    ),
  };
  expectSnapshotError(
    () =>
      stageSnapshot({
        storeDir: fixtureStore(t),
        manifest: conflicting,
        readUnit: () => "x",
      }),
    "SNAPSHOT_UNIT_DUPLICATE",
  );
});

test("a partial snapshot under a final ID is rejected and never overwritten", (t) => {
  const store = fixtureStore(t);
  const expected = buildFixture(fixtureStore(t));
  const partial = join(store, snapshotDirectoryName(expected.id));
  mkdirSync(partial, { recursive: true });
  writeFileSync(join(partial, "manifest.json"), "{\"partial\":true}");

  expectSnapshotError(() => verifySnapshot({ directory: partial }), "SNAPSHOT_MANIFEST_INVALID");
  expectSnapshotError(() => buildFixture(store), "SNAPSHOT_EXISTS_INVALID");
  assert.equal(readText(join(partial, "manifest.json")), '{"partial":true}');
  assert.equal(stagingEntries(store).length, 0);
});

test("concurrent commits converge on one verified snapshot", (t) => {
  const source = buildFixture(fixtureStore(t));
  const manifest = readSnapshotManifest(source.directory);
  const readUnit = (unit) => readFileSync(join(source.directory, unit.path));
  const store = fixtureStore(t);
  const first = stageSnapshot({ storeDir: store, manifest, readUnit });
  const second = stageSnapshot({ storeDir: store, manifest, readUnit });
  const firstCommit = commitSnapshot(first);
  const secondCommit = commitSnapshot(second);
  assert.equal(firstCommit.created, true);
  assert.equal(secondCommit.created, false);
  assert.equal(firstCommit.id, secondCommit.id);
  assert.equal(listSnapshots(store).length, 1);
  assert.equal(stagingEntries(store).length, 0);
  verifySnapshot({ directory: firstCommit.directory, expectedId: firstCommit.id });
});

test("commit refuses a symlinked staging directory", (t) => {
  const source = buildFixture(fixtureStore(t));
  const store = fixtureStore(t);
  mkdirSync(join(store, ".staging"), { recursive: true });
  const link = join(store, ".staging", "stage.evil");
  symlinkSync(source.directory, link);
  const staged = {
    id: source.id,
    storeDir: store,
    stagingDirectory: link,
    manifest: readSnapshotManifest(source.directory),
    unitCount: 1,
    byteCount: 1,
  };
  expectSnapshotError(() => commitSnapshot(staged), "SNAPSHOT_STORE_INVALID");
});

test("a forged staged snapshot cannot publish", (t) => {
  const source = buildFixture(fixtureStore(t));
  const manifest = readSnapshotManifest(source.directory);
  const readUnit = (unit) => readFileSync(join(source.directory, unit.path));
  const unit = manifest.units[0];
  assert.ok(unit);

  const store = fixtureStore(t);
  const staged = stageSnapshot({ storeDir: store, manifest, readUnit });
  flipByte(join(staged.stagingDirectory, unit.path));
  expectSnapshotError(() => commitSnapshot(staged), "SNAPSHOT_UNIT_HASH_MISMATCH");
  assert.equal(listSnapshots(store).length, 0);
  discardStagedSnapshot(staged);

  const secondStore = fixtureStore(t);
  const second = stageSnapshot({ storeDir: secondStore, manifest, readUnit });
  const foreignId = `sha256:${"0".repeat(64)}`;
  expectSnapshotError(() => commitSnapshot({ ...second, id: foreignId }), "SNAPSHOT_ID_MISMATCH");
  assert.equal(listSnapshots(secondStore).length, 0);
  discardStagedSnapshot(second);
});

test("concurrent builder processes produce one valid snapshot", async (t) => {
  const store = fixtureStore(t);
  const script = join(tempDir(t), "build.mjs");
  writeFileSync(
    script,
    `import { buildSnapshot } from ${JSON.stringify(CORE_ENTRY)};\n` +
      `const result = buildSnapshot({ corpusRoot: ${JSON.stringify(FIXTURE_ROOT)}, storeDir: ${JSON.stringify(store)} });\n` +
      `process.stdout.write(result.id);\n`,
  );
  const children = Array.from({ length: 4 }, () => spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "pipe"] }));
  const outcomes = await Promise.all(
    children.map(
      (child) =>
        new Promise((resolveOutcome, reject) => {
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (chunk) => { stdout += chunk; });
          child.stderr.on("data", (chunk) => { stderr += chunk; });
          child.on("error", reject);
          child.on("close", (code) => resolveOutcome({ code, stdout, stderr }));
        }),
    ),
  );
  const ids = new Set();
  for (const outcome of outcomes) {
    assert.equal(outcome.code, 0, outcome.stderr);
    ids.add(outcome.stdout);
  }
  assert.equal(ids.size, 1);
  assert.equal(listSnapshots(store).length, 1);
  assert.equal(stagingEntries(store).length, 0);
  const [snapshot] = listSnapshots(store);
  assert.ok(snapshot);
  verifySnapshot({ directory: snapshot.directory, expectedId: snapshot.id });
});

/* ------------------------------------------------------------------ */
/* Scripts and real exit codes                                         */
/* ------------------------------------------------------------------ */

test("the build script derives snapshot directory names with basename", async (t) => {
  if (!HAS_ROOT_SCRIPTS) {
    t.skip(NO_SCRIPTS);
    return;
  }
  const { snapshotDirectoryNameOf } = await import("../../../scripts/build-snapshot.mjs");
  assert.equal(snapshotDirectoryNameOf("/tmp/store/sha256-abc"), "sha256-abc");
  if (process.platform === "win32") {
    assert.equal(snapshotDirectoryNameOf("C:\\tmp\\store\\sha256-abc"), "sha256-abc");
  }
  const source = readText(BUILD_SCRIPT);
  assert.match(source, /basename\(/);
  assert.doesNotMatch(source, /\.split\("\/"\)\.pop\(\)/);
});

test("build and verify scripts execute with real exit codes", (t) => {
  if (!HAS_ROOT_SCRIPTS) {
    t.skip(NO_SCRIPTS);
    return;
  }
  const store = fixtureStore(t);
  const build = runScript(BUILD_SCRIPT, ["--store", store, "--json"]);
  assert.equal(build.status, 0, build.stderr);
  const built = jsonOutput(build);
  assert.equal(built.ok, true);
  assert.equal(built.command, "build-snapshot");
  assert.match(built.id, /^sha256:[0-9a-f]{64}$/);

  const repeat = jsonOutput(runScript(BUILD_SCRIPT, ["--store", store, "--json"]));
  assert.equal(repeat.id, built.id);
  assert.equal(repeat.created, false);

  const verify = runScript(VERIFY_SCRIPT, ["--store", store, "--json"]);
  assert.equal(verify.status, 0, verify.stderr);
  const verified = jsonOutput(verify);
  assert.equal(verified.ok, true);
  assert.equal(verified.count, 1);
  assert.equal(verified.snapshots[0].id, built.id);
});

test("the verify script exits 4 for altered bytes and names the unit", (t) => {
  if (!HAS_ROOT_SCRIPTS) {
    t.skip(NO_SCRIPTS);
    return;
  }
  const store = fixtureStore(t);
  const built = jsonOutput(runScript(BUILD_SCRIPT, ["--store", store, "--json"]));
  const directory = join(store, built.directoryName);
  const manifest = readSnapshotManifest(directory);
  const unit = manifest.units[0];
  assert.ok(unit);
  flipByte(join(directory, unit.path));

  const verify = runScript(VERIFY_SCRIPT, ["--store", store, "--json"]);
  assert.equal(verify.status, 4);
  const payload = jsonOutput(verify);
  assert.equal(payload.ok, false);
  assert.equal(payload.failed, 1);
  assert.equal(payload.snapshots[0].code, "SNAPSHOT_UNIT_HASH_MISMATCH");
  assert.match(payload.snapshots[0].message, new RegExp(unit.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("scripts report stable codes for usage and missing stores", (t) => {
  if (!HAS_ROOT_SCRIPTS) {
    t.skip(NO_SCRIPTS);
    return;
  }
  const usage = runScript(BUILD_SCRIPT, ["--bogus"]);
  assert.equal(usage.status, 2);

  const emptyStore = fixtureStore(t);
  const missing = runScript(VERIFY_SCRIPT, ["--store", emptyStore, "--json"]);
  assert.equal(missing.status, 5);
  assert.equal(jsonOutput(missing).code, "SNAPSHOT_NOT_FOUND");

  const store = fixtureStore(t);
  runScript(BUILD_SCRIPT, ["--store", store, "--json"]);
  const unknown = runScript(VERIFY_SCRIPT, ["--store", store, "--id", `sha256:${"0".repeat(64)}`, "--json"]);
  assert.equal(unknown.status, 5);

  const invalid = runScript(VERIFY_SCRIPT, ["--store", store, "--id", "sha256:ABC", "--json"]);
  assert.equal(invalid.status, 4);
  assert.equal(jsonOutput(invalid).code, "SNAPSHOT_ID_INVALID");
});