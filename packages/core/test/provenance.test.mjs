/**
 * Behavioral tests for provenance resolution and stable citations.
 *
 * Every assertion runs against the built JavaScript in `dist/`, the same
 * artifact consumers import. Resolution is grounded in the real fixture
 * registry and lockfile, every metadata field is checked, and the adversarial
 * cases cover unknown IDs (never a fallback), missing/duplicate/orphan pins,
 * malformed registry entries, prototype keys, oversized inputs, licence
 * fail-closed behavior, absolute-path/environment leakage and cross-process
 * byte stability under different LANG/LC_ALL/TZ values.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  PROVENANCE_CITATION_FIELDS,
  PROVENANCE_CITATION_VERSION,
  PROVENANCE_ERROR_CODES,
  PROVENANCE_ERROR_EXIT_CODES,
  PROVENANCE_EXIT_CODES,
  PROVENANCE_LIMITS,
  PROVENANCE_RECORD_FIELDS,
  ProvenanceError,
  formatCitedContent,
  formatSourceCitation,
  isProvenanceError,
  parseLockfile,
  parseRegistry,
  parseSourceCitation,
  provenanceExitCode,
  resolveSource,
  serializeSourceProvenance,
} from "../dist/index.js";

const CORE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const CORE_ENTRY_URL = pathToFileURL(fileURLToPath(new URL("../dist/index.js", import.meta.url))).href;
const REGISTRY_PATH = fileURLToPath(new URL("fixtures/corpus/sources/registry.toml", import.meta.url));
const LOCK_PATH = fileURLToPath(new URL("fixtures/corpus/sources/registry.lock.json", import.meta.url));

const REGISTRY = parseRegistry(readFileSync(REGISTRY_PATH, "utf8"));
const LOCK = parseLockfile(readFileSync(LOCK_PATH, "utf8"), REGISTRY);

function runInChild(script, environment = {}) {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: CORE_ROOT,
    env: { ...process.env, CORE_ENTRY_URL, REGISTRY_PATH, LOCK_PATH, ...environment },
    encoding: "utf8",
    timeout: 120000,
  });
  assert.equal(result.status, 0, `child failed: ${result.stderr || result.error?.message || "unknown"}`);
  return result.stdout;
}

function expectProvenanceError(fn, code) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof ProvenanceError, `expected ProvenanceError, got ${String(error)}`);
    assert.equal(error.code, code);
    assert.ok(isProvenanceError(error));
    return error;
  }
  return assert.fail(`expected ${code} to be thrown`);
}

function recordFor(id = "nuxt-docs") {
  return resolveSource(id, { registry: REGISTRY, pins: LOCK.sources });
}

function pinFor(id = "nuxt-docs") {
  const pin = LOCK.sources.find((entry) => entry.id === id);
  assert.ok(pin, `fixture pin ${id} must exist`);
  return pin;
}

function declarationFor(id = "nuxt-docs") {
  const source = REGISTRY.sources.find((entry) => entry.id === id);
  assert.ok(source, `fixture source ${id} must exist`);
  return source;
}

function withRecord(overrides = {}) {
  return { ...recordFor(), ...overrides };
}

function withoutField(record, field) {
  const copy = { ...record };
  delete copy[field];
  return copy;
}

function singleSourceRegistry(overrides = {}, top = {}) {
  const source = { ...declarationFor(), ...overrides };
  return { sources: [source], sourceIds: [source.id], ...top };
}

/* ------------------------------------------------------------------ */
/* Metadata and taxonomy                                               */
/* ------------------------------------------------------------------ */

test("provenance metadata, field order and limits are exact and frozen", () => {
  assert.equal(PROVENANCE_CITATION_VERSION, "nuxt-skills-source-v1");
  assert.deepEqual(PROVENANCE_LIMITS, {
    maxIdLength: 64,
    maxTitleLength: 200,
    maxUrlLength: 512,
    maxVersionLength: 128,
    maxLicenceLength: 128,
    maxSources: 128,
    maxPins: 128,
    maxCitationLength: 4096,
    maxContentLength: 1048576,
  });
  assert.ok(Object.isFrozen(PROVENANCE_LIMITS));
  assert.deepEqual(PROVENANCE_RECORD_FIELDS, [
    "id",
    "title",
    "url",
    "version",
    "commit",
    "licence",
    "retrievedAt",
    "contentSha256",
  ]);
  assert.deepEqual(PROVENANCE_CITATION_FIELDS, [
    "id",
    "title",
    "url",
    "version",
    "commit",
    "licence",
    "retrieved",
    "content",
  ]);
  assert.ok(Object.isFrozen(PROVENANCE_RECORD_FIELDS));
  assert.ok(Object.isFrozen(PROVENANCE_CITATION_FIELDS));
  assert.ok(Object.isFrozen(PROVENANCE_ERROR_CODES));
  assert.equal(new Set(PROVENANCE_ERROR_CODES).size, PROVENANCE_ERROR_CODES.length);
  for (const code of PROVENANCE_ERROR_CODES) {
    assert.ok(Object.hasOwn(PROVENANCE_ERROR_EXIT_CODES, code), `missing exit code for ${code}`);
  }
  assert.deepEqual({ ...PROVENANCE_EXIT_CODES }, { OK: 0, INTERNAL: 1, USAGE: 2, INTEGRITY: 4 });
});

test("the exit-code mapping is the documented one", () => {
  const documented = {
    PROVENANCE_INPUT_INVALID: 2,
    PROVENANCE_SOURCE_UNKNOWN: 4,
    PROVENANCE_REGISTRY_INVALID: 4,
    PROVENANCE_PIN_INVALID: 4,
    PROVENANCE_PIN_MISSING: 4,
    PROVENANCE_PIN_DUPLICATE: 4,
    PROVENANCE_RECORD_INVALID: 4,
    PROVENANCE_CITATION_INVALID: 4,
    PROVENANCE_LICENCE_MISSING: 4,
    PROVENANCE_LICENCE_BLOCKED: 4,
    PROVENANCE_CONTENT_INVALID: 2,
    PROVENANCE_CONTENT_TOO_LARGE: 2,
  };
  assert.deepEqual({ ...PROVENANCE_ERROR_EXIT_CODES }, documented);
  for (const [code, exitCode] of Object.entries(documented)) {
    assert.equal(provenanceExitCode(new ProvenanceError(code, "message")), exitCode, code);
  }
  assert.equal(provenanceExitCode(new Error("other")), 1);
  assert.equal(provenanceExitCode("not an error"), 1);
});

test("ProvenanceError carries code, field, sourceId and frozen details", () => {
  const error = new ProvenanceError("PROVENANCE_SOURCE_UNKNOWN", "missing", {
    field: "id",
    sourceId: "nuxt-typo",
    details: { id: "nuxt-typo" },
  });
  assert.equal(error.name, "ProvenanceError");
  assert.equal(error.code, "PROVENANCE_SOURCE_UNKNOWN");
  assert.equal(error.field, "id");
  assert.equal(error.sourceId, "nuxt-typo");
  assert.deepEqual({ ...error.details }, { id: "nuxt-typo" });
  assert.ok(Object.isFrozen(error.details));
  assert.match(error.message, /^PROVENANCE_SOURCE_UNKNOWN: missing$/);
  assert.equal(isProvenanceError(error), true);
  assert.equal(isProvenanceError(new Error("other")), false);
  const plain = new ProvenanceError("PROVENANCE_INPUT_INVALID", "plain");
  assert.equal(plain.field, null);
  assert.equal(plain.sourceId, null);
  assert.deepEqual({ ...plain.details }, {});
});

/* ------------------------------------------------------------------ */
/* Resolution                                                          */
/* ------------------------------------------------------------------ */

test("resolves a real source with every metadata field", () => {
  const declaration = declarationFor();
  const pin = pinFor();
  const record = recordFor();
  assert.deepEqual(record, {
    id: "nuxt-docs",
    title: "Nuxt documentation",
    url: "https://nuxt.com/docs",
    version: "4.2.0",
    commit: "4d3b1f0c9a8e7d6c5b4a39281706f5e4d3c2b1a0",
    licence: "CC-BY-4.0",
    retrievedAt: "2026-12-01",
    contentSha256: "842b9dd891e339712fe5fc9ac0db07293e026a922f5021a5aa383816ae72d21c",
  });
  assert.equal(record.title, declaration.title);
  assert.equal(record.url, declaration.url);
  assert.equal(record.licence, declaration.license);
  assert.equal(record.version, pin.version);
  assert.equal(record.commit, pin.commit);
  assert.equal(record.retrievedAt, pin.retrievedAt);
  assert.equal(record.contentSha256, pin.contentSha256);
  assert.deepEqual(Object.keys(record), [...PROVENANCE_RECORD_FIELDS]);
  assert.ok(Object.isFrozen(record));
});

test("resolves from snapshot-shaped source pins as well as lock entries", () => {
  const snapshotPins = LOCK.sources.map((entry) => {
    const declaration = declarationFor(entry.id);
    return {
      id: entry.id,
      version: entry.version,
      commit: entry.commit,
      retrievedAt: entry.retrievedAt,
      contentSha256: entry.contentSha256,
      snapshotPath: entry.snapshotPath,
      url: declaration.url,
      license: declaration.license,
    };
  });
  for (const entry of LOCK.sources) {
    assert.deepEqual(
      resolveSource(entry.id, { registry: REGISTRY, pins: snapshotPins }),
      resolveSource(entry.id, { registry: REGISTRY, pins: LOCK.sources }),
      entry.id,
    );
  }
});

test("resolves every declared source deterministically without mutating input", () => {
  const registryBefore = JSON.stringify(REGISTRY);
  const pinsBefore = JSON.stringify(LOCK.sources);
  const records = REGISTRY.sources.map((source) => recordFor(source.id));
  assert.equal(records.length, REGISTRY.sources.length);
  for (const record of records) {
    assert.equal(record.id, recordFor(record.id).id);
    assert.deepEqual(recordFor(record.id), record);
  }
  const citations = records.map((record) => formatSourceCitation(record));
  assert.equal(new Set(citations).size, citations.length);
  assert.deepEqual(
    [...records].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)).map((record) => record.id),
    [...REGISTRY.sources.map((source) => source.id)].sort(),
  );
  assert.equal(JSON.stringify(REGISTRY), registryBefore);
  assert.equal(JSON.stringify(LOCK.sources), pinsBefore);
});

test("unknown source fails with code 4 and the offending ID, never a fallback", () => {
  const error = expectProvenanceError(
    () => resolveSource("nuxt-typo", { registry: REGISTRY, pins: LOCK.sources }),
    "PROVENANCE_SOURCE_UNKNOWN",
  );
  assert.equal(error.sourceId, "nuxt-typo");
  assert.equal(error.field, "id");
  assert.deepEqual({ ...error.details }, { id: "nuxt-typo" });
  assert.match(error.message, /nuxt-typo/);
  assert.equal(provenanceExitCode(error), 4);
  const constructorError = expectProvenanceError(
    () => resolveSource("constructor", { registry: REGISTRY, pins: LOCK.sources }),
    "PROVENANCE_SOURCE_UNKNOWN",
  );
  assert.equal(constructorError.sourceId, "constructor");
  for (const id of ["toString", "hasOwnProperty"]) {
    // Camel-case prototype names are not slugs, so they fail earlier.
    expectProvenanceError(
      () => resolveSource(id, { registry: REGISTRY, pins: LOCK.sources }),
      "PROVENANCE_INPUT_INVALID",
    );
  }
});

test("a declared source without a pin fails instead of returning partial metadata", () => {
  const pins = LOCK.sources.filter((entry) => entry.id !== "nuxt-docs");
  const error = expectProvenanceError(
    () => resolveSource("nuxt-docs", { registry: REGISTRY, pins }),
    "PROVENANCE_PIN_MISSING",
  );
  assert.equal(error.sourceId, "nuxt-docs");
  assert.equal(provenanceExitCode(error), 4);
});

test("duplicate pins and pins without a registry source are rejected", () => {
  const duplicate = expectProvenanceError(
    () => resolveSource("nuxt-docs", { registry: REGISTRY, pins: [...LOCK.sources, pinFor()] }),
    "PROVENANCE_PIN_DUPLICATE",
  );
  assert.equal(duplicate.sourceId, "nuxt-docs");

  const orphanPin = { ...pinFor(), id: "ghost-source" };
  const orphan = expectProvenanceError(
    () => resolveSource("nuxt-docs", { registry: REGISTRY, pins: [...LOCK.sources, orphanPin] }),
    "PROVENANCE_PIN_INVALID",
  );
  assert.equal(orphan.sourceId, "ghost-source");
});

test("malformed pins are rejected field by field", () => {
  const cases = [
    ["missing id", { ...pinFor(), id: "" }],
    ["non-slug id", { ...pinFor(), id: "Nuxt_Docs" }],
    ["empty version", { ...pinFor(), version: "" }],
    ["long version", { ...pinFor(), version: "v".repeat(PROVENANCE_LIMITS.maxVersionLength + 1) }],
    ["uppercase commit", { ...pinFor(), commit: "4D3B1F0C9A8E7D6C5B4A39281706F5E4D3C2B1A0" }],
    ["short commit", { ...pinFor(), commit: "4d3b1f0" }],
    ["impossible date", { ...pinFor(), retrievedAt: "2026-02-30" }],
    ["non-date", { ...pinFor(), retrievedAt: "01/12/2026" }],
    ["short hash", { ...pinFor(), contentSha256: "842b9d" }],
    ["non-hex hash", { ...pinFor(), contentSha256: "z".repeat(64) }],
    ["null pin", null],
    ["array pin", []],
  ];
  for (const [label, pin] of cases) {
    const pins = LOCK.sources.map((entry) => (entry.id === "nuxt-docs" ? pin : entry));
    expectProvenanceError(() => resolveSource("nuxt-docs", { registry: REGISTRY, pins }), "PROVENANCE_PIN_INVALID");
    assert.ok(label);
  }
});

test("malformed registry entries are rejected", () => {
  const cases = [
    ["registry null", null],
    ["registry array", []],
    ["missing sources", { sourceIds: [] }],
    ["non-array sources", { sources: "nuxt-docs", sourceIds: [] }],
    ["empty sources", { sources: [], sourceIds: [] }],
    ["null entry", { sources: [null], sourceIds: [] }],
    ["missing title", singleSourceRegistry({ title: undefined })],
    ["empty title", singleSourceRegistry({ title: "" })],
    ["long title", singleSourceRegistry({ title: "t".repeat(PROVENANCE_LIMITS.maxTitleLength + 1) })],
    ["control title", singleSourceRegistry({ title: "Nuxt\u0000docs" })],
    ["missing url", singleSourceRegistry({ url: undefined })],
    ["http url", singleSourceRegistry({ url: "http://nuxt.com/docs" })],
    ["credentials url", singleSourceRegistry({ url: "https://user:pass@nuxt.com/docs" })],
    ["port url", singleSourceRegistry({ url: "https://nuxt.com:8443/docs" })],
    ["localhost url", singleSourceRegistry({ url: "https://localhost/docs" })],
    ["loopback url", singleSourceRegistry({ url: "https://127.0.0.1/docs" })],
    ["link-local url", singleSourceRegistry({ url: "https://169.254.169.254/latest" })],
    ["private url", singleSourceRegistry({ url: "https://192.168.1.10/docs" })],
    ["ipv6 loopback url", singleSourceRegistry({ url: "https://[::1]/docs" })],
    ["single-label url", singleSourceRegistry({ url: "https://intranet/docs" })],
    ["non-canonical url", singleSourceRegistry({ url: "HTTPS://nuxt.com/docs" })],
    ["missing licence", singleSourceRegistry({ license: undefined })],
    ["blocked licence", singleSourceRegistry({ license: "Proprietary" })],
    ["malformed licence", singleSourceRegistry({ license: "MIT\u0000" })],
    ["prototype id", singleSourceRegistry({ id: "constructor" })],
    ["non-slug id", singleSourceRegistry({ id: "Nuxt Docs" })],
    ["sourceIds mismatch", singleSourceRegistry({}, { sourceIds: ["other"] })],
    ["sourceIds missing", singleSourceRegistry({}, { sourceIds: undefined })],
    ["duplicate id", { sources: [declarationFor(), declarationFor()], sourceIds: ["nuxt-docs", "nuxt-docs"] }],
    ["unsorted sources", { sources: [declarationFor("vue-docs"), declarationFor("nuxt-docs")], sourceIds: ["vue-docs", "nuxt-docs"] }],
  ];
  for (const [label, registry] of cases) {
    try {
      resolveSource("nuxt-docs", { registry, pins: LOCK.sources });
      assert.fail(`expected ${label} to be rejected`);
    } catch (error) {
      assert.ok(error instanceof ProvenanceError, `${label}: expected ProvenanceError, got ${String(error)}`);
      assert.equal(error.code, "PROVENANCE_REGISTRY_INVALID", label);
    }
  }
});

test("prototype keys never pollute and are rejected", () => {
  const prototypeBefore = Object.getOwnPropertyNames(Object.prototype).sort();
  assert.equal({}.polluted, undefined);

  expectProvenanceError(
    () => resolveSource("nuxt-docs", { registry: singleSourceRegistry({ id: "constructor" }), pins: LOCK.sources }),
    "PROVENANCE_REGISTRY_INVALID",
  );
  expectProvenanceError(
    () => resolveSource("__proto__", { registry: REGISTRY, pins: LOCK.sources }),
    "PROVENANCE_INPUT_INVALID",
  );
  const evilRecord = JSON.parse(
    '{"id":"nuxt-docs","title":"t","url":"https://nuxt.com/docs","version":"1","commit":null,"licence":"MIT","retrievedAt":"2026-12-01","contentSha256":"' +
      "a".repeat(64) +
      '","__proto__":{"polluted":true}}',
  );
  expectProvenanceError(() => formatSourceCitation(evilRecord), "PROVENANCE_RECORD_INVALID");

  // Own __proto__ data properties on registry entries and pins are inert:
  // resolution reads named fields and never walks the prototype chain.
  const inertSource = JSON.parse(
    JSON.stringify(declarationFor()).replace(/^\{/, '{"__proto__":{"polluted":true},'),
  );
  const inertPin = JSON.parse(
    JSON.stringify(pinFor()).replace(/^\{/, '{"__proto__":{"polluted":true},'),
  );
  const inertRegistry = { sources: [inertSource], sourceIds: [inertSource.id] };
  const inertRecord = resolveSource("nuxt-docs", { registry: inertRegistry, pins: [inertPin] });
  assert.equal(inertRecord.id, "nuxt-docs");

  assert.deepEqual(Object.getOwnPropertyNames(Object.prototype).sort(), prototypeBefore);
  assert.equal({}.polluted, undefined);
});

test("oversized inputs are rejected whole", () => {
  expectProvenanceError(
    () => resolveSource("a".repeat(PROVENANCE_LIMITS.maxIdLength + 1), { registry: REGISTRY, pins: LOCK.sources }),
    "PROVENANCE_INPUT_INVALID",
  );
  const manyPins = Array.from({ length: PROVENANCE_LIMITS.maxPins + 1 }, (_, index) => ({
    ...pinFor(),
    id: `pin-${index}`,
  }));
  expectProvenanceError(
    () => resolveSource("nuxt-docs", { registry: REGISTRY, pins: manyPins }),
    "PROVENANCE_PIN_INVALID",
  );
  const record = recordFor();
  expectProvenanceError(
    () => formatCitedContent(record, "x".repeat(PROVENANCE_LIMITS.maxContentLength + 1)),
    "PROVENANCE_CONTENT_TOO_LARGE",
  );
  expectProvenanceError(
    () => parseSourceCitation("x".repeat(PROVENANCE_LIMITS.maxCitationLength + 1)),
    "PROVENANCE_CITATION_INVALID",
  );
});

/* ------------------------------------------------------------------ */
/* Record and serialization                                            */
/* ------------------------------------------------------------------ */

test("serializes the canonical record with fixed field order", () => {
  const serialized = serializeSourceProvenance(recordFor());
  assert.equal(
    serialized,
    '{"id":"nuxt-docs","title":"Nuxt documentation","url":"https://nuxt.com/docs","version":"4.2.0","commit":"4d3b1f0c9a8e7d6c5b4a39281706f5e4d3c2b1a0","licence":"CC-BY-4.0","retrievedAt":"2026-12-01","contentSha256":"842b9dd891e339712fe5fc9ac0db07293e026a922f5021a5aa383816ae72d21c"}',
  );
  assert.deepEqual(Object.keys(JSON.parse(serialized)), [...PROVENANCE_RECORD_FIELDS]);
  assert.equal(serializeSourceProvenance(recordFor()), serialized);
});

test("record validation rejects unknown, missing, mistyped and prototype fields", () => {
  const valid = recordFor();
  const cases = [
    ["missing title", withoutField(valid, "title")],
    ["extra field", { ...valid, extra: "x" }],
    ["null record", null],
    ["array record", []],
    ["class instance", new (class Record {})( )],
    ["title null", { ...valid, title: null }],
    ["http url", { ...valid, url: "http://nuxt.com/docs" }],
    ["uppercase commit", { ...valid, commit: "4D3B1F0C9A8E7D6C5B4A39281706F5E4D3C2B1A0" }],
    ["empty licence", { ...valid, licence: "" }],
    ["invalid date", { ...valid, retrievedAt: "2026-13-01" }],
    ["short hash", { ...valid, contentSha256: "abc" }],
    ["prototype id", { ...valid, id: "constructor" }],
    ["lone surrogate title", { ...valid, title: "bad\uD800title" }],
  ];
  for (const [label, record] of cases) {
    try {
      serializeSourceProvenance(record);
      assert.fail(`expected ${label} to be rejected`);
    } catch (error) {
      assert.ok(error instanceof ProvenanceError, `${label}: expected ProvenanceError, got ${String(error)}`);
      assert.equal(error.code, "PROVENANCE_RECORD_INVALID", label);
    }
  }
  const symbolRecord = { ...valid };
  symbolRecord[Symbol("extra")] = true;
  expectProvenanceError(() => serializeSourceProvenance(symbolRecord), "PROVENANCE_RECORD_INVALID");
  const hiddenRecord = { ...valid };
  Object.defineProperty(hiddenRecord, "hidden", { value: true, enumerable: false });
  expectProvenanceError(() => serializeSourceProvenance(hiddenRecord), "PROVENANCE_RECORD_INVALID");

  const hostileKeyRecord = { ...valid, "/home/secret/source": true };
  const hostileKeyError = expectProvenanceError(
    () => serializeSourceProvenance(hostileKeyRecord),
    "PROVENANCE_RECORD_INVALID",
  );
  assert.equal(hostileKeyError.field, "<unsupported>");
  assert.ok(!hostileKeyError.message.includes("/home/secret"));
});

/* ------------------------------------------------------------------ */
/* Citation                                                            */
/* ------------------------------------------------------------------ */

test("formats the exact documented citation", () => {
  assert.equal(
    formatSourceCitation(recordFor()),
    "nuxt-skills-source-v1 | id=nuxt-docs | title=Nuxt documentation | url=https://nuxt.com/docs | version=4.2.0 | commit=4d3b1f0c9a8e7d6c5b4a39281706f5e4d3c2b1a0 | licence=CC-BY-4.0 | retrieved=2026-12-01 | content=sha256:842b9dd891e339712fe5fc9ac0db07293e026a922f5021a5aa383816ae72d21c",
  );
});

test("citation escapes delimiters and represents a missing commit as none", () => {
  const record = withRecord({ title: "A | B \\ C", commit: null, version: "1.0 | beta" });
  const citation = formatSourceCitation(record);
  assert.ok(citation.includes("title=A \\| B \\\\ C"), citation);
  assert.ok(citation.includes("version=1.0 \\| beta"), citation);
  assert.ok(citation.includes("commit=none"), citation);
  const parsed = parseSourceCitation(citation);
  assert.deepEqual(parsed, record);
});

test("citation round-trips byte for byte", () => {
  for (const source of REGISTRY.sources) {
    const record = recordFor(source.id);
    const citation = formatSourceCitation(record);
    const parsed = parseSourceCitation(citation);
    assert.deepEqual(parsed, record, source.id);
    assert.equal(formatSourceCitation(parsed), citation, source.id);
    assert.equal(serializeSourceProvenance(parsed), serializeSourceProvenance(record), source.id);
  }
});

test("malformed citations are rejected", () => {
  const valid = formatSourceCitation(recordFor());
  const cases = [
    ["non-string", 42],
    ["empty", ""],
    ["wrong tag", valid.replace("nuxt-skills-source-v1", "nuxt-skills-source-v2")],
    ["no spaces", valid.replaceAll(" | ", "|")],
    ["double space", valid.replace(" | id=", " |  id=")],
    ["missing field", valid.replace(/ \| version=[^|]*/, "")],
    ["extra field", `${valid} | extra=1`],
    ["duplicate field", valid.replace(" | title=", " | id=nuxt-docs | title=")],
    ["reordered fields", valid.replace(/id=([^|]*) \| title=([^|]*)/, "title=$2 | id=$1")],
    ["invalid escape", valid.replace("title=Nuxt documentation", "title=Nuxt \\x documentation")],
    ["trailing backslash", valid.replace("title=Nuxt documentation", "title=Nuxt documentation\\")],
    ["bad commit", valid.replace(/commit=[0-9a-f]{40}/, "commit=zzzz")],
    ["content without prefix", valid.replace("content=sha256:", "content=")],
    ["nul", `${valid}\u0000`],
    ["title with raw pipe", valid.replace("title=Nuxt documentation", "title=Nuxt | documentation")],
  ];
  for (const [label, citation] of cases) {
    try {
      parseSourceCitation(citation);
      assert.fail(`expected ${label} to be rejected`);
    } catch (error) {
      assert.ok(error instanceof ProvenanceError, `${label}: expected ProvenanceError, got ${String(error)}`);
      assert.equal(error.code, "PROVENANCE_CITATION_INVALID", label);
    }
  }
});

test("formatting never calls localeCompare", () => {
  const original = String.prototype.localeCompare;
  String.prototype.localeCompare = () => {
    throw new Error("localeCompare must not be called");
  };
  try {
    const records = REGISTRY.sources.map((source) => recordFor(source.id));
    const output = records
      .map((record) => [formatSourceCitation(record), serializeSourceProvenance(record)].join("\n"))
      .join("\n");
    assert.ok(output.includes("nuxt-skills-source-v1"));
  } finally {
    String.prototype.localeCompare = original;
  }
});

const LOCALE_CHILD = `
const fs = await import("node:fs");
const { parseRegistry, parseLockfile, resolveSource, formatSourceCitation, serializeSourceProvenance, formatCitedContent } = await import(process.env.CORE_ENTRY_URL);
const registry = parseRegistry(fs.readFileSync(process.env.REGISTRY_PATH, "utf8"));
const lock = parseLockfile(fs.readFileSync(process.env.LOCK_PATH, "utf8"), registry);
const payload = lock.sources.map((entry) => {
  const record = resolveSource(entry.id, { registry, pins: lock.sources });
  const cited = formatCitedContent(record, "línea İstanbul \\n");
  return {
    id: entry.id,
    citation: formatSourceCitation(record),
    record: serializeSourceProvenance(record),
    cited: cited.text,
    licence: cited.licence,
  };
});
process.stdout.write(JSON.stringify(payload));
`;

test("output is byte-stable across processes under different LANG, LC_ALL and TZ", () => {
  const baseline = runInChild(LOCALE_CHILD, {
    LANG: "C",
    LC_ALL: "C",
    TZ: "UTC",
    PROVENANCE_SENTINEL: "do-not-leak",
  });
  const environments = [
    { LANG: "tr_TR.UTF-8", LC_ALL: "tr_TR.UTF-8", TZ: "Europe/Istanbul" },
    { LANG: "es_ES.UTF-8", LC_ALL: "es_ES.UTF-8", TZ: "America/Los_Angeles" },
    { LANG: "ja_JP.UTF-8", LC_ALL: "ja_JP.UTF-8", TZ: "Asia/Tokyo" },
    { LANG: "tr_TR", LC_ALL: "", TZ: "UTC" },
  ];
  for (const environment of environments) {
    assert.equal(
      runInChild(LOCALE_CHILD, { ...environment, PROVENANCE_SENTINEL: "do-not-leak" }),
      baseline,
      JSON.stringify(environment),
    );
  }
  assert.ok(!baseline.includes("do-not-leak"));
  const parsed = JSON.parse(baseline);
  assert.equal(parsed.length, LOCK.sources.length);
  for (const entry of parsed) {
    assert.equal(entry.licence, declarationFor(entry.id).license);
    assert.ok(entry.cited.startsWith(entry.citation));
  }
});

test("citations leak no absolute host paths or environment data", () => {
  const forbidden = [
    CORE_ROOT,
    process.cwd(),
    homedir(),
    "/home/",
    "/Users/",
    "\\\\",
    "LANG=",
    "LC_ALL=",
    "TZ=",
    "PROVENANCE_SENTINEL",
  ];
  for (const source of REGISTRY.sources) {
    const record = recordFor(source.id);
    const outputs = [
      formatSourceCitation(record),
      serializeSourceProvenance(record),
      formatCitedContent(record, "content").text,
    ];
    for (const output of outputs) {
      for (const value of forbidden) {
        assert.ok(!output.includes(value), `${source.id} leaked ${JSON.stringify(value)}: ${output}`);
      }
    }
  }
  const error = expectProvenanceError(
    () => resolveSource("not-a-source", { registry: REGISTRY, pins: LOCK.sources }),
    "PROVENANCE_SOURCE_UNKNOWN",
  );
  for (const value of [CORE_ROOT, process.cwd(), homedir()]) {
    assert.ok(!error.message.includes(value));
  }
});

/* ------------------------------------------------------------------ */
/* Content with mandatory citation and licence                         */
/* ------------------------------------------------------------------ */

test("content is never emitted without a licence", () => {
  const record = recordFor();
  for (const licence of [undefined, null, "", "   "]) {
    const broken = licence === undefined ? withoutField(record, "licence") : { ...record, licence };
    const error = expectProvenanceError(
      () => formatCitedContent(broken, "secret content"),
      "PROVENANCE_LICENCE_MISSING",
    );
    assert.equal(provenanceExitCode(error), 4);
    assert.ok(!error.message.includes("secret content"));
  }
  expectProvenanceError(
    () => formatCitedContent({ ...record, licence: "Proprietary" }, "content"),
    "PROVENANCE_LICENCE_BLOCKED",
  );
  expectProvenanceError(
    () => formatCitedContent({ ...record, licence: "Unknown-1.0" }, "content"),
    "PROVENANCE_LICENCE_BLOCKED",
  );
});

test("formats content together with its citation and licence", () => {
  const record = recordFor();
  const content = "Use useFetch in setup.\n";
  const cited = formatCitedContent(record, content);
  assert.ok(Object.isFrozen(cited));
  assert.equal(cited.content, content);
  assert.equal(cited.licence, "CC-BY-4.0");
  assert.equal(cited.citation, formatSourceCitation(record));
  assert.equal(cited.text, `${cited.citation}\n${content}`);
  assert.ok(cited.text.includes("CC-BY-4.0"));
  assert.ok(cited.text.includes("sha256:842b9dd8"));
  assert.ok(cited.text.endsWith(content));
});

test("multi-source content keeps each citation separate", () => {
  const first = recordFor("nuxt-docs");
  const second = recordFor("vue-core");
  const firstCited = formatCitedContent(first, "Nuxt routing content");
  const secondCited = formatCitedContent(second, "Vue reactivity content");
  assert.notEqual(firstCited.citation, secondCited.citation);
  assert.ok(firstCited.text.includes("id=nuxt-docs"));
  assert.ok(!firstCited.text.includes("id=vue-core"));
  assert.ok(secondCited.text.includes("id=vue-core"));
  assert.ok(!secondCited.text.includes("id=nuxt-docs"));
  assert.ok(firstCited.text.includes("CC-BY-4.0"));
  assert.ok(secondCited.text.includes("MIT"));
  assert.deepEqual(
    [firstCited, secondCited].sort((left, right) => (left.citation < right.citation ? -1 : 1)).map((cited) => cited.citation),
    [firstCited.citation, secondCited.citation].sort(),
  );
});

test("content argument is validated", () => {
  const record = recordFor();
  expectProvenanceError(() => formatCitedContent(record, 42), "PROVENANCE_CONTENT_INVALID");
  expectProvenanceError(() => formatCitedContent(record, "a\u0000b"), "PROVENANCE_CONTENT_INVALID");
  expectProvenanceError(
    () => formatCitedContent(record, "x".repeat(PROVENANCE_LIMITS.maxContentLength + 1)),
    "PROVENANCE_CONTENT_TOO_LARGE",
  );
});