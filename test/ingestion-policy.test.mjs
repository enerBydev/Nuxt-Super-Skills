import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Repository root: test/ -> root.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const core = await import(path.join(repoRoot, "packages/core/dist/index.js"));
const { parseArgs, replaceRegistryLicense, runIngest } = await import("../scripts/ingest-sources.mjs");

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const NETWORK_TESTS = process.env.NUXT_SKILLS_NETWORK_TESTS === "1";
// Goldens for the fixture content used below, derived independently with
// node:crypto and the documented aggregate formula.
const INITIAL_TEXT = "# Demo\n\nHello.\n";
const UPDATED_TEXT = "# Demo\n\nHello world.\n";
const INITIAL_FILE_SHA256 = "6789b02d953b1060cc034ac36cfd0c3c4293467f4dd69880ab43d4341e30ff55";
const INITIAL_AGGREGATE = "dd687bf6d7929d19c3a04573205515a67ea44b64976c36deca26f69852be2882";
const UPDATED_FILE_SHA256 = "1f59ada4a749bb3a587f47488dbbf7afcd87bb2265da488fa7e423547a26bcc6";
const UPDATED_AGGREGATE = "79381f80637be12b056f1218a2409fd877e5f5c5419121c778c13e3d57f811ed";

const DOC_SOURCE = {
  id: "demo-docs",
  title: "Demo documentation",
  package: "demo",
  kind: "official-docs",
  url: "https://example.com/docs",
  license: "MIT",
  paths: ["digest/"],
};

function write(root, relativePath, data) {
  const absolute = path.join(root, ...relativePath.split("/"));
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, data);
}

function walkFiles(root, prefix = "") {
  if (!existsSync(root)) return [];
  const files = [];
  const entries = [...readdirSync(root, { withFileTypes: true })].sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
  for (const entry of entries) {
    const relativePath = prefix === "" ? entry.name : prefix + "/" + entry.name;
    if (entry.isDirectory()) files.push(...walkFiles(path.join(root, entry.name), relativePath));
    else files.push(relativePath);
  }
  return files.sort();
}

function readTree(root) {
  const tree = {};
  for (const relativePath of walkFiles(root)) {
    const absolute = path.join(root, ...relativePath.split("/"));
    tree[relativePath] = {
      bytes: readFileSync(absolute).toString("base64"),
      mtimeMs: statSync(absolute).mtimeMs,
    };
  }
  return tree;
}

function capture() {
  return {
    text: "",
    write(value) {
      this.text += value;
    },
  };
}

async function run(repo, options, env = {}) {
  const stdout = capture();
  const stderr = capture();
  const code = await runIngest(
    { mode: null, source: null, bundle: null, network: false, review: null, help: false, ...options },
    { repoRoot: repo, env, stdout, stderr },
  );
  return { code, stdout: stdout.text, stderr: stderr.text };
}

/**
 * Create a fixture repository: registry declarations, locked content and a
 * canonical lockfile derived from that content.
 */
function makeRepo({
  sources = [DOC_SOURCE],
  content = { "demo-docs": { "digest/overview.md": INITIAL_TEXT } },
  pins = {},
  omitFromLock = [],
} = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "nuxt-skills-ingest-"));
  const lines = ["# Fixture registry", ""];
  for (const source of sources) {
    lines.push("[[source]]");
    lines.push('id = "' + source.id + '"');
    lines.push('title = "' + source.title + '"');
    lines.push('package = "' + source.package + '"');
    lines.push('kind = "' + source.kind + '"');
    lines.push('url = "' + source.url + '"');
    if (source.repo !== undefined) lines.push('repo = "' + source.repo + '"');
    lines.push('license = "' + source.license + '"');
    lines.push('paths = [' + source.paths.map((value) => '"' + value + '"').join(", ") + "]");
    lines.push('ref_policy = "' + (source.refPolicy ?? "default-branch") + '"');
    lines.push('trust = "' + (source.trust ?? "official") + '"');
    lines.push('ingest = "' + (source.ingest ?? "reviewed") + '"');
    lines.push("");
  }
  write(root, "sources/registry.toml", lines.join("\n"));

  const entries = [];
  for (const source of sources) {
    for (const [relativePath, data] of Object.entries(content[source.id] ?? {})) {
      write(root, "sources/content/" + source.id + "/" + relativePath, data);
    }
    const files = walkFiles(path.join(root, "sources/content", source.id)).map((relativePath) => {
      const hashed = core.hashContent(readFileSync(path.join(root, "sources/content", source.id, ...relativePath.split("/"))));
      return { path: relativePath, sha256: hashed.sha256, bytes: hashed.bytes, text: hashed.text };
    });
    if (omitFromLock.includes(source.id)) continue;
    const pin = pins[source.id] ?? {};
    entries.push({
      id: source.id,
      version: pin.version ?? "1.0.0",
      ...(pin.commit === undefined ? {} : { commit: pin.commit }),
      retrievedAt: pin.retrievedAt ?? "2026-12-01",
      contentSha256: core.aggregateContentSha256(files),
      snapshotPath: "sources/content/" + source.id,
      files,
    });
  }
  write(root, "sources/registry.lock.json", core.serializeLock({ schemaVersion: 1, sources: entries }));
  return root;
}

function makeBundle(content, metadata = null) {
  const root = mkdtempSync(path.join(tmpdir(), "nuxt-skills-ingest-bundle-"));
  for (const [id, files] of Object.entries(content)) {
    for (const [relativePath, data] of Object.entries(files)) write(root, id + "/" + relativePath, data);
  }
  if (metadata !== null) write(root, "bundle.json", JSON.stringify(metadata, null, 2) + "\n");
  return root;
}

function updateMetadata(overrides = {}) {
  return {
    schema_version: 1,
    sources: {
      "demo-docs": {
        version: "2.0.0",
        commit: COMMIT,
        license: "MIT",
        retrieved_at: "2026-12-19",
        ...overrides,
      },
    },
  };
}

function readProposedLock(repo, review) {
  const registry = core.parseRegistry(readFileSync(path.join(repo, "sources/registry.toml"), "utf8"));
  return core.parseLockfile(readFileSync(path.join(review, "sources/registry.lock.json"), "utf8"), registry);
}

test("fixture ingestion produces the exact expected hash and lock entry", async () => {
  const repo = makeRepo();
  const bundle = makeBundle({ "demo-docs": { "digest/overview.md": "# Demo\r\n\r\nHello world.\r\n" } }, updateMetadata());
  const review = path.join(repo, "reports/ingest");

  const drift = await run(repo, { mode: "check", bundle });
  assert.equal(drift.code, 1, drift.stderr);
  assert.match(drift.stdout, /drift: 1 source/);

  const updated = await run(repo, { mode: "update", bundle, review });
  assert.equal(updated.code, 0, updated.stderr);
  const lock = readProposedLock(repo, review);
  assert.deepEqual(lock.sources, [
    {
      id: "demo-docs",
      version: "2.0.0",
      commit: COMMIT,
      retrievedAt: "2026-12-19",
      contentSha256: UPDATED_AGGREGATE,
      snapshotPath: "sources/content/demo-docs",
      files: [{ path: "digest/overview.md", sha256: UPDATED_FILE_SHA256, bytes: 21, text: true }],
    },
  ]);

  // Independent recomputation from the documented contract, not from core.
  const fileHash = createHash("sha256").update(UPDATED_TEXT).digest("hex");
  const aggregate = createHash("sha256")
    .update("digest/overview.md\u0000text\u0000" + Buffer.byteLength(UPDATED_TEXT, "utf8") + "\u0000" + fileHash + "\n")
    .digest("hex");
  assert.equal(fileHash, UPDATED_FILE_SHA256);
  assert.equal(aggregate, UPDATED_AGGREGATE);
  assert.equal(
    readFileSync(path.join(review, "sources/content/demo-docs/digest/overview.md"), "utf8"),
    UPDATED_TEXT,
    "the proposed content is normalized to LF",
  );

  const applied = await run(repo, { mode: "apply", review });
  assert.equal(applied.code, 0, applied.stderr);
  assert.match(applied.stdout, /applied 1 source/);
  const appliedLock = core.parseLockfile(
    readFileSync(path.join(repo, "sources/registry.lock.json"), "utf8"),
    core.parseRegistry(readFileSync(path.join(repo, "sources/registry.toml"), "utf8")),
  );
  assert.equal(appliedLock.sources[0].version, "2.0.0");
  assert.equal(appliedLock.sources[0].contentSha256, UPDATED_AGGREGATE);
  assert.equal(readFileSync(path.join(repo, "sources/content/demo-docs/digest/overview.md"), "utf8"), UPDATED_TEXT);

  const again = await run(repo, { mode: "apply", review });
  assert.equal(again.code, 0);
  assert.match(again.stdout, /already applied/);
});

test("the shipped fixture goldens match the documented aggregate formula", () => {
  const fileHash = createHash("sha256").update(INITIAL_TEXT).digest("hex");
  const aggregate = createHash("sha256")
    .update("digest/overview.md\u0000text\u0000" + Buffer.byteLength(INITIAL_TEXT, "utf8") + "\u0000" + fileHash + "\n")
    .digest("hex");
  assert.equal(fileHash, INITIAL_FILE_SHA256);
  assert.equal(aggregate, INITIAL_AGGREGATE);
});

test("an unknown licence blocks with an actionable message", async () => {
  for (const license of ["LicenseRef-Proprietary", "GPL-3.0-only", "WTFPL"]) {
    const repo = makeRepo();
    const bundle = makeBundle({ "demo-docs": { "digest/overview.md": UPDATED_TEXT } }, updateMetadata({ license }));
    const review = path.join(repo, "reports/ingest");
    const result = await run(repo, { mode: "update", bundle, review });
    assert.equal(result.code, 4, license);
    assert.match(result.stderr, /INGEST_LICENSE_BLOCKED/);
    assert.match(result.stderr, /"demo-docs"/);
    assert.ok(result.stderr.includes('"' + license + '"'), result.stderr);
    assert.match(result.stderr, /blocked/);
    assert.match(result.stderr, /permission|Clarify/);
    assert.equal(existsSync(review), false, "a blocked source writes nothing");
  }
});

test("credentials from the environment are never written or echoed", async () => {
  const repo = makeRepo();
  const bundle = makeBundle({ "demo-docs": { "digest/overview.md": UPDATED_TEXT } }, updateMetadata());
  const review = path.join(repo, "reports/ingest");
  const canary = "canary-token-4f6a9c2e";
  const env = {
    NUXT_SKILLS_HTTP_AUTHORIZATION: "Bearer " + canary,
    GITHUB_TOKEN: canary,
    NUXT_SKILLS_CANARY_SECRET: canary,
  };
  const result = await run(repo, { mode: "update", bundle, review }, env);
  assert.equal(result.code, 0, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(canary));
  for (const relativePath of walkFiles(repo)) {
    const absolute = path.join(repo, ...relativePath.split("/"));
    assert.doesNotMatch(readFileSync(absolute, "utf8"), new RegExp(canary), relativePath + " contains the credential canary");
  }
});

test("the review diff shows version, commit, licence, size and hash", async () => {
  const repo = makeRepo();
  const bundle = makeBundle({ "demo-docs": { "digest/overview.md": UPDATED_TEXT } }, updateMetadata({ license: "Apache-2.0" }));
  const review = path.join(repo, "reports/ingest");
  const result = await run(repo, { mode: "update", bundle, review });
  assert.equal(result.code, 0, result.stderr);

  const diff = readFileSync(path.join(review, "ingest.diff"), "utf8");
  assert.match(diff, /^- {6}"version": "1.0.0",$/m);
  assert.match(diff, /^\+ {6}"version": "2.0.0",$/m);
  assert.match(diff, new RegExp('^\\+ {6}"commit": "' + COMMIT + '",$', "m"));
  assert.match(diff, /^-license = "MIT"$/m);
  assert.match(diff, /^\+license = "Apache-2.0"$/m);
  assert.match(diff, /^- {10}"bytes": 15,$/m);
  assert.match(diff, /^\+ {10}"bytes": 21,$/m);
  assert.match(diff, new RegExp('^- {6}"content_sha256": "' + INITIAL_AGGREGATE + '",$', "m"));
  assert.match(diff, new RegExp('^\\+ {6}"content_sha256": "' + UPDATED_AGGREGATE + '",$', "m"));
  assert.match(diff, new RegExp('^- {10}"sha256": "' + INITIAL_FILE_SHA256 + '",$', "m"));
  assert.match(diff, new RegExp('^\\+ {10}"sha256": "' + UPDATED_FILE_SHA256 + '",$', "m"));

  const summary = readFileSync(path.join(review, "ingest-summary.md"), "utf8");
  for (const column of ["Version", "Commit", "Licence", "Size (bytes)", "SHA-256"]) {
    assert.ok(summary.includes("| " + column + " |"), column);
  }
  assert.match(summary, /1\.0\.0 -> 2\.0\.0/);
  assert.match(summary, new RegExp("\\(none\\) -> " + COMMIT));
  assert.match(summary, /MIT -> Apache-2\.0/);
  assert.match(summary, /15 -> 21/);
  assert.ok(summary.includes(INITIAL_AGGREGATE + " -> " + UPDATED_AGGREGATE), summary);
});

test("the offline path never calls fetch (network canary)", async () => {
  const repo = makeRepo();
  const bundle = makeBundle({ "demo-docs": { "digest/overview.md": UPDATED_TEXT } }, updateMetadata());
  const review = path.join(repo, "reports/ingest");
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = () => {
    calls += 1;
    throw new Error("network access is forbidden in the normal suite");
  };
  try {
    const updated = await run(repo, { mode: "update", bundle, review });
    assert.equal(updated.code, 0, updated.stderr);
    const gated = await run(repo, { mode: "check", network: true });
    assert.equal(gated.code, 2);
    assert.match(gated.stderr, /INGEST_NETWORK_DISABLED/);
    assert.equal(calls, 0, "no fetch call happened offline or before the gate");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("network mode is explicitly opt-in and skipped by default", { skip: NETWORK_TESTS ? false : "set NUXT_SKILLS_NETWORK_TESTS=1 to run network tests" }, async () => {
  const source = { ...DOC_SOURCE, id: "example-docs", url: "https://example.com/", paths: ["digest/"] };
  const repo = makeRepo({ sources: [source], content: { "example-docs": { "digest/index.html": "placeholder\n" } } });
  const review = path.join(repo, "reports/ingest");
  const result = await run(repo, { mode: "update", network: true, review }, { NUXT_SKILLS_NETWORK: "1" });
  assert.equal(result.code, 0, result.stderr);
  const registry = core.parseRegistry(readFileSync(path.join(repo, "sources/registry.toml"), "utf8"));
  const lock = core.parseLockfile(readFileSync(path.join(review, "sources/registry.lock.json"), "utf8"), registry);
  assert.equal(lock.sources[0].files.length, 1);
  assert.equal(lock.sources[0].files[0].path, "digest/index.html");
  assert.match(lock.sources[0].files[0].sha256, /^[0-9a-f]{64}$/);
  assert.notEqual(lock.sources[0].files[0].sha256, core.hashContent(Buffer.from("placeholder\n")).sha256);
});

test("--apply refuses a review whose diff no longer matches", async () => {
  const repo = makeRepo();
  const bundle = makeBundle({ "demo-docs": { "digest/overview.md": UPDATED_TEXT } }, updateMetadata());
  const review = path.join(repo, "reports/ingest");
  assert.equal((await run(repo, { mode: "update", bundle, review })).code, 0);
  const proposedRegistry = path.join(review, "sources/registry.toml");
  writeFileSync(proposedRegistry, readFileSync(proposedRegistry, "utf8") + "# edited after review\n");
  const before = readTree(path.join(repo, "sources"));
  const result = await run(repo, { mode: "apply", review });
  assert.equal(result.code, 4);
  assert.match(result.stderr, /INGEST_REVIEW_STALE/);
  assert.deepEqual(readTree(path.join(repo, "sources")), before);
});

test("--apply refuses tampered review content", async () => {
  const repo = makeRepo();
  const bundle = makeBundle({ "demo-docs": { "digest/overview.md": UPDATED_TEXT } }, updateMetadata());
  const review = path.join(repo, "reports/ingest");
  assert.equal((await run(repo, { mode: "update", bundle, review })).code, 0);
  writeFileSync(path.join(review, "sources/content/demo-docs/digest/overview.md"), "tampered\n");
  const before = readTree(path.join(repo, "sources"));
  const result = await run(repo, { mode: "apply", review });
  assert.equal(result.code, 4);
  assert.match(result.stderr, /INTEGRITY_MISMATCH/);
  assert.deepEqual(readTree(path.join(repo, "sources")), before);
});

test("content outside the declared paths is rejected", async () => {
  const repo = makeRepo();
  const bundle = makeBundle(
    { "demo-docs": { "digest/overview.md": UPDATED_TEXT, "private/secret.md": "not allowed\n" } },
    updateMetadata(),
  );
  const result = await run(repo, { mode: "update", bundle, review: path.join(repo, "reports/ingest") });
  assert.equal(result.code, 4);
  assert.match(result.stderr, /INGEST_PATH_NOT_ALLOWED/);
  assert.match(result.stderr, /"demo-docs"/);
  assert.match(result.stderr, /private\/secret\.md/);
});

test("a symlink in the bundle is rejected", async () => {
  const repo = makeRepo();
  const bundle = makeBundle({ "demo-docs": { "digest/overview.md": UPDATED_TEXT } });
  symlinkSync("/etc/hostname", path.join(bundle, "demo-docs/digest/link.md"));
  const result = await run(repo, { mode: "update", bundle, review: path.join(repo, "reports/ingest") });
  assert.equal(result.code, 4);
  assert.match(result.stderr, /symbolic links are not allowed/);
});

test("--update writes only inside the review directory", async () => {
  const repo = makeRepo();
  const bundle = makeBundle({ "demo-docs": { "digest/overview.md": UPDATED_TEXT } }, updateMetadata());
  const before = readTree(path.join(repo, "sources"));
  const result = await run(repo, { mode: "update", bundle, review: path.join(repo, "reports/ingest") });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(readTree(path.join(repo, "sources")), before);
});

test("an unchanged re-read writes nothing", async () => {
  const repo = makeRepo();
  const review = path.join(repo, "reports/ingest");
  const result = await run(repo, { mode: "update", review });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /no changes: nothing written/);
  assert.equal(existsSync(review), false);
});

test("the shipped registry has no drift", async () => {
  const result = await run(repoRoot, { mode: "check" });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /no drift: 7 source/);
});

test("the argument grammar enforces one mode and the network rules", () => {
  assert.throws(() => parseArgs([]), /one of --check, --update or --apply/);
  assert.throws(() => parseArgs(["--check", "--update"]), /mutually exclusive/);
  assert.throws(() => parseArgs(["--apply", "--network"]), /--network cannot be combined with --apply/);
  assert.throws(() => parseArgs(["--apply", "--bundle", "x"]), /--bundle cannot be combined with --apply/);
  assert.throws(() => parseArgs(["--apply", "--source", "x"]), /--source scopes/);
  assert.throws(() => parseArgs(["--check", "--bundle", "x", "--network"]), /--network and --bundle are mutually exclusive/);
  assert.throws(() => parseArgs(["--check", "--wat"]), /unknown argument/);
  assert.throws(() => parseArgs(["--check", "--source"]), /--source needs a value/);
  assert.equal(parseArgs(["--check"]).mode, "check");
  assert.equal(parseArgs(["--update", "--network"]).network, true);
});

test("--source scopes one update and an unknown source is exit 3", async () => {
  const other = { ...DOC_SOURCE, id: "other-docs", title: "Other documentation", url: "https://example.org/docs" };
  const repo = makeRepo({
    sources: [DOC_SOURCE, other],
    content: {
      "demo-docs": { "digest/overview.md": INITIAL_TEXT },
      "other-docs": { "digest/overview.md": "Other content.\n" },
    },
  });
  const bundle = makeBundle({ "demo-docs": { "digest/overview.md": UPDATED_TEXT } }, updateMetadata());
  const review = path.join(repo, "reports/ingest");
  const updated = await run(repo, { mode: "update", source: "demo-docs", bundle, review });
  assert.equal(updated.code, 0, updated.stderr);
  const lock = readProposedLock(repo, review);
  const otherEntry = lock.sources.find((entry) => entry.id === "other-docs");
  assert.equal(otherEntry.contentSha256, core.aggregateContentSha256(otherEntry.files));
  assert.notEqual(otherEntry.contentSha256, UPDATED_AGGREGATE);
  assert.match(updated.stdout, /demo-docs/);
  assert.doesNotMatch(updated.stdout, /other-docs/);
  const unknown = await run(repo, { mode: "check", source: "nope" });
  assert.equal(unknown.code, 3);
  assert.match(unknown.stderr, /INGEST_SOURCE_UNKNOWN/);
});

test("a source declared in the registry but missing from the lock is extended", async () => {
  const other = { ...DOC_SOURCE, id: "other-docs", title: "Other documentation", url: "https://example.org/docs" };
  const repo = makeRepo({
    sources: [DOC_SOURCE, other],
    content: {
      "demo-docs": { "digest/overview.md": INITIAL_TEXT },
      "other-docs": { "digest/overview.md": "Other content.\n" },
    },
    omitFromLock: ["other-docs"],
  });
  const bundle = makeBundle(
    {
      "demo-docs": { "digest/overview.md": INITIAL_TEXT },
      "other-docs": { "digest/overview.md": "Other content.\n" },
    },
    { schema_version: 1, sources: { "other-docs": { version: "9.9.9", retrieved_at: "2026-12-19" } } },
  );
  const review = path.join(repo, "reports/ingest");
  const drift = await run(repo, { mode: "check", bundle });
  assert.equal(drift.code, 1, drift.stderr);
  const updated = await run(repo, { mode: "update", bundle, review });
  assert.equal(updated.code, 0, updated.stderr);
  const lock = readProposedLock(repo, review);
  assert.deepEqual(lock.sources.map((entry) => entry.id), ["demo-docs", "other-docs"]);
  assert.equal(lock.sources.find((entry) => entry.id === "other-docs").version, "9.9.9");
  const applied = await run(repo, { mode: "apply", review });
  assert.equal(applied.code, 0, applied.stderr);
});

test("binary content keeps its exact bytes and byte hash", async () => {
  const binary = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x0a, 0x0d]);
  const repo = makeRepo({ content: { "demo-docs": { "digest/overview.md": INITIAL_TEXT } } });
  const bundle = makeBundle({ "demo-docs": { "digest/blob.bin": binary } }, updateMetadata({ retrieved_at: "2026-12-19" }));
  const review = path.join(repo, "reports/ingest");
  const result = await run(repo, { mode: "update", bundle, review });
  assert.equal(result.code, 0, result.stderr);
  const lock = readProposedLock(repo, review);
  const file = lock.sources[0].files.find((entry) => entry.path === "digest/blob.bin");
  assert.equal(file.text, false);
  assert.equal(file.bytes, binary.length);
  assert.equal(file.sha256, createHash("sha256").update(binary).digest("hex"));
  assert.deepEqual(readFileSync(path.join(review, "sources/content/demo-docs/digest/blob.bin")), binary);
});

test("the network environment opt-in alone never enables fetching", async () => {
  const repo = makeRepo();
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = () => {
    calls += 1;
    throw new Error("network access is forbidden in the normal suite");
  };
  try {
    const result = await run(repo, { mode: "check" }, { NUXT_SKILLS_NETWORK: "1" });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("replaceRegistryLicense preserves the rest of the document", () => {
  const text = [
    "# header",
    "[[source]]",
    'id = "demo-docs"',
    'license = "MIT" # reviewed upstream',
    "",
    "[[source]]",
    'id = "other-docs"',
    'license = "ISC"',
    "",
  ].join("\n");
  const edited = replaceRegistryLicense(text, "demo-docs", "Apache-2.0");
  assert.equal(edited, text.replace('license = "MIT" # reviewed upstream', 'license = "Apache-2.0" # reviewed upstream'));
  assert.match(edited, /id = "other-docs"\nlicense = "ISC"/);
  assert.throws(() => replaceRegistryLicense(text, "missing", "MIT"), /not declared/);
});

