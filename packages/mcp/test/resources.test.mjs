/**
 * Resource tests for the MCP stdio server (M3-003).
 *
 * Every case is a real subprocess test: the built server is spawned with a
 * sandbox HOME and a project whose session pins a snapshot built from the core
 * fixture corpus, then driven over newline-delimited JSON-RPC on
 * stdin/stdout. Nothing is mocked.
 *
 * Coverage: resources/list derived from the manifest (deterministic, sorted,
 * deduplicated and stable); every documented nuxt-skills:// URI form read
 * through the protocol with MIME type, size and provenance; strict URI
 * rejection (traversal, absolute, backslash, NUL, percent-encoded,
 * query/fragment, empty segments, case, overlong and non-ASCII); unknown
 * resources with the MCP resource-not-found error; a registry unit changed
 * after startup mapped to RESOURCE_READ_FAILED instead of INTERNAL_ERROR;
 * oversized resources refused whole (never truncated); symlinked units never
 * followed;
 * byte-identical repeats; a full-tree fingerprint with nanosecond mtimes
 * proving reads never modify the snapshot; strict params; and the
 * subscribe:false capability declaration.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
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
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  activateSession,
  buildSnapshot,
  readSnapshotManifest,
  readUnitText,
  resolveConfig,
  resolveSnapshotDirectory,
  serializeSnapshotManifest,
} from "@nuxt-skills/core";
import { MAX_RESOURCE_BYTES, MAX_RESOURCE_URI_LENGTH } from "../dist/index.js";

const mcpRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverPath = path.join(mcpRoot, "dist", "index.js");
const CORPUS_ROOT = path.join(mcpRoot, "..", "core", "test", "fixtures", "corpus");
const SCHEME = "nuxt-skills://";

/* ------------------------------------------------------------------ */
/* Sandbox and client                                                  */
/* ------------------------------------------------------------------ */

function sandbox(t) {
  const root = mkdtempSync(path.join(tmpdir(), "nuxt-skills-mcp-resources-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  mkdirSync(home);
  mkdirSync(project);
  const store = path.join(home, "snapshots");
  const snapshotId = buildSnapshot({ corpusRoot: CORPUS_ROOT, storeDir: store }).id;
  return { root, home, project, store, snapshotId };
}

function pin(box, snapshotId = box.snapshotId) {
  const config = resolveConfig({ overrides: { home: box.home }, cwd: box.project });
  activateSession({ config, snapshotId });
}

function envFor(box, extra = {}) {
  return {
    ...process.env,
    HOME: box.home,
    NUXT_SKILLS_HOME: box.home,
    NUXT_SKILLS_SNAPSHOT: "",
    ...extra,
  };
}

function snapshotDirectory(box) {
  return resolveSnapshotDirectory(box.store, box.snapshotId);
}

function manifestOf(box) {
  return readSnapshotManifest(snapshotDirectory(box));
}

function unitAt(box, unitPath) {
  const unit = manifestOf(box).units.find((entry) => entry.path === unitPath);
  assert.ok(unit, "missing fixture unit " + unitPath);
  return unit;
}

/** Inline server with an explicit resource byte limit (tests only). */
function limitedServerArgs(limit) {
  const script = [
    `import { runMcpServer } from ${JSON.stringify(pathToFileURL(serverPath).href)};`,
    "const limit = Number(process.argv[1]);",
    "const code = await runMcpServer(",
    "  { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr },",
    "  { maxResourceBytes: limit },",
    ");",
    "process.exitCode = code;",
  ].join("\n");
  return ["--input-type=module", "-e", script, String(limit)];
}

class StdioClient {
  constructor(options = {}) {
    const args = options.args ?? [serverPath];
    this.child = spawn(process.execPath, [...(options.nodeArgs ?? []), ...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.buffer = "";
    this.lines = [];
    this.waiters = [];
    this.stderr = "";
    this.nextId = 0;
    this.exit = new Promise((resolve) => {
      this.child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => this.receive(chunk));
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });
    this.child.stdin.on("error", () => {});
  }

  receive(chunk) {
    this.buffer += chunk;
    let index = this.buffer.indexOf("\n");
    while (index !== -1) {
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      const waiter = this.waiters.shift();
      if (waiter === undefined) this.lines.push(line);
      else waiter(line);
      index = this.buffer.indexOf("\n");
    }
  }

  send(value) {
    this.child.stdin.write(JSON.stringify(value) + "\n");
  }

  nextLine(timeoutMs = 10_000) {
    const line = this.lines.shift();
    if (line !== undefined) return Promise.resolve(line);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
        reject(new Error("timed out waiting for a protocol line; stderr: " + this.stderr));
      }, timeoutMs);
      const waiter = (value) => {
        clearTimeout(timer);
        resolve(value);
      };
      this.waiters.push(waiter);
    });
  }

  async nextJson(timeoutMs) {
    return JSON.parse(await this.nextLine(timeoutMs));
  }

  async initialize() {
    this.send({
      jsonrpc: "2.0",
      id: this.nextId++,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "resources-test", version: "0.0.0" },
      },
    });
    const response = await this.nextJson();
    assert.equal(response.jsonrpc, "2.0");
    this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    return response;
  }

  async request(method, params, id = this.nextId++) {
    this.send({
      jsonrpc: "2.0",
      id,
      method,
      ...(params === undefined ? {} : { params }),
    });
    return this.nextJson();
  }
}

async function withServer(box, run, options = {}) {
  const client = new StdioClient({
    cwd: box.project,
    env: envFor(box, options.env ?? {}),
    args: options.args,
    nodeArgs: options.nodeArgs ?? [],
  });
  try {
    const initialized = await client.initialize();
    await run(client, initialized);
  } finally {
    client.child.stdin.destroy();
    if (client.child.exitCode === null && client.child.signalCode === null) {
      client.child.kill("SIGKILL");
    }
    await client.exit;
  }
}

/* ------------------------------------------------------------------ */
/* Assertions                                                          */
/* ------------------------------------------------------------------ */

function structured(response) {
  assert.equal(response.jsonrpc, "2.0");
  assert.ok(Object.hasOwn(response, "result"), JSON.stringify(response));
  return response.result;
}

function readContent(response) {
  const result = structured(response);
  assert.equal(result.contents.length, 1);
  return result.contents[0];
}

function expectReadError(response, rpcCode, dataCode) {
  assert.equal(response.jsonrpc, "2.0");
  assert.ok(response.error, JSON.stringify(response));
  assert.equal(response.error.code, rpcCode);
  if (dataCode !== undefined) assert.equal(response.error.data.code, dataCode);
  return response.error;
}

function expectedResourceUris(box) {
  const manifest = manifestOf(box);
  const uris = [];
  for (const unit of manifest.units) {
    if (!unit.text) continue;
    const id = unit.path.startsWith("content/") ? unit.path.slice("content/".length) : unit.path;
    if (unit.kind === "skill") uris.push(SCHEME + "skills/" + id.slice("skills/".length));
    else if (unit.kind === "reference") {
      uris.push(SCHEME + "references/" + id.slice("references/".length));
    }
  }
  for (const source of manifest.sources) uris.push(SCHEME + "sources/" + source.id);
  uris.push(SCHEME + "snapshots/" + box.snapshotId);
  return uris.sort();
}

/** Content hash, size, mode and nanosecond mtime of every file below a root. */
function treeFingerprint(root) {
  const entries = [];
  const walk = (directory) => {
    const info = statSync(directory, { bigint: true });
    entries.push(["d", path.relative(root, directory), info.mode.toString(), info.mtimeNs.toString()]);
    for (const name of readdirSync(directory).sort()) {
      const full = path.join(directory, name);
      const stats = statSync(full, { bigint: true });
      if (stats.isDirectory()) {
        walk(full);
      } else {
        entries.push([
          "f",
          path.relative(root, full),
          stats.size.toString(),
          stats.mode.toString(),
          stats.mtimeNs.toString(),
          createHash("sha256").update(readFileSync(full)).digest("hex"),
        ]);
      }
    }
  };
  walk(root);
  return entries;
}

/* ------------------------------------------------------------------ */
/* resources/list                                                      */
/* ------------------------------------------------------------------ */

test("resources/list is derived from the pinned manifest, sorted, deduplicated and stable", async (t) => {
  const box = sandbox(t);
  pin(box);
  await withServer(box, async (client) => {
    const first = structured(await client.request("resources/list", {}));
    assert.deepEqual(Object.keys(first), ["resources"]);
    const uris = first.resources.map((resource) => resource.uri);
    assert.deepEqual(uris, expectedResourceUris(box));
    assert.deepEqual(uris, [...new Set(uris)].sort());
    for (const resource of first.resources) {
      assert.deepEqual(Object.keys(resource).sort(), ["description", "mimeType", "name", "uri"]);
      assert.ok(resource.name.length > 0);
      assert.ok(resource.description.length > 0);
      assert.ok(["text/markdown", "application/json"].includes(resource.mimeType));
    }
    const second = structured(await client.request("resources/list", {}));
    assert.deepEqual(second, first);
  });
});

/* ------------------------------------------------------------------ */
/* Valid reads                                                         */
/* ------------------------------------------------------------------ */

test("resources/read returns every documented URI form with MIME, size and provenance", async (t) => {
  const box = sandbox(t);
  pin(box);
  await withServer(box, async (client) => {
    const manifest = manifestOf(box);
    const directory = snapshotDirectory(box);
    const documentCases = [
      {
        uri: SCHEME + "skills/SKILL.md",
        kind: "skill",
        id: "skills/SKILL.md",
        unit: unitAt(box, "content/skills/SKILL.md"),
      },
      {
        uri: SCHEME + "skills/nuxt-routing/SKILL.md",
        kind: "skill",
        id: "skills/nuxt-routing/SKILL.md",
        unit: unitAt(box, "content/skills/nuxt-routing/SKILL.md"),
      },
      {
        uri: SCHEME + "references/nuxt-routing/pages.md",
        kind: "reference",
        id: "references/nuxt-routing/pages.md",
        unit: unitAt(box, "content/references/nuxt-routing/pages.md"),
      },
    ];
    for (const entry of documentCases) {
      const content = readContent(await client.request("resources/read", { uri: entry.uri }));
      assert.equal(content.uri, entry.uri);
      assert.equal(content.mimeType, "text/markdown");
      assert.equal(content.text, readUnitText(directory, entry.unit));
      const meta = content._meta;
      assert.equal(meta["nuxt-skills/snapshotId"], box.snapshotId);
      assert.equal(meta["nuxt-skills/size"], entry.unit.bytes);
      assert.equal(Buffer.byteLength(content.text, "utf8"), entry.unit.bytes);
      assert.equal(meta["nuxt-skills/sha256"], entry.unit.sha256);
      const provenance = meta["nuxt-skills/provenance"];
      assert.deepEqual(Object.keys(provenance), ["kind", "id", "sourceIds", "licence", "citations"]);
      assert.equal(provenance.kind, entry.kind);
      assert.equal(provenance.id, entry.id);
      assert.deepEqual(provenance.sourceIds, entry.unit.sourceIds);
      assert.equal(provenance.licence, entry.unit.license);
      assert.equal(provenance.citations.length, entry.unit.sourceIds.length);
      for (const citation of provenance.citations) {
        assert.match(citation, /^nuxt-skills-source-v1 \| id=/);
      }
    }

    const source = readContent(await client.request("resources/read", { uri: SCHEME + "sources/nuxt-docs" }));
    assert.equal(source.uri, SCHEME + "sources/nuxt-docs");
    assert.equal(source.mimeType, "application/json");
    assert.equal(source._meta["nuxt-skills/size"], Buffer.byteLength(source.text, "utf8"));
    const payload = JSON.parse(source.text);
    assert.deepEqual(Object.keys(payload), ["snapshotId", "provenance", "citation", "units"]);
    assert.equal(payload.snapshotId, box.snapshotId);
    assert.deepEqual(Object.keys(payload.provenance), [
      "id",
      "title",
      "url",
      "version",
      "commit",
      "licence",
      "retrievedAt",
      "contentSha256",
    ]);
    assert.equal(payload.provenance.id, "nuxt-docs");
    assert.match(payload.citation, /^nuxt-skills-source-v1 \| id=nuxt-docs/);
    const pinned = manifest.sources.find((entry) => entry.id === "nuxt-docs");
    assert.equal(payload.provenance.contentSha256, pinned.contentSha256);
    const paths = payload.units.map((unit) => unit.path);
    assert.deepEqual(paths, [...paths].sort());
    assert.ok(paths.some((entry) => entry.endsWith("logo.png")), "binary unit is indexed");
    for (const unit of payload.units) {
      const manifestUnit = manifest.units.find((entry) => entry.path === unit.path);
      assert.ok(manifestUnit);
      assert.ok(manifestUnit.sourceIds.includes("nuxt-docs"));
      assert.equal(unit.sha256, manifestUnit.sha256);
      assert.equal(unit.bytes, manifestUnit.bytes);
      assert.equal(unit.kind, manifestUnit.kind);
      assert.equal(unit.text, manifestUnit.text);
      if (unit.path.endsWith("logo.png")) assert.equal(unit.text, false);
    }
    const sourceProvenance = source._meta["nuxt-skills/provenance"];
    assert.deepEqual(sourceProvenance.sourceIds, ["nuxt-docs"]);
    assert.equal(sourceProvenance.licence, payload.provenance.licence);
    assert.equal(sourceProvenance.citations.length, 1);

    const snapshot = readContent(
      await client.request("resources/read", { uri: SCHEME + "snapshots/" + box.snapshotId }),
    );
    assert.equal(snapshot.uri, SCHEME + "snapshots/" + box.snapshotId);
    assert.equal(snapshot.mimeType, "application/json");
    assert.equal(snapshot.text, serializeSnapshotManifest(manifest));
    assert.deepEqual(JSON.parse(snapshot.text), manifest);
    assert.equal(snapshot._meta["nuxt-skills/size"], Buffer.byteLength(snapshot.text, "utf8"));
    const snapshotProvenance = snapshot._meta["nuxt-skills/provenance"];
    assert.equal(snapshotProvenance.kind, "snapshot");
    assert.equal(snapshotProvenance.id, box.snapshotId);
    assert.deepEqual(snapshotProvenance.sourceIds, manifest.sources.map((entry) => entry.id).sort());
    assert.equal(snapshotProvenance.licence, null);
    assert.deepEqual(snapshotProvenance.citations, []);

    const listed = structured(await client.request("resources/list", {}));
    for (const descriptor of listed.resources) {
      const content = readContent(await client.request("resources/read", { uri: descriptor.uri }));
      assert.equal(content.uri, descriptor.uri);
      assert.equal(content.mimeType, descriptor.mimeType);
      assert.equal(typeof content.text, "string");
      assert.equal(content._meta["nuxt-skills/size"], Buffer.byteLength(content.text, "utf8"));
      assert.ok(content._meta["nuxt-skills/provenance"]);
    }
    assert.equal(MAX_RESOURCE_BYTES, 262_144);
    assert.equal(MAX_RESOURCE_URI_LENGTH, 1024);
  });
});

/* ------------------------------------------------------------------ */
/* Strict URI parsing                                                  */
/* ------------------------------------------------------------------ */

test("resources/read rejects traversal, absolute, backslash, NUL and encoded URIs", async (t) => {
  const box = sandbox(t);
  pin(box);
  await withServer(box, async (client) => {
    const invalid = [
      "",
      "skills/nuxt-routing/SKILL.md",
      "nuxt-skills:skills/nuxt-routing/SKILL.md",
      "Nuxt-Skills://skills/nuxt-routing/SKILL.md",
      "NUXT-SKILLS://skills/nuxt-routing/SKILL.md",
      "file:///etc/passwd",
      "nuxt-skills://",
      "nuxt-skills://skills",
      "nuxt-skills://skills/",
      "nuxt-skills://skills//SKILL.md",
      "nuxt-skills://skills/nuxt-routing//SKILL.md",
      "nuxt-skills://skills/nuxt-routing/SKILL.md/",
      "nuxt-skills://Skills/SKILL.md",
      "nuxt-skills://skills/../sources/content/nuxt-docs/docs/routing.md",
      "nuxt-skills://skills/nuxt-routing/../../sources/x",
      "nuxt-skills://references/../../etc/passwd",
      "nuxt-skills://sources/../skills",
      "nuxt-skills://snapshots/../sources/nuxt-docs",
      "nuxt-skills://skills/./SKILL.md",
      "nuxt-skills://skills/%2e%2e/sources/x",
      "nuxt-skills://skills/%2E%2E/SKILL.md",
      "nuxt-skills://skills/%2fetc%2fpasswd",
      "nuxt-skills://skills/nuxt-routing/SKILL.md%00",
      "nuxt-skills://skills/%252e%252e/SKILL.md",
      "nuxt-skills://skills/nuxt-routing\\SKILL.md",
      "nuxt-skills://skills/nuxt-routing/SKILL.md\u0000",
      "nuxt-skills://skills/nuxt-routing/SKILL.md\t",
      "nuxt-skills://skills/nuxt routing/SKILL.md",
      "nuxt-skills://skills/nuxt-routing/SKILL.md?x=1",
      "nuxt-skills://skills/nuxt-routing/SKILL.md#frag",
      "nuxt-skills://skills/nuxt-routing/SKILL.md#0",
      "nuxt-skills://skills/C:/windows",
      "nuxt-skills://skills/nuxt-routing/SKILL.md\u00e9",
      "nuxt-skills://skills/nuxt-routing/SKILL.md\u0301",
      "nuxt-skills://sources/Nuxt-Docs",
      "nuxt-skills://sources/a/b",
      "nuxt-skills://sources/" + "a".repeat(65),
      "nuxt-skills://snapshots/not-a-snapshot-id",
      "nuxt-skills://snapshots/sha256:" + "A".repeat(64),
      "nuxt-skills://skills/" + "a/".repeat(300) + "SKILL.md",
      "nuxt-skills://skills/" + "a".repeat(1100) + "/SKILL.md",
    ];
    for (const uri of invalid) {
      const response = await client.request("resources/read", { uri });
      const error = expectReadError(response, -32602, "RESOURCE_URI_INVALID");
      assert.ok(error.data.detail.length > 0, uri);
      if (uri.length <= 256) {
        assert.equal(error.data.uri, uri);
      } else {
        assert.equal(error.data.uri.length, 256);
        assert.ok(error.data.uri.endsWith("\u2026"));
        assert.ok(uri.startsWith(error.data.uri.slice(0, -1)));
      }
    }
  });
});

test("a registry unit changed after startup maps to RESOURCE_READ_FAILED, never INTERNAL_ERROR", async (t) => {
  const box = sandbox(t);
  pin(box);
  const registry = path.join(snapshotDirectory(box), "sources", "registry.toml");
  const uri = SCHEME + "sources/nuxt-docs";
  await withServer(box, async (client) => {
    // Mutate only after the server has pinned and verified the snapshot.
    writeFileSync(registry, readFileSync(registry, "utf8") + "\n# tampered after startup\n");
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await client.request("resources/read", { uri });
      const error = expectReadError(response, -32603, "RESOURCE_READ_FAILED");
      assert.equal(error.message, "Internal error");
      assert.equal(error.data.uri, uri);
      assert.equal(error.data.cause, "SNAPSHOT_UNIT_CHANGED");
      assert.equal(response.result, undefined);
      assert.ok(!JSON.stringify(response).includes(box.root));
    }
  });
});

test("resources/read reports unknown resources with the MCP resource-not-found error", async (t) => {
  const box = sandbox(t);
  pin(box);
  await withServer(box, async (client) => {
    const unknown = [
      SCHEME + "skills/unknown/SKILL.md",
      SCHEME + "references/unknown/topic.md",
      SCHEME + "sources/unknown",
      SCHEME + "snapshots/sha256:" + "0".repeat(64),
      SCHEME + "skills/nuxt-routing/pages.md",
      SCHEME + "references/nuxt-routing/SKILL.md",
    ];
    for (const uri of unknown) {
      const response = await client.request("resources/read", { uri });
      const error = expectReadError(response, -32002, "RESOURCE_NOT_FOUND");
      assert.equal(error.message, "Resource not found");
      assert.equal(error.data.uri, uri);
    }
  });
});

/* ------------------------------------------------------------------ */
/* Limits and confinement                                              */
/* ------------------------------------------------------------------ */

test("resources/read refuses an oversized resource instead of truncating it", async (t) => {
  const box = sandbox(t);
  pin(box);
  const unit = unitAt(box, "content/skills/SKILL.md");
  const uri = SCHEME + "skills/SKILL.md";
  await withServer(
    box,
    async (client) => {
      const content = readContent(await client.request("resources/read", { uri }));
      assert.equal(Buffer.byteLength(content.text, "utf8"), unit.bytes);
    },
    { args: limitedServerArgs(unit.bytes) },
  );
  await withServer(
    box,
    async (client) => {
      const response = await client.request("resources/read", { uri });
      const error = expectReadError(response, -32603, "RESOURCE_TOO_LARGE");
      assert.equal(error.data.limit, unit.bytes - 1);
      assert.equal(error.data.size, unit.bytes);
      assert.equal(error.data.uri, uri);
      assert.equal(response.result, undefined);
      assert.ok(!JSON.stringify(response).includes("contents"));
    },
    { args: limitedServerArgs(unit.bytes - 1) },
  );
});

test("resources/read never follows a symlinked unit", async (t) => {
  const box = sandbox(t);
  pin(box);
  const unit = unitAt(box, "content/skills/nuxt-routing/SKILL.md");
  const target = path.join(box.root, "outside-secret.md");
  writeFileSync(target, "# SECRET outside the snapshot\n");
  const uri = SCHEME + "skills/nuxt-routing/SKILL.md";
  await withServer(box, async (client) => {
    const absolute = path.join(snapshotDirectory(box), unit.path);
    unlinkSync(absolute);
    symlinkSync(target, absolute);
    const response = await client.request("resources/read", { uri });
    const error = expectReadError(response, -32603, "RESOURCE_READ_FAILED");
    assert.equal(error.data.cause, "SYMLINK_NOT_ALLOWED");
    assert.equal(error.data.uri, uri);
    const serialized = JSON.stringify(response);
    assert.ok(!serialized.includes("SECRET"));
    assert.ok(!serialized.includes(box.root));
  });
});

/* ------------------------------------------------------------------ */
/* Determinism and read-only behaviour                                 */
/* ------------------------------------------------------------------ */

test("resources/read and resources/list are byte-identical when repeated", async (t) => {
  const box = sandbox(t);
  pin(box);
  await withServer(box, async (client) => {
    const requests = [
      { method: "resources/list", params: {} },
      { method: "resources/read", params: { uri: SCHEME + "skills/SKILL.md" } },
      { method: "resources/read", params: { uri: SCHEME + "references/nuxt-routing/pages.md" } },
      { method: "resources/read", params: { uri: SCHEME + "sources/nuxt-docs" } },
      { method: "resources/read", params: { uri: SCHEME + "snapshots/" + box.snapshotId } },
      { method: "resources/read", params: { uri: SCHEME + "skills/../x" } },
    ];
    for (const request of requests) {
      const message = { jsonrpc: "2.0", id: "repeat", method: request.method, params: request.params };
      client.send(message);
      const first = await client.nextLine();
      client.send(message);
      const second = await client.nextLine();
      assert.equal(second, first, request.method);
    }
  });
});

test("reading every resource does not modify the snapshot, the session or the home", async (t) => {
  const box = sandbox(t);
  pin(box);
  const before = treeFingerprint(box.root);
  await withServer(box, async (client) => {
    const listed = structured(await client.request("resources/list", {}));
    for (const descriptor of listed.resources) {
      await client.request("resources/read", { uri: descriptor.uri });
    }
    await client.request("resources/read", { uri: SCHEME + "skills/../sources/x" });
    await client.request("resources/read", { uri: SCHEME + "sources/unknown" });
  });
  const after = treeFingerprint(box.root);
  assert.deepEqual(after, before);
});

/* ------------------------------------------------------------------ */
/* Capabilities and params                                             */
/* ------------------------------------------------------------------ */

test("initialize declares resources with subscribe:false and no prompt capabilities", async (t) => {
  const box = sandbox(t);
  pin(box);
  await withServer(box, async (client, initialized) => {
    assert.deepEqual(initialized.result.capabilities.resources, {
      subscribe: false,
      listChanged: false,
    });
    assert.deepEqual(Object.keys(initialized.result.capabilities).sort(), ["resources", "tools"]);
    for (const forbidden of ["prompts", "sampling", "elicitation", "logging", "experimental"]) {
      assert.ok(!Object.hasOwn(initialized.result.capabilities, forbidden), forbidden);
    }
    const subscribe = await client.request("resources/subscribe", { uri: SCHEME + "skills/SKILL.md" });
    assert.equal(subscribe.error.code, -32601);
    assert.equal(subscribe.error.data.method, "resources/subscribe");
  });
});

test("resources/read validates params strictly", async (t) => {
  const box = sandbox(t);
  pin(box);
  await withServer(box, async (client) => {
    const valid = SCHEME + "skills/SKILL.md";
    const cases = [
      { id: "no-params", message: { jsonrpc: "2.0", id: "no-params", method: "resources/read" } },
      { id: "array", message: { jsonrpc: "2.0", id: "array", method: "resources/read", params: [] } },
      {
        id: "missing-uri",
        message: { jsonrpc: "2.0", id: "missing-uri", method: "resources/read", params: {} },
        field: "uri",
      },
      {
        id: "uri-type",
        message: { jsonrpc: "2.0", id: "uri-type", method: "resources/read", params: { uri: 42 } },
        field: "uri",
      },
      {
        id: "unknown-member",
        message: {
          jsonrpc: "2.0",
          id: "unknown-member",
          method: "resources/read",
          params: { uri: valid, extra: 1 },
        },
        field: "extra",
      },
      {
        id: "meta-type",
        message: {
          jsonrpc: "2.0",
          id: "meta-type",
          method: "resources/read",
          params: { uri: valid, _meta: "no" },
        },
        field: "_meta",
      },
    ];
    for (const entry of cases) {
      client.send(entry.message);
      const response = await client.nextJson();
      assert.equal(response.error.code, -32602);
      assert.equal(response.error.data.code, "INVALID_PARAMS");
      if (entry.field !== undefined) assert.equal(response.error.data.field, entry.field);
    }
    const withMeta = await client.request("resources/read", {
      uri: valid,
      _meta: { progressToken: "token" },
    });
    assert.equal(readContent(withMeta).uri, valid);
    const listArray = await client.request("resources/list", []);
    assert.equal(listArray.error.code, -32602);
    assert.equal(listArray.error.data.code, "INVALID_PARAMS");
  });
});

test("without a pinned snapshot resources/list is empty and reads report SNAPSHOT_UNAVAILABLE", async (t) => {
  const box = sandbox(t);
  await withServer(box, async (client) => {
    const listed = structured(await client.request("resources/list", {}));
    assert.deepEqual(listed, { resources: [] });
    const uri = SCHEME + "skills/SKILL.md";
    const response = await client.request("resources/read", { uri });
    const error = expectReadError(response, -32603, "SNAPSHOT_UNAVAILABLE");
    assert.equal(error.data.uri, uri);
    assert.equal(error.data.cause, "SESSION_NOT_FOUND");
  });
});