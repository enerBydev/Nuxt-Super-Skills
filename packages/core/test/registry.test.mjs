import test from "node:test";
import assert from "node:assert/strict";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  INGEST_MODES,
  REF_POLICIES,
  REGISTRY_ERROR_CODES,
  REGISTRY_LIMITS,
  RegistryError,
  SOURCE_KINDS,
  TRUST_LEVELS,
  aggregateContentSha256,
  classifyLicense,
  decodeTextBytes,
  hashContent,
  isRegistryError,
  isSha256Hex,
  isTextBytes,
  loadCorpus,
  loadLockfileFile,
  loadRegistryFile,
  loadSourceRegistry,
  normalizeText,
  parseLockfile,
  parseRegistry,
  resolveCorpusSources,
  serializeLock,
  sha256,
  sha256Text,
  verifyLockedContent,
} from "../dist/index.js";

const FIXTURE_ROOT = fileURLToPath(new URL("./fixtures/corpus/", import.meta.url));
const SOURCES_ROOT = join(FIXTURE_ROOT, "sources");
const REGISTRY_PATH = join(SOURCES_ROOT, "registry.toml");
const LOCK_PATH = join(SOURCES_ROOT, "registry.lock.json");

function readText(path) {
  return readFileSync(path, "utf8");
}

function fixtureRegistry() {
  return parseRegistry(readText(REGISTRY_PATH));
}

function fixtureLock(registry = fixtureRegistry()) {
  return parseLockfile(readText(LOCK_PATH), registry);
}

function fixtureLockObject() {
  return JSON.parse(readText(LOCK_PATH));
}

function expectRegistryError(fn, code, check = () => {}) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof RegistryError, `expected RegistryError, got ${String(error)}`);
    assert.ok(isRegistryError(error));
    assert.equal(error.code, code);
    check(error);
    return error;
  }
  return assert.fail(`expected ${code} to be thrown`);
}

const VALID_SOURCE = {
  id: "nuxt-docs",
  title: "Nuxt documentation",
  package: "nuxt",
  kind: "official-docs",
  url: "https://nuxt.com/docs",
  repo: "https://github.com/nuxt/nuxt",
  license: "CC-BY-4.0",
  paths: ["docs/"],
  ref_policy: "release-tag",
  trust: "official",
  ingest: "reviewed",
};

function renderTomlValue(value) {
  return Array.isArray(value) ? `[${value.map((item) => JSON.stringify(item)).join(", ")}]` : JSON.stringify(value);
}

function sourceBlock(overrides = {}) {
  const merged = { ...VALID_SOURCE, ...overrides };
  const lines = ["[[source]]"];
  for (const [key, value] of Object.entries(merged)) {
    if (value === undefined) continue;
    lines.push(`${key} = ${renderTomlValue(value)}`);
  }
  return lines.join("\n");
}

function registryText(...blocks) {
  return blocks.join("\n\n");
}

function singleRegistry(overrides = {}) {
  return parseRegistry(registryText(sourceBlock(overrides)));
}

function tempDir(t) {
  const directory = mkdtempSync(join(tmpdir(), "nuxt-skills-registry-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function copySources(t) {
  const root = tempDir(t);
  cpSync(SOURCES_ROOT, join(root, "sources"), { recursive: true });
  return root;
}

function loadCopied(root) {
  const registry = loadRegistryFile(join(root, "sources", "registry.toml"));
  const lock = loadLockfileFile(join(root, "sources", "registry.lock.json"), registry);
  return { registry, lock };
}

function parseLockObject(object, registry = fixtureRegistry()) {
  return parseLockfile(JSON.stringify(object), registry);
}

function expectLockObjectError(object, code, check = () => {}) {
  return expectRegistryError(() => parseLockObject(object), code, check);
}

/* ------------------------------------------------------------------ */
/* Hashes                                                              */
/* ------------------------------------------------------------------ */

test("SHA-256 matches the published known vectors", () => {
  assert.equal(sha256(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(sha256("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(
    sha256("The quick brown fox jumps over the lazy dog"),
    "d7a8fbb307d7809469ca9abcb0082e4f8d5651e46d3cdb762d02d0bf37c9e592",
  );
  assert.equal(
    sha256("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
    "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
  );
  assert.equal(
    sha256("a".repeat(1_000_000)),
    "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0",
  );
});

test("SHA-256 is identical for strings and their UTF-8 bytes", () => {
  const text = "ñandú · 日本語";
  const bytes = new TextEncoder().encode(text);
  assert.equal(sha256(text), sha256(bytes));
  assert.equal(sha256(new Uint8Array([0x61, 0x62, 0x63])), sha256("abc"));
  assert.match(sha256("abc"), /^[0-9a-f]{64}$/);
});

test("text normalization is exactly one leading BOM plus CRLF/CR to LF", () => {
  assert.equal(normalizeText("\uFEFFa\r\nb\rc\n"), "a\nb\nc\n");
  assert.equal(normalizeText("a\r\r\n"), "a\n\n");
  assert.equal(normalizeText("a\uFEFFb"), "a\uFEFFb");
  assert.equal(normalizeText("\uFEFF\uFEFFx"), "\uFEFFx");
  assert.equal(normalizeText("no newline"), "no newline");
  assert.equal(sha256Text("a\r\nb\r\n"), sha256Text("a\nb\n"));
  assert.equal(sha256Text("a\rb"), sha256Text("a\nb"));
  assert.equal(sha256Text("\uFEFFa\n"), sha256Text("a\n"));
});

test("text normalization does not trim, add a newline or normalize Unicode", () => {
  assert.notEqual(sha256Text("a\n"), sha256Text("a"));
  assert.notEqual(sha256Text(" a"), sha256Text("a"));
  assert.notEqual(sha256Text("é"), sha256Text("e\u0301"));
  assert.equal(sha256Text(" a\n"), sha256Text(" a\n"));
});

test("BOM handling is identical for strings and UTF-8 bytes", () => {
  for (const count of [1, 2, 3]) {
    const text = "﻿".repeat(count) + "abc";
    const bytes = Buffer.from(text, "utf8");
    assert.equal(hashContent(text).sha256, hashContent(bytes).sha256, `BOM x${count}`);
    assert.equal(hashContent(text).bytes, hashContent(bytes).bytes, `BOM x${count}`);
    assert.equal(hashContent(text).text, true);
  }
  assert.equal(normalizeText("﻿abc"), "abc");
  assert.equal(normalizeText("﻿﻿abc"), "﻿abc");
  assert.equal(normalizeText("﻿﻿﻿abc"), "﻿﻿abc");
  assert.equal(decodeTextBytes(Buffer.from("﻿abc"))?.startsWith("﻿"), true);
});

test("binary content is hashed byte for byte", () => {
  const bytes = Buffer.from([0x61, 0x0d, 0x0a, 0x00, 0xff]);
  const hashed = hashContent(bytes);
  assert.equal(hashed.text, false);
  assert.equal(hashed.bytes, bytes.length);
  assert.equal(hashed.sha256, sha256(bytes));
  assert.notEqual(hashed.sha256, hashContent("a\n").sha256);
  assert.equal(hashContent("a\0b").text, false);
  assert.equal(isTextBytes(bytes), false);
  assert.equal(isTextBytes(Buffer.from("a\r\nb")), true);
});

test("hashContent normalizes text and reports the normalized size", () => {
  const lfText = readFileSync(join(SOURCES_ROOT, "content/nuxt-docs/docs/routing.md"), "utf8");
  const lf = Buffer.from(lfText);
  const crlf = Buffer.from(lfText.replace(/\n/g, "\r\n"));
  const cr = Buffer.from(lfText.replace(/\n/g, "\r"));
  const hashed = hashContent(crlf);
  assert.equal(hashed.text, true);
  assert.equal(hashed.sha256, sha256Text(lfText));
  assert.equal(hashed.bytes, Buffer.byteLength(lfText));
  assert.ok(hashed.bytes < crlf.length);
  assert.equal(hashContent(lf).sha256, hashed.sha256);
  assert.equal(hashContent(lf).bytes, hashed.bytes);
  assert.equal(hashContent(cr).sha256, hashed.sha256);
  assert.equal(hashContent(cr).bytes, hashed.bytes);

  const png = readFileSync(join(SOURCES_ROOT, "content/nuxt-docs/docs/logo.png"));
  const binary = hashContent(png);
  assert.equal(binary.text, false);
  assert.equal(binary.bytes, png.length);
  assert.equal(binary.sha256, sha256(png));
});

test("isSha256Hex accepts only lowercase 64-character digests", () => {
  assert.equal(isSha256Hex("a".repeat(64)), true);
  assert.equal(isSha256Hex("0".repeat(64)), true);
  assert.equal(isSha256Hex("A".repeat(64)), false);
  assert.equal(isSha256Hex("a".repeat(63)), false);
  assert.equal(isSha256Hex("a".repeat(65)), false);
  assert.equal(isSha256Hex(`sha256:${"a".repeat(64)}`), false);
  assert.equal(isSha256Hex(null), false);
});

/* ------------------------------------------------------------------ */
/* Registry                                                            */
/* ------------------------------------------------------------------ */

test("the fixture registry loads every declared field", () => {
  const registry = fixtureRegistry();
  assert.deepEqual(
    registry.sourceIds,
    ["nuxt-docs", "nuxt-source", "vue-core", "vue-docs", "vue-router-docs"],
  );
  const source = registry.sources[0];
  assert.deepEqual(source, {
    id: "nuxt-docs",
    title: "Nuxt documentation",
    package: "nuxt",
    kind: "official-docs",
    url: "https://nuxt.com/docs",
    repo: "https://github.com/nuxt/nuxt",
    license: "CC-BY-4.0",
    paths: ["docs/"],
    refPolicy: "release-tag",
    trust: "official",
    ingest: "reviewed",
  });
  assert.ok(Object.isFrozen(registry));
  assert.ok(Object.isFrozen(registry.sources));
  assert.ok(Object.isFrozen(source));
  assert.ok(Object.isFrozen(source.paths));
});

test("registry declarations are sorted by ID regardless of document order", () => {
  const alpha = sourceBlock({ id: "alpha-source" });
  const beta = sourceBlock({ id: "beta-source" });
  const forward = parseRegistry(registryText(alpha, beta));
  const backward = parseRegistry(registryText(beta, alpha));
  assert.deepEqual(forward, backward);
  assert.deepEqual(forward.sourceIds, ["alpha-source", "beta-source"]);
});

test("an optional repo is absent as null, and ref_policy default-branch needs no repo", () => {
  const registry = singleRegistry({ repo: undefined, ref_policy: "default-branch" });
  assert.equal(registry.sources[0].repo, null);
  assert.equal(registry.sources[0].refPolicy, "default-branch");
});

test("missing required source fields fail with MISSING_FIELD", () => {
  const required = ["id", "title", "package", "kind", "url", "license", "paths", "ref_policy", "trust", "ingest"];
  for (const field of required) {
    expectRegistryError(
      () => parseRegistry(sourceBlock({ [field]: undefined })),
      "MISSING_FIELD",
      (error) => assert.equal(error.field, field),
    );
  }
});

test("duplicate source IDs fail deterministically", () => {
  const error = expectRegistryError(
    () => parseRegistry(registryText(sourceBlock(), sourceBlock({ title: "Second" }))),
    "DUPLICATE_SOURCE_ID",
    (error) => {
      assert.equal(error.field, "id");
      assert.equal(error.details.id, "nuxt-docs");
      assert.deepEqual(error.details.lines, ["1", "14"]);
    },
  );
  const repeated = expectRegistryError(
    () => parseRegistry(registryText(sourceBlock(), sourceBlock({ title: "Second" }))),
    "DUPLICATE_SOURCE_ID",
  );
  assert.equal(error.message, repeated.message);
});

test("source URLs must be canonical public HTTPS URLs", () => {
  for (const url of [
    "https://nuxt.com/docs",
    "https://github.com/nuxt/nuxt",
    "https://vuejs.org/guide/",
    "https://router.vuejs.org/guide/",
  ]) {
    assert.equal(singleRegistry({ url }).sources[0].url, url);
  }
  const invalid = [
    "http://nuxt.com/docs",
    "ftp://nuxt.com/docs",
    "ssh://git@github.com/nuxt/nuxt",
    "nuxt.com/docs",
    "",
    " https://nuxt.com/docs",
    "https://user:pass@nuxt.com/docs",
    "https://nuxt.com:8443/docs",
    "https://",
    "https:///docs",
    "HTTPS://nuxt.com/docs",
    "https://nuxt.com:443/docs",
    "https://localhost/docs",
    "https://intranet/docs",
    "https://127.0.0.1/docs",
    "https://10.0.0.1/",
    "https://172.16.0.1/",
    "https://192.168.1.1/",
    "https://169.254.169.254/",
    "https://100.64.0.1/",
    "https://0.0.0.0/",
    "https://[::1]/",
    "https://[fe80::1]/",
    "https://[fc00::1]/",
  ];
  for (const url of invalid) {
    expectRegistryError(() => singleRegistry({ url }), "INSECURE_URL", (error) => {
      assert.equal(error.field, "url");
    });
  }
  expectRegistryError(() => singleRegistry({ repo: "http://github.com/nuxt/nuxt" }), "INSECURE_URL", (error) => {
    assert.equal(error.field, "repo");
  });
});

test("unknown kinds and policies are rejected", () => {
  expectRegistryError(() => singleRegistry({ kind: "blog" }), "UNKNOWN_SOURCE_KIND");
  expectRegistryError(() => singleRegistry({ ref_policy: "floating" }), "UNKNOWN_REF_POLICY");
  expectRegistryError(() => singleRegistry({ trust: "vendor" }), "UNKNOWN_TRUST_LEVEL");
  expectRegistryError(() => singleRegistry({ ingest: "manual" }), "UNKNOWN_INGEST_MODE");
  for (const kind of SOURCE_KINDS) assert.equal(singleRegistry({ kind }).sources[0].kind, kind);
  for (const policy of REF_POLICIES) {
    if (policy === "pinned-commit") continue;
    assert.equal(singleRegistry({ ref_policy: policy }).sources[0].refPolicy, policy);
  }
  for (const trust of TRUST_LEVELS) assert.equal(singleRegistry({ trust }).sources[0].trust, trust);
  for (const ingest of INGEST_MODES) assert.equal(singleRegistry({ ingest }).sources[0].ingest, ingest);
});

test("unknown fields, forbidden keys and duplicate keys are rejected", () => {
  expectRegistryError(() => parseRegistry(`${sourceBlock()}\nextra = "x"`), "UNKNOWN_FIELD", (error) => {
    assert.equal(error.field, "extra");
  });
  expectRegistryError(() => parseRegistry('[[source]]\n__proto__ = "x"'), "FORBIDDEN_KEY", (error) => {
    assert.equal(error.field, "__proto__");
  });
  expectRegistryError(() => parseRegistry('[[source]]\nconstructor = "x"'), "FORBIDDEN_KEY");
  expectRegistryError(() => parseRegistry('[[source]]\nprototype = "x"'), "FORBIDDEN_KEY");
  expectRegistryError(() => parseRegistry('[[source]]\nid = "a"\nid = "b"'), "DUPLICATE_KEY");
});

test("allowed paths must stay relative and safe", () => {
  const invalid = ["../secret", "/etc", "a/../b", "a//b", "a/./b", ".", "", "C:/data", "a/.."];
  for (const path of invalid) {
    expectRegistryError(() => singleRegistry({ paths: [path] }), "INVALID_PATH", (error) => {
      assert.equal(error.field, "paths");
    });
  }
  expectRegistryError(() => singleRegistry({ paths: ["docs/", "docs/"] }), "INVALID_FIELD", (error) => {
    assert.equal(error.field, "paths");
  });
  assert.deepEqual(singleRegistry({ paths: ["guide/", "docs/api"] }).sources[0].paths, ["docs/api", "guide/"]);
});

test("TOML syntax outside the documented subset is rejected, never executed", () => {
  const cases = [
    ['[source]\nid = "a"', "UNSUPPORTED_TOML_SYNTAX"],
    ['[[source]]\nid = { a = "b" }', "UNSUPPORTED_TOML_SYNTAX"],
    ["[[source]]\nid = 'x'", "UNSUPPORTED_TOML_SYNTAX"],
    ['[[source]]\nid = "a\\nb"', "UNSUPPORTED_TOML_SYNTAX"],
    ['[[source]]\nmeta.id = "a"', "UNSUPPORTED_TOML_SYNTAX"],
    ['[[source]]\nid = """a"""', "UNSUPPORTED_TOML_SYNTAX"],
    ["[[source]]\nid = '''a'''", "UNSUPPORTED_TOML_SYNTAX"],
    ["[[source]]\nid = 1", "UNSUPPORTED_TOML_SYNTAX"],
    ["[[source]]\nid = true", "UNSUPPORTED_TOML_SYNTAX"],
    ['[[source]]\npaths = [["a"]]', "UNSUPPORTED_TOML_SYNTAX"],
    ['[[source]]\npaths = ["a"', "REGISTRY_SYNTAX"],
    ['[[source]]\nid = "a', "REGISTRY_SYNTAX"],
    ['id = "a"', "REGISTRY_SYNTAX"],
    ['[[other]]\nid = "a"', "REGISTRY_SYNTAX"],
    ['[[source]]\nid = "a" garbage', "REGISTRY_SYNTAX"],
  ];
  for (const [text, code] of cases) {
    expectRegistryError(() => parseRegistry(text), code);
  }
  expectRegistryError(() => parseRegistry(""), "REGISTRY_SYNTAX");
  expectRegistryError(() => parseRegistry("# only a comment\n"), "REGISTRY_SYNTAX");
});

test("a pinned-commit policy requires an upstream repository", () => {
  expectRegistryError(
    () => singleRegistry({ repo: undefined, ref_policy: "pinned-commit" }),
    "INVALID_FIELD",
    (error) => assert.equal(error.field, "ref_policy"),
  );
});

test("licence policy classifies expressions conservatively", () => {
  assert.equal(classifyLicense("MIT"), "allowed");
  assert.equal(classifyLicense("CC-BY-4.0"), "allowed");
  assert.equal(classifyLicense("MIT OR Apache-2.0"), "allowed");
  assert.equal(classifyLicense("CC-BY-SA-4.0"), "review");
  assert.equal(classifyLicense("GPL-3.0-only"), "review");
  assert.equal(classifyLicense("MIT AND GPL-3.0-only"), "review");
  assert.equal(classifyLicense("WTFPL"), "blocked");
  assert.equal(classifyLicense("MIT WITH LLVM-exception"), "blocked");
  assert.equal(classifyLicense(""), "blocked");
  assert.equal(classifyLicense("LicenseRef-Proprietary"), "blocked");

  expectRegistryError(() => singleRegistry({ license: "WTFPL" }), "LICENSE_NOT_ALLOWED", (error) => {
    assert.equal(error.field, "license");
  });
  assert.equal(singleRegistry({ license: "GPL-3.0-only" }).sources[0].license, "GPL-3.0-only");
  assert.equal(singleRegistry({ license: "MIT OR Apache-2.0" }).sources[0].license, "MIT OR Apache-2.0");
});

test("registry size and count limits are enforced", () => {
  const tooManySources = Array.from({ length: REGISTRY_LIMITS.maxSources + 1 }, (_, index) =>
    sourceBlock({ id: `source-${index}` }),
  ).join("\n\n");
  expectRegistryError(() => parseRegistry(tooManySources), "REGISTRY_TOO_LARGE");
  const tooManyPaths = Array.from({ length: REGISTRY_LIMITS.maxPathsPerSource + 1 }, (_, index) => `docs/${index}/`);
  expectRegistryError(() => singleRegistry({ paths: tooManyPaths }), "INVALID_FIELD");
  expectRegistryError(() => singleRegistry({ title: "x".repeat(REGISTRY_LIMITS.maxTitleLength + 1) }), "INVALID_FIELD");
  expectRegistryError(() => parseRegistry(`# ${"x".repeat(REGISTRY_LIMITS.maxRegistryBytes)}`), "REGISTRY_TOO_LARGE");
  const longPaths = Array.from({ length: REGISTRY_LIMITS.maxPathsPerSource }, (_, index) => `docs/${"a".repeat(400)}-${index}/`);
  assert.equal(singleRegistry({ paths: longPaths }).sources[0].paths.length, REGISTRY_LIMITS.maxPathsPerSource);
});

test("registry files are loaded with size, encoding and symlink checks", (t) => {
  const directory = tempDir(t);
  const validPath = join(directory, "registry.toml");
  writeFileSync(validPath, readText(REGISTRY_PATH));
  assert.equal(loadRegistryFile(validPath).sources.length, 5);

  const bomPath = join(directory, "bom.toml");
  writeFileSync(bomPath, `\uFEFF${readText(REGISTRY_PATH)}`);
  assert.equal(loadRegistryFile(bomPath).sources.length, 5);



  const missing = expectRegistryError(
    () => loadRegistryFile(join(directory, "missing.toml")),
    "REGISTRY_NOT_FOUND",
  );
  assert.equal(missing.path, null);
  assert.equal(missing.message.includes(directory), false);

  expectRegistryError(() => loadRegistryFile(directory), "REGISTRY_READ_FAILED");

  const symlinkPath = join(directory, "link.toml");
  symlinkSync(validPath, symlinkPath);
  expectRegistryError(() => loadRegistryFile(symlinkPath), "SYMLINK_NOT_ALLOWED");

  const invalidUtf8 = join(directory, "invalid.toml");
  writeFileSync(invalidUtf8, Buffer.from([0xc3, 0x28]));
  expectRegistryError(() => loadRegistryFile(invalidUtf8), "REGISTRY_INVALID_ENCODING");

  const nulPath = join(directory, "nul.toml");
  writeFileSync(nulPath, '[[source]]\nid = "a\u0000b"\n');
  expectRegistryError(() => loadRegistryFile(nulPath), "REGISTRY_INVALID_ENCODING");

  const largePath = join(directory, "large.toml");
  writeFileSync(largePath, "x".repeat(REGISTRY_LIMITS.maxRegistryBytes + 1));
  expectRegistryError(() => loadRegistryFile(largePath), "REGISTRY_TOO_LARGE");

  const relativeMissing = expectRegistryError(
    () => loadRegistryFile("missing/registry.toml"),
    "REGISTRY_NOT_FOUND",
  );
  assert.equal(relativeMissing.path, "missing/registry.toml");
});

/* ------------------------------------------------------------------ */
/* Lockfile                                                            */
/* ------------------------------------------------------------------ */

test("the fixture lockfile loads against the registry", () => {
  const registry = fixtureRegistry();
  const lock = fixtureLock(registry);
  assert.deepEqual(lock.sources.map((entry) => entry.id), registry.sourceIds);
  const entry = lock.sources[0];
  assert.equal(entry.commit, "4d3b1f0c9a8e7d6c5b4a39281706f5e4d3c2b1a0");
  assert.equal(entry.retrievedAt, "2026-12-01");
  assert.equal(entry.snapshotPath, "sources/content/nuxt-docs");
  assert.match(entry.contentSha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(entry.files.map((file) => file.path), [
    "docs/getting-started.md",
    "docs/logo.png",
    "docs/routing.md",
  ]);
  assert.ok(Object.isFrozen(lock));
  assert.ok(Object.isFrozen(lock.sources));
  assert.ok(Object.isFrozen(entry));
  assert.ok(Object.isFrozen(entry.files));
  assert.ok(Object.isFrozen(entry.files[0]));
});

test("the lockfile serializes canonically and round-trips", () => {
  const lock = fixtureLock();
  const canonical = serializeLock(lock);
  assert.equal(canonical, readText(LOCK_PATH));
  assert.equal(serializeLock({ ...lock, sources: [...lock.sources].reverse() }), canonical);
  assert.deepEqual(parseLockfile(canonical, fixtureRegistry()), lock);
});

test("lockfile required and unknown fields are rejected", () => {
  const root = fixtureLockObject();
  delete root.schema_version;
  expectLockObjectError(root, "LOCK_MISSING_FIELD", (error) => assert.equal(error.field, "schema_version"));
  const rootSources = fixtureLockObject();
  delete rootSources.sources;
  expectLockObjectError(rootSources, "LOCK_MISSING_FIELD", (error) => assert.equal(error.field, "sources"));
  for (const field of ["id", "version", "retrieved_at", "content_sha256", "snapshot_path", "files"]) {
    const object = fixtureLockObject();
    delete object.sources[0][field];
    expectLockObjectError(object, "LOCK_MISSING_FIELD", (error) => assert.equal(error.field, field));
  }
  for (const field of ["path", "sha256", "bytes", "text"]) {
    const object = fixtureLockObject();
    delete object.sources[0].files[0][field];
    expectLockObjectError(object, "LOCK_MISSING_FIELD", (error) => assert.equal(error.field, field));
  }
  const rootExtra = fixtureLockObject();
  rootExtra.extra = 1;
  expectLockObjectError(rootExtra, "LOCK_UNKNOWN_FIELD");
  const entryExtra = fixtureLockObject();
  entryExtra.sources[0].extra = 1;
  expectLockObjectError(entryExtra, "LOCK_UNKNOWN_FIELD");
  const fileExtra = fixtureLockObject();
  fileExtra.sources[0].files[0].mode = "0644";
  expectLockObjectError(fileExtra, "LOCK_UNKNOWN_FIELD");
});

test("malformed JSON is rejected with a stable code", () => {
  const registry = fixtureRegistry();
  const valid = readText(LOCK_PATH);
  const malformed = [
    [valid.slice(0, -10), "LOCK_MALFORMED_JSON"],
    [valid.replace('"schema_version": 1,', '"schema_version": 1,,'), "LOCK_MALFORMED_JSON"],
    ["", "LOCK_MALFORMED_JSON"],
    ["[1, 2, 3]", "LOCK_INVALID_FIELD"],
    ["null", "LOCK_INVALID_FIELD"],
    ['"text"', "LOCK_INVALID_FIELD"],
  ];
  for (const [text, code] of malformed) {
    expectRegistryError(() => parseLockfile(text, registry), code);
  }
  expectRegistryError(() => parseLockfile("[".repeat(20) + "]".repeat(20), registry), "LOCK_MALFORMED_JSON");
  expectRegistryError(
    () => parseLockfile(valid.replace('"schema_version": 1,', '"schema_version": 1, "schema_version": 1,'), registry),
    "LOCK_MALFORMED_JSON",
  );
});

test("lockfile root and entry types are validated", () => {
  expectLockObjectError({ ...fixtureLockObject(), schema_version: "1" }, "LOCK_INVALID_FIELD");
  expectLockObjectError({ ...fixtureLockObject(), schema_version: 2 }, "LOCK_INVALID_FIELD");
  expectLockObjectError({ ...fixtureLockObject(), sources: {} }, "LOCK_INVALID_FIELD");
  expectLockObjectError({ ...fixtureLockObject(), sources: [] }, "LOCK_INVALID_FIELD");
  expectLockObjectError({ ...fixtureLockObject(), sources: [1] }, "LOCK_INVALID_FIELD");
  const emptyFiles = fixtureLockObject();
  emptyFiles.sources[0].files = [];
  expectLockObjectError(emptyFiles, "LOCK_INVALID_FIELD");
  const badText = fixtureLockObject();
  badText.sources[0].files[0].text = "true";
  expectLockObjectError(badText, "LOCK_INVALID_FIELD", (error) => assert.equal(error.field, "text"));
  const negativeBytes = fixtureLockObject();
  negativeBytes.sources[0].files[0].bytes = -1;
  expectLockObjectError(negativeBytes, "LOCK_INVALID_FIELD", (error) => assert.equal(error.field, "bytes"));
  const fractionBytes = fixtureLockObject();
  fractionBytes.sources[0].files[0].bytes = 1.5;
  expectLockObjectError(fractionBytes, "LOCK_INVALID_FIELD");
  const hugeBytes = fixtureLockObject();
  hugeBytes.sources[0].files[0].bytes = REGISTRY_LIMITS.maxFileBytes + 1;
  expectLockObjectError(hugeBytes, "LOCK_INVALID_FIELD");
});

test("lock entry IDs use the specific LOCK_INVALID_FIELD contract", () => {
  for (const id of ["", "Nuxt", "../x", "a b", "a".repeat(65), 1]) {
    const object = fixtureLockObject();
    object.sources[0].id = id;
    expectLockObjectError(object, "LOCK_INVALID_FIELD", (error) => assert.equal(error.field, "id"));
  }
});

test("commits, hashes and timestamps are validated", () => {
  const missingCommit = fixtureLockObject();
  delete missingCommit.sources[0].commit;
  expectLockObjectError(missingCommit, "LOCK_MISSING_FIELD", (error) => assert.equal(error.field, "commit"));
  for (const commit of ["a".repeat(39), "A".repeat(40), "g".repeat(40), 1]) {
    const object = fixtureLockObject();
    object.sources[0].commit = commit;
    expectLockObjectError(object, "LOCK_INVALID_FIELD", (error) => assert.equal(error.field, "commit"));
  }
  for (const hash of ["a".repeat(63), "A".repeat(64), `sha256:${"a".repeat(64)}`, 1]) {
    const object = fixtureLockObject();
    object.sources[0].content_sha256 = hash;
    expectLockObjectError(object, "LOCK_INVALID_FIELD", (error) => assert.equal(error.field, "content_sha256"));
    const fileObject = fixtureLockObject();
    fileObject.sources[0].files[0].sha256 = hash;
    expectLockObjectError(fileObject, "LOCK_INVALID_FIELD", (error) => assert.equal(error.field, "sha256"));
  }
  for (const date of ["2026-02-30", "2026-13-01", "01/02/2026", "1999-12-31", "2026-12-1"]) {
    const object = fixtureLockObject();
    object.sources[0].retrieved_at = date;
    expectLockObjectError(object, "LOCK_INVALID_FIELD", (error) => assert.equal(error.field, "retrieved_at"));
  }
});

test("lock entries correspond exactly to registry sources", () => {
  const duplicate = fixtureLockObject();
  duplicate.sources.push(JSON.parse(JSON.stringify(duplicate.sources[0])));
  expectLockObjectError(duplicate, "LOCK_DUPLICATE_SOURCE_ID");

  const unknown = fixtureLockObject();
  unknown.sources[0].id = "not-declared";
  expectLockObjectError(unknown, "LOCK_SOURCE_UNKNOWN", (error) => assert.equal(error.details.id, "not-declared"));

  const missing = fixtureLockObject();
  const removed = missing.sources.shift().id;
  expectLockObjectError(missing, "LOCK_SOURCE_MISSING", (error) => assert.equal(error.details.id, removed));
});

test("snapshot paths and locked file paths stay confined", () => {
  for (const snapshotPath of ["../escape", "/absolute", "a\\b", "a/../b", "", "a/"]) {
    const object = fixtureLockObject();
    object.sources[0].snapshot_path = snapshotPath;
    expectLockObjectError(object, "INVALID_PATH", (error) => assert.equal(error.field, "snapshot_path"));
  }
  const duplicateSnapshot = fixtureLockObject();
  duplicateSnapshot.sources[1].snapshot_path = duplicateSnapshot.sources[0].snapshot_path;
  expectLockObjectError(duplicateSnapshot, "LOCK_INVALID_FIELD", (error) => assert.equal(error.field, "snapshot_path"));

  const outside = fixtureLockObject();
  outside.sources[0].files[0].path = "secrets/token.txt";
  expectLockObjectError(outside, "INVALID_PATH", (error) => assert.equal(error.field, "path"));

  for (const path of ["../escape", "/absolute", "a\\b", "a/../b", ""]) {
    const object = fixtureLockObject();
    object.sources[0].files[0].path = path;
    expectLockObjectError(object, "INVALID_PATH");
  }

  const duplicateFile = fixtureLockObject();
  duplicateFile.sources[0].files.push({ ...duplicateFile.sources[0].files[0] });
  expectLockObjectError(duplicateFile, "LOCK_INVALID_FIELD", (error) => assert.equal(error.field, "files"));
});

test("content_sha256 must match the locked file list", () => {
  const object = fixtureLockObject();
  object.sources[0].files[0].sha256 = "c".repeat(64);
  expectLockObjectError(object, "LOCK_INVALID_FIELD", (error) => {
    assert.equal(error.field, "content_sha256");
    assert.equal(error.details.actual, object.sources[0].content_sha256);
    assert.equal(error.details.expected, aggregateContentSha256(object.sources[0].files));
  });
});

test("the aggregate binds the text flag and normalized byte count", () => {
  const baseFile = { path: "docs/a.md", sha256: "a".repeat(64), bytes: 7, text: true };
  assert.equal(
    aggregateContentSha256([baseFile]),
    aggregateContentSha256([{ ...baseFile }]),
  );
  assert.notEqual(
    aggregateContentSha256([baseFile]),
    aggregateContentSha256([{ ...baseFile, text: false }]),
  );
  assert.notEqual(
    aggregateContentSha256([baseFile]),
    aggregateContentSha256([{ ...baseFile, bytes: 8 }]),
  );

  const registry = fixtureRegistry();
  const object = fixtureLockObject();
  const entry = object.sources.find((source) => source.id === "nuxt-docs");
  const routing = entry.files.find((file) => file.path === "docs/routing.md");
  routing.text = !routing.text;
  const legacy = [...entry.files]
    .sort((left, right) => (left.path < right.path ? -1 : 1))
    .map((file) => `${file.path}\u0000${file.sha256}\n`)
    .join("");
  entry.content_sha256 = sha256(legacy);
  expectRegistryError(() => parseLockfile(JSON.stringify(object), registry), "LOCK_INVALID_FIELD", (error) => {
    assert.equal(error.field, "content_sha256");
  });
});

test("prototype pollution keys never reach the prototype chain", () => {
  const registry = fixtureRegistry();
  expectRegistryError(
    () => parseLockfile('{"__proto__":{"polluted":true},"schema_version":1,"sources":[]}', registry),
    "LOCK_UNKNOWN_FIELD",
  );
  expectRegistryError(
    () => parseLockfile('{"__proto__":{},"__proto__":{},"schema_version":1,"sources":[]}', registry),
    "LOCK_MALFORMED_JSON",
  );
  const pollutedEntry = readText(LOCK_PATH).replace('"id": "nuxt-docs",', '"constructor": 1, "id": "nuxt-docs",');
  expectRegistryError(() => parseLockfile(pollutedEntry, registry), "LOCK_UNKNOWN_FIELD");
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);
  assert.equal(Object.getPrototypeOf({}), Object.prototype);
});

test("lockfiles are loaded with size, encoding and symlink checks", (t) => {
  const directory = tempDir(t);
  const registry = fixtureRegistry();
  const validPath = join(directory, "registry.lock.json");
  writeFileSync(validPath, readText(LOCK_PATH));
  assert.equal(loadLockfileFile(validPath, registry).sources.length, 5);

  const bomPath = join(directory, "bom.lock.json");
  writeFileSync(bomPath, `\uFEFF${readText(LOCK_PATH)}`);
  assert.equal(loadLockfileFile(bomPath, registry).sources.length, 5);

  const doubleBomPath = join(directory, "double-bom.lock.json");
  writeFileSync(doubleBomPath, `\uFEFF\uFEFF${readText(LOCK_PATH)}`);
  expectRegistryError(() => loadLockfileFile(doubleBomPath, registry), "LOCK_MALFORMED_JSON");

  const missing = expectRegistryError(
    () => loadLockfileFile(join(directory, "missing.json"), registry),
    "LOCK_NOT_FOUND",
  );
  assert.equal(missing.path, null);
  assert.equal(missing.message.includes(directory), false);

  const invalidUtf8 = join(directory, "invalid.json");
  writeFileSync(invalidUtf8, Buffer.from([0xff, 0xfe]));
  expectRegistryError(() => loadLockfileFile(invalidUtf8, registry), "LOCK_INVALID_ENCODING");

  const largePath = join(directory, "large.json");
  writeFileSync(largePath, "x".repeat(REGISTRY_LIMITS.maxLockBytes + 1));
  expectRegistryError(() => loadLockfileFile(largePath, registry), "LOCK_TOO_LARGE");

  const symlinkPath = join(directory, "link.json");
  symlinkSync(validPath, symlinkPath);
  expectRegistryError(() => loadLockfileFile(symlinkPath, registry), "SYMLINK_NOT_ALLOWED");
});

test("loadSourceRegistry loads the canonical pair", () => {
  const bundle = loadSourceRegistry(REGISTRY_PATH, LOCK_PATH);
  assert.equal(bundle.registry.sources.length, 5);
  assert.equal(bundle.lock.sources.length, 5);
  assert.ok(Object.isFrozen(bundle));
});

/* ------------------------------------------------------------------ */
/* Locked content verification                                         */
/* ------------------------------------------------------------------ */

test("the fixture snapshot verifies against the lockfile", () => {
  const registry = fixtureRegistry();
  const lock = fixtureLock(registry);
  const result = verifyLockedContent(FIXTURE_ROOT, registry, lock);
  assert.deepEqual(
    result.sources.map((source) => source.id),
    ["nuxt-docs", "nuxt-source", "vue-core", "vue-docs", "vue-router-docs"],
  );
  assert.equal(result.fileCount, 7);
  assert.ok(result.byteCount > 0);
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.sources));
});

test("CRLF, CR and LF checkouts of text verify identically", (t) => {
  const root = copySources(t);
  const { registry, lock } = loadCopied(root);
  assert.doesNotThrow(() => verifyLockedContent(root, registry, lock));

  const routing = join(root, "sources/content/nuxt-docs/docs/routing.md");
  writeFileSync(routing, readText(routing).replace(/\n/g, "\r\n"));
  assert.doesNotThrow(() => verifyLockedContent(root, registry, lock));

  const gettingStarted = join(root, "sources/content/nuxt-docs/docs/getting-started.md");
  writeFileSync(gettingStarted, readText(gettingStarted).replace(/\n/g, "\r\n"));
  assert.doesNotThrow(() => verifyLockedContent(root, registry, lock));

  const versioned = join(root, "sources/content/vue-core/packages/runtime-core/src/ref.ts.txt");
  writeFileSync(versioned, readText(versioned).replace(/\n/g, "\r"));
  assert.doesNotThrow(() => verifyLockedContent(root, registry, lock));
});

test("a changed text byte fails closed with a hash mismatch", (t) => {
  const root = copySources(t);
  const { registry, lock } = loadCopied(root);
  const target = join(root, "sources/content/nuxt-docs/docs/getting-started.md");
  writeFileSync(target, readText(target).replace("Vue", "vue"));
  expectRegistryError(() => verifyLockedContent(root, registry, lock), "INTEGRITY_MISMATCH", (error) => {
    assert.equal(error.path, "sources/content/nuxt-docs/docs/getting-started.md");
    assert.match(String(error.details.expected), /^[0-9a-f]{64}$/);
    assert.match(String(error.details.actual), /^[0-9a-f]{64}$/);
    assert.notEqual(error.details.expected, error.details.actual);
  });
});

test("a changed binary byte fails closed", (t) => {
  const root = copySources(t);
  const { registry, lock } = loadCopied(root);
  const target = join(root, "sources/content/nuxt-docs/docs/logo.png");
  const bytes = readFileSync(target);
  bytes[0] = bytes[0] ^ 0xff;
  writeFileSync(target, bytes);
  expectRegistryError(() => verifyLockedContent(root, registry, lock), "INTEGRITY_MISMATCH");
});

test("a missing locked file fails closed", (t) => {
  const root = copySources(t);
  const { registry, lock } = loadCopied(root);
  unlinkSync(join(root, "sources/content/nuxt-docs/docs/routing.md"));
  expectRegistryError(() => verifyLockedContent(root, registry, lock), "CONTENT_MISSING");
});

test("an unlocked extra file fails closed", (t) => {
  const root = copySources(t);
  const { registry, lock } = loadCopied(root);
  writeFileSync(join(root, "sources/content/nuxt-docs/docs/extra.md"), "extra\n");
  expectRegistryError(() => verifyLockedContent(root, registry, lock), "UNEXPECTED_ENTRY");
});

test("symlinks in a snapshot are rejected", (t) => {
  const root = copySources(t);
  const { registry, lock } = loadCopied(root);
  const target = join(root, "sources/content/nuxt-docs/docs/routing.md");
  unlinkSync(target);
  symlinkSync(join(root, "sources/registry.toml"), target);
  expectRegistryError(() => verifyLockedContent(root, registry, lock), "SYMLINK_NOT_ALLOWED");
});

test("a symlinked snapshot directory is rejected", (t) => {
  const root = copySources(t);
  const { registry, lock } = loadCopied(root);
  const directory = join(root, "sources/content/nuxt-docs/docs");
  const outside = tempDir(t);
  cpSync(directory, join(outside, "docs"), { recursive: true });
  rmSync(directory, { recursive: true, force: true });
  symlinkSync(join(outside, "docs"), directory);
  expectRegistryError(() => verifyLockedContent(root, registry, lock), "SYMLINK_NOT_ALLOWED");
});

test("a text flag mismatch fails closed", (t) => {
  const root = copySources(t);
  const { registry } = loadCopied(root);
  const routingPath = join(root, "sources/content/nuxt-docs/docs/routing.md");
  writeFileSync(routingPath, readText(routingPath).replace(/\n/g, "\r\n"));
  const object = fixtureLockObject();
  const entry = object.sources.find((source) => source.id === "nuxt-docs");
  const routing = entry.files.find((file) => file.path === "docs/routing.md");
  routing.text = false;
  entry.content_sha256 = aggregateContentSha256(entry.files);
  const mutated = parseLockfile(JSON.stringify(object), registry);
  expectRegistryError(() => verifyLockedContent(root, registry, mutated), "INTEGRITY_MISMATCH");

  const binaryObject = fixtureLockObject();
  const binaryEntry = binaryObject.sources.find((source) => source.id === "nuxt-docs");
  const logo = binaryEntry.files.find((file) => file.path === "docs/logo.png");
  logo.text = true;
  binaryEntry.content_sha256 = aggregateContentSha256(binaryEntry.files);
  const mutatedBinary = parseLockfile(JSON.stringify(binaryObject), registry);
  expectRegistryError(() => verifyLockedContent(root, registry, mutatedBinary), "CONTENT_INVALID_ENCODING");
});

test("a hand-built lock with a wrong aggregate fails closed", () => {
  const registry = fixtureRegistry();
  const lock = fixtureLock(registry);
  const entry = lock.sources[0];
  const tampered = { ...lock, sources: [{ ...entry, contentSha256: "0".repeat(64) }] };
  expectRegistryError(() => verifyLockedContent(FIXTURE_ROOT, registry, tampered), "INTEGRITY_MISMATCH", (error) => {
    assert.equal(error.details.expected, "0".repeat(64));
    assert.equal(error.details.actual, entry.contentSha256);
  });
});

test("verification revalidates registry-to-lock completeness", () => {
  const registry = fixtureRegistry();
  const lock = fixtureLock(registry);

  const missing = { ...lock, sources: lock.sources.slice(0, 4) };
  expectRegistryError(() => verifyLockedContent(FIXTURE_ROOT, registry, missing), "LOCK_SOURCE_MISSING", (error) => {
    assert.equal(error.details.id, "vue-router-docs");
  });

  const unknown = { ...lock, sources: [...lock.sources, { ...lock.sources[0], id: "ghost-source" }] };
  expectRegistryError(() => verifyLockedContent(FIXTURE_ROOT, registry, unknown), "LOCK_SOURCE_UNKNOWN", (error) => {
    assert.equal(error.details.id, "ghost-source");
  });

  const duplicate = { ...lock, sources: [...lock.sources, lock.sources[0]] };
  expectRegistryError(() => verifyLockedContent(FIXTURE_ROOT, registry, duplicate), "LOCK_DUPLICATE_SOURCE_ID");
});

test("a locked byte count mismatch fails closed", (t) => {
  const root = copySources(t);
  const { registry } = loadCopied(root);
  const object = fixtureLockObject();
  const entry = object.sources[0];
  entry.files[0].bytes += 1;
  entry.content_sha256 = aggregateContentSha256(entry.files);
  const mutated = parseLockfile(JSON.stringify(object), registry);
  expectRegistryError(() => verifyLockedContent(root, registry, mutated), "INTEGRITY_MISMATCH");
});

test("verification reports raw bytes separately from normalized hashed bytes", (t) => {
  const root = copySources(t);
  const { registry, lock } = loadCopied(root);
  const routing = join(root, "sources/content/nuxt-docs/docs/routing.md");
  writeFileSync(routing, readText(routing).replace(/\n/g, "\r\n"));
  const result = verifyLockedContent(root, registry, lock);
  const lockedBytes = lock.sources.reduce(
    (total, entry) => total + entry.files.reduce((sum, file) => sum + file.bytes, 0),
    0,
  );
  assert.equal(result.byteCount - lockedBytes, 4);
});

test("a missing snapshot root fails closed", () => {
  const registry = fixtureRegistry();
  const lock = fixtureLock(registry);
  expectRegistryError(
    () => verifyLockedContent(join(FIXTURE_ROOT, "does-not-exist"), registry, lock),
    "LOCK_SNAPSHOT_MISSING",
  );
});

/* ------------------------------------------------------------------ */
/* Corpus resolution                                                   */
/* ------------------------------------------------------------------ */

test("every source ID in the fixture corpus resolves in the registry", () => {
  const corpus = loadCorpus(FIXTURE_ROOT);
  const registry = fixtureRegistry();
  assert.deepEqual(resolveCorpusSources(corpus, registry), ["nuxt-docs", "vue-router-docs"]);
  const declared = new Set(registry.sourceIds);
  for (const document of [...corpus.skills, ...corpus.references]) {
    for (const source of document.sources) assert.ok(declared.has(source), `${document.path}: ${source}`);
  }
});

test("an unknown corpus source is rejected deterministically", () => {
  const corpus = loadCorpus(FIXTURE_ROOT);
  const registry = fixtureRegistry();
  const reference = corpus.references[0];
  const broken = { ...corpus, references: [{ ...reference, sources: ["unknown-source"] }] };
  const first = expectRegistryError(() => resolveCorpusSources(broken, registry), "UNKNOWN_SOURCE", (error) => {
    assert.equal(error.path, reference.path);
    assert.equal(error.field, "sources");
    assert.equal(error.details.source, "unknown-source");
  });
  const second = expectRegistryError(() => resolveCorpusSources(broken, registry), "UNKNOWN_SOURCE");
  assert.equal(first.message, second.message);
});

/* ------------------------------------------------------------------ */
/* Error contract                                                      */
/* ------------------------------------------------------------------ */

test("the registry error taxonomy is frozen and unique", () => {
  assert.ok(Object.isFrozen(REGISTRY_ERROR_CODES));
  assert.equal(new Set(REGISTRY_ERROR_CODES).size, REGISTRY_ERROR_CODES.length);
  for (const code of REGISTRY_ERROR_CODES) {
    assert.match(code, /^[A-Z][A-Z0-9_]*$/);
  }
  for (const code of [
    "INTEGRITY_MISMATCH",
    "UNKNOWN_SOURCE",
    "INSECURE_URL",
    "INVALID_PATH",
    "LOCK_SOURCE_UNKNOWN",
    "LICENSE_NOT_ALLOWED",
  ]) {
    assert.ok(REGISTRY_ERROR_CODES.includes(code), code);
  }
  assert.ok(Object.isFrozen(SOURCE_KINDS));
  assert.ok(Object.isFrozen(REF_POLICIES));
  assert.ok(Object.isFrozen(TRUST_LEVELS));
  assert.ok(Object.isFrozen(INGEST_MODES));
});

test("registry errors are typed and never carry absolute paths", (t) => {
  const directory = tempDir(t);
  const error = expectRegistryError(
    () => loadRegistryFile(join(directory, "nested", "registry.toml")),
    "REGISTRY_NOT_FOUND",
  );
  assert.ok(error instanceof RegistryError);
  assert.equal(error.name, "RegistryError");
  assert.equal(error.path, null);
  assert.equal(error.message.includes(directory), false);
  assert.equal(error.message.includes("/nested/"), false);
  assert.ok(Object.isFrozen(error.details));
});