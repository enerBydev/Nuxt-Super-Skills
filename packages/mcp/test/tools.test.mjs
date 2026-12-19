/**
 * Tool tests for the MCP stdio server (M3-002).
 *
 * Every case is a real subprocess test: the built server is spawned with a
 * sandbox HOME and a project directory whose session pins a snapshot built
 * from the core fixture corpus, then driven over newline-delimited JSON-RPC
 * on stdin/stdout. Nothing is mocked.
 *
 * Coverage: tools/list registration and input schemas; each tool's valid
 * path; every invalid type, unknown field and out-of-bound value; unknown
 * document/chunk/source IDs; empty results; provenance presence; snapshot
 * pinning at startup (never switched per call); snapshot_info path hygiene;
 * byte-identical determinism; and no-write/no-exec/no-network canaries.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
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
import {
  activateSession,
  buildSnapshot,
  readSnapshotManifest,
  resolveConfig,
  resolveSnapshotDirectory,
  tokenize,
} from "@nuxt-skills/core";
import { createToolRuntime, openToolSession } from "../dist/index.js";

const mcpRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverPath = path.join(mcpRoot, "dist", "index.js");
const CORPUS_ROOT = path.join(mcpRoot, "..", "core", "test", "fixtures", "corpus");

/* ------------------------------------------------------------------ */
/* Sandbox and client                                                  */
/* ------------------------------------------------------------------ */

function sandbox(t) {
  const root = mkdtempSync(path.join(tmpdir(), "nuxt-skills-mcp-tools-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  mkdirSync(home);
  mkdirSync(project);
  const snapshotId = buildSnapshot({
    corpusRoot: CORPUS_ROOT,
    storeDir: path.join(home, "snapshots"),
  }).id;
  return { root, home, project, snapshotId };
}

function pin(box, snapshotId = box.snapshotId) {
  const config = resolveConfig({ overrides: { home: box.home }, cwd: box.project });
  activateSession({ config, snapshotId });
}

/**
 * Pad one locked source unit of a corpus copy and recompose the fixture
 * lockfile (raw bytes, normalized text SHA-256 and the source aggregate), so a
 * snapshot built from it passes real verification instead of bypassing it.
 */
function padCorpusUnit(corpus, totalBytes) {
  const sourceId = "nuxt-docs";
  const relative = "docs/routing.md";
  const unitPath = path.join(corpus, "sources", "content", sourceId, relative);
  const original = readFileSync(unitPath);
  const padded = Buffer.concat([original, Buffer.alloc(totalBytes - original.length, 0x61)]);
  writeFileSync(unitPath, padded);
  const normalized = padded.toString("utf8").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const fileSha = createHash("sha256").update(Buffer.from(normalized, "utf8")).digest("hex");
  const lockPath = path.join(corpus, "sources", "registry.lock.json");
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  const entry = lock.sources.find((source) => source.id === sourceId);
  const file = entry.files.find((candidate) => candidate.path === relative);
  file.bytes = padded.length;
  file.sha256 = fileSha;
  const aggregate = createHash("sha256");
  const sorted = [...entry.files].sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
  for (const locked of sorted) {
    aggregate.update(
      `${locked.path}\u0000${locked.text ? "text" : "binary"}\u0000${locked.bytes}\u0000${locked.sha256}\n`,
    );
  }
  entry.content_sha256 = aggregate.digest("hex");
  writeFileSync(lockPath, JSON.stringify(lock, null, 2) + "\n");
  return `sources/content/${sourceId}/${relative}`;
}

function sandboxWithOversizedUnit(t, totalBytes) {
  const root = mkdtempSync(path.join(tmpdir(), "nuxt-skills-mcp-oversized-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  mkdirSync(home);
  mkdirSync(project);
  const corpus = path.join(root, "corpus");
  cpSync(CORPUS_ROOT, corpus, { recursive: true });
  const oversizedId = padCorpusUnit(corpus, totalBytes);
  const snapshotId = buildSnapshot({ corpusRoot: corpus, storeDir: path.join(home, "snapshots") }).id;
  return { root, home, project, snapshotId, oversizedId };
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

class StdioClient {
  constructor(options = {}) {
    this.child = spawn(process.execPath, [ ...(options.nodeArgs ?? []), serverPath ], {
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
        clientInfo: { name: "tools-test", version: "0.0.0" },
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

  async callTool(name, args, id = this.nextId++) {
    const params = { name };
    if (args !== undefined) params.arguments = args;
    return this.request("tools/call", params, id);
  }

  close() {
    this.child.stdin.end();
  }

  waitExit(timeoutMs = 10_000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("server did not exit")), timeoutMs);
      this.exit.then((value) => {
        clearTimeout(timer);
        resolve(value);
      });
    });
  }
}

async function withServer(box, run, options = {}) {
  const client = new StdioClient({
    cwd: box.project,
    env: envFor(box, options.env ?? {}),
    nodeArgs: options.nodeArgs ?? [],
  });
  try {
    await client.initialize();
    await run(client);
  } finally {
    client.child.stdin.destroy();
    if (client.child.exitCode === null && client.child.signalCode === null) {
      client.child.kill("SIGKILL");
    }
    await client.exit;
  }
}

function structured(response) {
  assert.equal(response.jsonrpc, "2.0");
  assert.ok(Object.hasOwn(response, "result"), JSON.stringify(response));
  return response.result;
}

function toolData(response) {
  const result = structured(response);
  assert.equal(result.isError, undefined, JSON.stringify(result));
  return result.structuredContent;
}

function toolError(response) {
  const result = structured(response);
  assert.equal(result.isError, true, JSON.stringify(result));
  assert.equal(result.content[0].type, "text");
  return result.structuredContent.error;
}

function paramsError(response, code) {
  assert.equal(response.jsonrpc, "2.0");
  assert.equal(response.error.code, -32602);
  assert.equal(response.error.data.code, code);
  return response.error.data;
}

/** Every string in a JSON value, with its key path. */
function strings(value, prefix = "$", out = []) {
  if (typeof value === "string") out.push([prefix, value]);
  else if (Array.isArray(value)) value.forEach((item, index) => strings(item, prefix + "[" + index + "]", out));
  else if (typeof value === "object" && value !== null) {
    for (const [key, item] of Object.entries(value)) strings(item, prefix + "." + key, out);
  }
  return out;
}

/** Content hash, size and mtime of every file below a root. */
function treeFingerprint(root) {
  const entries = [];
  const walk = (directory) => {
    for (const name of readdirSync(directory).sort()) {
      const full = path.join(directory, name);
      const info = statSync(full);
      if (info.isDirectory()) {
        entries.push(["d", path.relative(root, full)]);
        walk(full);
      } else {
        entries.push([
          "f",
          path.relative(root, full),
          info.size,
          info.mtimeMs,
          createHash("sha256").update(readFileSync(full)).digest("hex"),
        ]);
      }
    }
  };
  walk(root);
  return entries;
}

/* ------------------------------------------------------------------ */
/* tools/list                                                          */
/* ------------------------------------------------------------------ */

const EXPECTED_TOOLS = [
  "search_docs",
  "get_doc",
  "list_skills",
  "list_sources",
  "get_source",
  "snapshot_info",
];

test("tools/list registers exactly the six read-only tools with input schemas", async (t) => {
  const box = sandbox(t);
  pin(box);
  await withServer(box, async (client) => {
    const response = await client.request("tools/list", {});
    const result = structured(response);
    assert.deepEqual(
      result.tools.map((tool) => tool.name),
      EXPECTED_TOOLS,
    );
    for (const tool of result.tools) {
      assert.equal(typeof tool.description, "string");
      assert.ok(tool.description.length > 0, tool.name + " has no description");
      assert.equal(tool.inputSchema.type, "object");
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.deepEqual(tool.annotations, {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
      for (const key of Object.keys(tool.inputSchema.properties ?? {})) {
        assert.equal(typeof tool.inputSchema.properties[key].type, "string");
      }
    }
    const byName = Object.fromEntries(result.tools.map((tool) => [tool.name, tool]));
    assert.deepEqual(byName.search_docs.inputSchema.required, ["query"]);
    assert.deepEqual(Object.keys(byName.search_docs.inputSchema.properties).sort(), [
      "limit",
      "maxTokens",
      "query",
      "skill",
      "source",
    ]);
    assert.deepEqual(byName.get_doc.inputSchema.required, ["id"]);
    assert.deepEqual(Object.keys(byName.get_doc.inputSchema.properties).sort(), [
      "id",
      "maxTokens",
    ]);
    assert.deepEqual(byName.get_source.inputSchema.required, ["sourceId"]);
    for (const name of ["list_skills", "list_sources", "snapshot_info"]) {
      assert.deepEqual(byName[name].inputSchema.properties, {});
    }
  });
});

/* ------------------------------------------------------------------ */
/* Valid paths                                                         */
/* ------------------------------------------------------------------ */

test("list_skills returns sorted skills with provenance", async (t) => {
  const box = sandbox(t);
  pin(box);
  await withServer(box, async (client) => {
    const data = toolData(await client.callTool("list_skills"));
    assert.equal(data.snapshotId, box.snapshotId);
    assert.ok(data.total > 1);
    assert.equal(data.skills.length, data.total);
    const ids = data.skills.map((skill) => skill.id);
    assert.deepEqual(ids, [...ids].sort());
    for (const skill of data.skills) {
      assert.ok(skill.id.startsWith("skills/"));
      assert.equal(typeof skill.name, "string");
      assert.ok(skill.name.length > 0);
      assert.equal(typeof skill.description, "string");
      assert.ok(["router", "domain"].includes(skill.role));
      assert.ok(Array.isArray(skill.sourceIds));
      assert.equal(typeof skill.licence, "string");
      assert.equal(skill.citations.length, skill.sourceIds.length);
      for (const citation of skill.citations) {
        assert.match(citation, /^nuxt-skills-source-v1 \| id=/);
      }
    }
  });
});

test("list_sources returns sorted sources with provenance and unit counts", async (t) => {
  const box = sandbox(t);
  pin(box);
  await withServer(box, async (client) => {
    const data = toolData(await client.callTool("list_sources"));
    assert.equal(data.snapshotId, box.snapshotId);
    assert.equal(data.total, 5);
    const ids = data.sources.map((source) => source.id);
    assert.deepEqual(ids, [...ids].sort());
    for (const source of data.sources) {
      assert.equal(typeof source.title, "string");
      assert.match(source.url, /^https?:\/\//);
      assert.equal(typeof source.version, "string");
      assert.equal(typeof source.licence, "string");
      assert.match(source.contentSha256, /^[0-9a-f]{64}$/);
      assert.equal(typeof source.units, "number");
      assert.match(source.citation, /^nuxt-skills-source-v1 \| id=/);
    }
  });
});

test("get_source returns the provenance record and derived units", async (t) => {
  const box = sandbox(t);
  pin(box);
  await withServer(box, async (client) => {
    const data = toolData(await client.callTool("get_source", { sourceId: "nuxt-docs" }));
    assert.equal(data.snapshotId, box.snapshotId);
    assert.deepEqual(Object.keys(data.provenance), [
      "id",
      "title",
      "url",
      "version",
      "commit",
      "licence",
      "retrievedAt",
      "contentSha256",
    ]);
    assert.equal(data.provenance.id, "nuxt-docs");
    assert.match(data.citation, /id=nuxt-docs/);
    assert.ok(data.units.length > 0);
    const paths = data.units.map((unit) => unit.path);
    assert.deepEqual(paths, [...paths].sort());
    for (const unit of data.units) {
      assert.ok(!unit.path.startsWith("/") && !unit.path.split("/").includes(".."));
      assert.match(unit.sha256, /^[0-9a-f]{64}$/);
      assert.equal(typeof unit.bytes, "number");
      assert.equal(typeof unit.text, "boolean");
    }
  });
});

test("snapshot_info reports counts and bytes without any path", async (t) => {
  const box = sandbox(t);
  const directory = resolveSnapshotDirectory(
    path.join(box.home, "snapshots"),
    box.snapshotId,
  );
  const manifest = readSnapshotManifest(directory);
  pin(box);
  await withServer(box, async (client) => {
    const data = toolData(await client.callTool("snapshot_info"));
    assert.deepEqual(Object.keys(data), [
      "snapshotId",
      "schema",
      "sourceCount",
      "unitCount",
      "byteCount",
      "documentCount",
    ]);
    assert.equal(data.snapshotId, box.snapshotId);
    assert.deepEqual(data.schema, { name: "nuxt-skills-snapshot", version: 1 });
    assert.equal(data.sourceCount, manifest.sources.length);
    assert.equal(data.unitCount, manifest.units.length);
    assert.equal(
      data.byteCount,
      manifest.units.reduce((total, unit) => total + unit.bytes, 0),
    );
    assert.ok(data.documentCount > 0);
    assert.ok(data.documentCount < data.unitCount);
    // Path hygiene: no absolute or host path, no path-like key, no separator.
    for (const [key, value] of strings(data)) {
      assert.ok(!key.toLowerCase().includes("path"), key + " looks path-like");
      assert.ok(!value.startsWith("/"), key + " is absolute: " + value);
      assert.ok(!value.includes(box.root), key + " leaks the sandbox: " + value);
      assert.ok(!value.includes(box.home), key + " leaks the home: " + value);
      assert.ok(!/[\\/]/.test(value) || value.startsWith("sha256:"), key + ": " + value);
    }
  });
});

test("get_doc returns a document and its chunk with provenance", async (t) => {
  const box = sandbox(t);
  pin(box);
  await withServer(box, async (client) => {
    const skills = toolData(await client.callTool("list_skills"));
    const id = skills.skills[0].id;
    const documentResponse = await client.callTool("get_doc", { id });
    const document = toolData(documentResponse);
    // The text block is a summary: the document itself is returned once,
    // inside structuredContent.content, never duplicated.
    const summary = documentResponse.result.content[0].text;
    assert.equal(summary.includes(document.content), false);
    assert.ok(summary.includes(id));
    assert.ok(summary.includes(`bytes: ${document.bytes}`));
    assert.ok(summary.includes("structuredContent.content"));
    assert.equal(document.snapshotId, box.snapshotId);
    assert.equal(document.id, id);
    assert.equal(document.documentId, id);
    assert.equal(document.chunkId, null);
    assert.equal(document.ordinal, null);
    assert.equal(document.kind, "skill");
    assert.equal(typeof document.licence, "string");
    assert.equal(document.citations.length, document.sourceIds.length);
    assert.match(document.contentSha256, /^[0-9a-f]{64}$/);
    assert.ok(document.content.length > 0);

    const chunk = toolData(await client.callTool("get_doc", { id: id + "#0" }));
    assert.equal(chunk.chunkId, id + "#0");
    assert.equal(chunk.ordinal, 0);
    assert.equal(chunk.content, document.content);
    assert.equal(chunk.contentSha256, document.contentSha256);

    // maxTokens is a whole-document budget: at the exact content token count it
    // succeeds, one token below it the document is refused (never truncated).
    const bigId = "skills/nuxt-routing/SKILL.md";
    const big = toolData(await client.callTool("get_doc", { id: bigId }));
    const contentTokens = tokenize(big.content, { mode: "index" }).length;
    assert.ok(contentTokens > 64);
    toolData(await client.callTool("get_doc", { id: bigId, maxTokens: contentTokens }));
    const tooLarge = toolError(
      await client.callTool("get_doc", { id: bigId, maxTokens: contentTokens - 1 }),
    );
    assert.equal(tooLarge.code, "DOCUMENT_TOO_LARGE");
    assert.equal(tooLarge.id, bigId);
    assert.equal(tooLarge.contentTokens, contentTokens);
  });
});

test("search_docs ranks the pinned snapshot and packs within budget", async (t) => {
  const box = sandbox(t);
  pin(box);
  await withServer(box, async (client) => {
    const plain = toolData(await client.callTool("search_docs", { query: "routing" }));
    assert.equal(plain.snapshotId, box.snapshotId);
    assert.equal(plain.query, "routing");
    assert.deepEqual(plain.filters, { skill: null, source: null });
    assert.equal(plain.rankingVersion, "bm25-v1");
    assert.equal(plain.limit, 10);
    assert.equal(plain.maxTokens, null);
    assert.equal(plain.pack, null);
    assert.ok(plain.totalHits > 0);
    for (const hit of plain.hits) {
      assert.match(hit.chunkId, /#0$/);
      assert.equal(typeof hit.score, "number");
      assert.equal(hit.ordinal, 0);
      assert.ok(Array.isArray(hit.sourceIds));
      assert.equal(typeof hit.licence, "string");
      assert.equal(hit.citations.length, hit.sourceIds.length);
    }

    const packed = toolData(
      await client.callTool("search_docs", { query: "routing", maxTokens: 200, limit: 3 }),
    );
    assert.equal(packed.limit, 3);
    assert.equal(packed.maxTokens, 200);
    assert.ok(packed.hits.length <= 3);
    assert.ok(packed.pack !== null);
    assert.equal(packed.pack.maxTokens, 200);
    assert.ok(packed.pack.usedTokens <= 200);
    assert.equal(packed.pack.remainingTokens, 200 - packed.pack.usedTokens);
    assert.equal(packed.pack.packedCount, packed.pack.packed.length);
    for (const chunk of packed.pack.packed) {
      assert.ok(chunk.text.length > 0);
      assert.equal(chunk.citations.length, chunk.sourceIds.length);
      assert.ok(chunk.totalTokens <= 200);
    }
  });
});

test("search_docs filters by source and skill and returns empty results without error", async (t) => {
  const box = sandbox(t);
  pin(box);
  await withServer(box, async (client) => {
    const bySource = toolData(
      await client.callTool("search_docs", { query: "routing", source: "nuxt-docs" }),
    );
    assert.ok(bySource.hits.length > 0);
    for (const hit of bySource.hits) assert.ok(hit.sourceIds.includes("nuxt-docs"));

    const byQueryFilter = toolData(
      await client.callTool("search_docs", { query: "source:nuxt-docs routing" }),
    );
    assert.ok(byQueryFilter.hits.length > 0);

    const bySkill = toolData(
      await client.callTool("search_docs", { query: "routing", skill: "nuxt-routing" }),
    );
    assert.ok(bySkill.hits.length > 0);

    const empty = toolData(await client.callTool("search_docs", { query: "zzzznotaterm" }));
    assert.equal(empty.totalHits, 0);
    assert.deepEqual(empty.hits, []);
    const emptyPacked = toolData(
      await client.callTool("search_docs", { query: "zzzznotaterm", maxTokens: 64 }),
    );
    assert.equal(emptyPacked.pack.reason, "NO_HITS");
    assert.equal(emptyPacked.pack.packedCount, 0);
  });
});

test("the search index is built once per pinned server and reused", async (t) => {
  const box = sandbox(t);
  pin(box);
  const runtime = createToolRuntime(
    openToolSession({ overrides: { home: box.home }, cwd: box.project }),
  );
  assert.equal(runtime.session.ok, true);
  const first = runtime.searchIndex();
  const second = runtime.searchIndex();
  assert.equal(second, first, "the same index object is reused, so it was built once");
  assert.equal(second.index, first.index);
  assert.ok(first.contentsByChunkId.size > 0);
  // The cache is per pinned session: another server runtime builds its own.
  const other = createToolRuntime(
    openToolSession({ overrides: { home: box.home }, cwd: box.project }),
  );
  assert.notEqual(other.searchIndex(), first);
});

test("get_doc refuses a 16 MiB unit whole with DOCUMENT_TOO_LARGE", async (t) => {
  const box = sandboxWithOversizedUnit(t, 16 * 1024 * 1024);
  pin(box);
  await withServer(box, async (client) => {
    const response = await client.callTool("get_doc", { id: box.oversizedId });
    const error = toolError(response);
    assert.equal(error.code, "DOCUMENT_TOO_LARGE");
    assert.equal(error.id, box.oversizedId);
    assert.equal(error.limit, 1_048_576);
    assert.ok(error.bytes > error.limit, "the reported size is the real oversized content");
    // The refusal is small: the document is never echoed back.
    assert.ok(response.result.content[0].text.length < 512);
    // A normal document still works in the same server.
    const normal = toolData(
      await client.callTool("get_doc", { id: "skills/nuxt-routing/SKILL.md" }),
    );
    assert.ok(normal.content.length > 0);
  });
});

/* ------------------------------------------------------------------ */
/* Invalid input                                                       */
/* ------------------------------------------------------------------ */

test("tools/call rejects an unknown tool and malformed params", async (t) => {
  const box = sandbox(t);
  pin(box);
  await withServer(box, async (client) => {
    let response = await client.callTool("no_such_tool");
    let data = paramsError(response, "TOOL_NOT_FOUND");
    assert.equal(data.tool, "no_such_tool");
    assert.equal(data.field, "name");

    response = await client.callTool("snapshot_info", { extra: 1 });
    data = paramsError(response, "TOOL_ARGUMENT_INVALID");
    assert.equal(data.tool, "snapshot_info");
    assert.equal(data.field, "extra");

    response = await client.request("tools/call", []);
    data = paramsError(response, "TOOL_ARGUMENT_INVALID");
    assert.equal(data.field, "params");

    response = await client.request("tools/call", { name: 42 });
    data = paramsError(response, "TOOL_ARGUMENT_INVALID");
    assert.equal(data.field, "name");

    response = await client.request("tools/call", { name: "snapshot_info", arguments: [] });
    data = paramsError(response, "TOOL_ARGUMENT_INVALID");
    assert.equal(data.field, "arguments");

    response = await client.request("tools/call", { name: "snapshot_info", bogus: true });
    data = paramsError(response, "TOOL_ARGUMENT_INVALID");
    assert.equal(data.field, "bogus");

    response = await client.request("tools/call", {
      name: "snapshot_info",
      _meta: { progressToken: "t" },
    });
    assert.equal(toolData(response).unitCount > 0, true);

    response = await client.request("tools/call", { name: "snapshot_info", _meta: "no" });
    data = paramsError(response, "TOOL_ARGUMENT_INVALID");
    assert.equal(data.field, "_meta");
  });
});

test("search_docs rejects every invalid type, field and boundary", async (t) => {
  const box = sandbox(t);
  pin(box);
  await withServer(box, async (client) => {
    const cases = [
      [{}, "query"],
      [{ query: 42 }, "query"],
      [{ query: "x".repeat(513) }, "query"],
      [{ query: "routing", limit: 0 }, "limit"],
      [{ query: "routing", limit: 51 }, "limit"],
      [{ query: "routing", limit: 1.5 }, "limit"],
      [{ query: "routing", limit: "5" }, "limit"],
      [{ query: "routing", maxTokens: 63 }, "maxTokens"],
      [{ query: "routing", maxTokens: 32001 }, "maxTokens"],
      [{ query: "routing", maxTokens: null }, "maxTokens"],
      [{ query: "routing", skill: "" }, "skill"],
      [{ query: "routing", skill: 7 }, "skill"],
      [{ query: "routing", source: " padded" }, "source"],
      [{ query: "routing", extra: true }, "extra"],
      [{ query: '"quoted' }, "query"],
      [{ query: "skill:a skill:b" }, "query"],
    ];
    for (const [args, field] of cases) {
      const data = paramsError(
        await client.callTool("search_docs", args),
        "TOOL_ARGUMENT_INVALID",
      );
      assert.equal(data.field, field, JSON.stringify(args));
      assert.equal(data.tool, "search_docs");
    }
    // Boundaries are inclusive.
    toolData(await client.callTool("search_docs", { query: "routing", limit: 1 }));
    toolData(await client.callTool("search_docs", { query: "routing", limit: 50 }));
    toolData(await client.callTool("search_docs", { query: "routing", maxTokens: 64 }));
    toolData(await client.callTool("search_docs", { query: "routing", maxTokens: 32000 }));
    // An empty query is valid and ranks nothing.
    const empty = toolData(await client.callTool("search_docs", { query: "" }));
    assert.equal(empty.totalHits, 0);
  });
});

test("get_doc rejects malformed IDs and reports unknown IDs as tool errors", async (t) => {
  const box = sandbox(t);
  pin(box);
  await withServer(box, async (client) => {
    for (const args of [{}, { id: 42 }, { id: "" }, { id: "x".repeat(530) }, { id: "unknown", maxTokens: 63 }]) {
      paramsError(await client.callTool("get_doc", args), "TOOL_ARGUMENT_INVALID");
    }
    for (const id of ["../escape.md", "a//b.md", "/absolute.md", "doc#01", "doc#-1", "doc#x", "#1", "doc#1#2"]) {
      const data = paramsError(await client.callTool("get_doc", { id }), "TOOL_ARGUMENT_INVALID");
      assert.equal(data.field, "id");
    }

    const unknown = toolError(await client.callTool("get_doc", { id: "skills/not-there/SKILL.md" }));
    assert.equal(unknown.code, "NOT_FOUND_DOCUMENT");
    assert.equal(unknown.id, "skills/not-there/SKILL.md");

    const skills = toolData(await client.callTool("list_skills"));
    const known = skills.skills[0].id;
    const unknownChunk = toolError(await client.callTool("get_doc", { id: known + "#5" }));
    assert.equal(unknownChunk.code, "NOT_FOUND_CHUNK");
    assert.equal(unknownChunk.id, known + "#5");
    const unknownDocChunk = toolError(await client.callTool("get_doc", { id: "skills/none/SKILL.md#0" }));
    assert.equal(unknownDocChunk.code, "NOT_FOUND_CHUNK");
  });
});

test("get_source rejects malformed IDs and reports unknown sources", async (t) => {
  const box = sandbox(t);
  pin(box);
  await withServer(box, async (client) => {
    for (const args of [{}, { sourceId: 42 }, { sourceId: "" }, { sourceId: "Upper" }, { sourceId: "a_b" }, { sourceId: "a".repeat(65) }]) {
      paramsError(await client.callTool("get_source", args), "TOOL_ARGUMENT_INVALID");
    }
    const unknown = toolError(await client.callTool("get_source", { sourceId: "not-a-source" }));
    assert.equal(unknown.code, "NOT_FOUND_SOURCE");
    assert.equal(unknown.id, "not-a-source");
  });
});

test("list_skills, list_sources and snapshot_info reject any argument", async (t) => {
  const box = sandbox(t);
  pin(box);
  await withServer(box, async (client) => {
    for (const name of ["list_skills", "list_sources", "snapshot_info"]) {
      const data = paramsError(await client.callTool(name, { any: 1 }), "TOOL_ARGUMENT_INVALID");
      assert.equal(data.tool, name);
      assert.equal(data.field, "any");
    }
  });
});

/* ------------------------------------------------------------------ */
/* Pinning, determinism and canaries                                   */
/* ------------------------------------------------------------------ */

test("the snapshot is pinned at startup and never switched per call", async (t) => {
  const box = sandbox(t);
  pin(box);
  const variantRoot = path.join(box.root, "variant-corpus");
  cpSync(CORPUS_ROOT, variantRoot, { recursive: true });
  const variantSkill = path.join(variantRoot, "skills", "nuxt-routing", "SKILL.md");
  writeFileSync(
    variantSkill,
    readFileSync(variantSkill, "utf8") + "\nA second snapshot line.\n",
  );
  const second = buildSnapshot({
    corpusRoot: variantRoot,
    storeDir: path.join(box.home, "snapshots"),
  }).id;
  assert.notEqual(second, box.snapshotId);
  await withServer(box, async (client) => {
    assert.equal(toolData(await client.callTool("snapshot_info")).snapshotId, box.snapshotId);
    pin(box, second);
    assert.equal(toolData(await client.callTool("snapshot_info")).snapshotId, box.snapshotId);
    assert.equal(toolData(await client.callTool("list_skills")).snapshotId, box.snapshotId);
  });
  // A new server reads the new pin.
  await withServer(box, async (client) => {
    assert.equal(toolData(await client.callTool("snapshot_info")).snapshotId, second);
  });
});

test("every tool response is byte-identical when the request is repeated", async (t) => {
  const box = sandbox(t);
  pin(box);
  await withServer(box, async (client) => {
    const calls = [
      ["snapshot_info", undefined],
      ["list_skills", undefined],
      ["list_sources", undefined],
      ["get_source", { sourceId: "nuxt-docs" }],
      ["get_doc", { id: "skills/nuxt-routing/SKILL.md" }],
      ["search_docs", { query: "routing", maxTokens: 256 }],
    ];
    for (const [name, args] of calls) {
      const first = await client.callTool(name, args, "repeat");
      const second = await client.callTool(name, args, "repeat");
      assert.equal(JSON.stringify(second), JSON.stringify(first), name);
    }
  });
});

test("a project without a pinned snapshot reports SNAPSHOT_UNAVAILABLE from every tool", async (t) => {
  const box = sandbox(t);
  // No activateSession: the project has no session.
  await withServer(box, async (client) => {
    for (const name of EXPECTED_TOOLS) {
      const args =
        name === "search_docs"
          ? { query: "x" }
          : name === "get_doc"
            ? { id: "skills/SKILL.md" }
            : name === "get_source"
              ? { sourceId: "nuxt-docs" }
              : undefined;
      const error = toolError(await client.callTool(name, args));
      assert.equal(error.code, "SNAPSHOT_UNAVAILABLE", name);
      assert.equal(error.cause, "SESSION_NOT_FOUND", name);
    }
  });
});

const CANARY_SOURCE = `/**
 * Runtime canary preloaded with --import before the MCP server.
 *
 * Any TCP connect, DNS lookup or fetch appends its kind to CANARY_MARKER. The
 * tools must never produce that file.
 */
import net from "node:net";
import dns from "node:dns";
import { appendFileSync } from "node:fs";

const marker = process.env.CANARY_MARKER;
const hit = (kind) => {
  if (marker) appendFileSync(marker, kind + "\\n");
};

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  hit("net.connect");
  return connect.apply(this, args);
};

for (const key of Object.keys(dns)) {
  if (typeof dns[key] !== "function") continue;
  const original = dns[key];
  dns[key] = function (...args) {
    hit("dns." + key);
    return original.apply(this, args);
  };
}

globalThis.fetch = function () {
  hit("fetch");
  throw new Error("network disabled by canary");
};
`;

test("no tool writes, executes or connects: filesystem, PATH and network canaries", async (t) => {
  const box = sandbox(t);
  pin(box);
  const marker = path.join(box.root, "canary-marker");
  const canaryPath = path.join(box.root, "canary.mjs");
  writeFileSync(canaryPath, CANARY_SOURCE);
  const execDirectory = path.join(box.root, "path-canary");
  mkdirSync(execDirectory);
  for (const name of ["sh", "bash", "node", "git", "curl", "wget", "rm", "touch", "mkdir", "cat"]) {
    const file = path.join(execDirectory, name);
    writeFileSync(file, "#!/bin/sh\necho \"" + name + "\" >> \"$CANARY_MARKER\"\nexit 127\n", { mode: 0o755 });
  }
  const before = treeFingerprint(box.root);
  await withServer(
    box,
    async (client) => {
      const skills = toolData(await client.callTool("list_skills"));
      const sources = toolData(await client.callTool("list_sources"));
      toolData(await client.callTool("snapshot_info"));
      toolData(await client.callTool("get_source", { sourceId: sources.sources[0].id }));
      toolData(await client.callTool("get_doc", { id: skills.skills[0].id }));
      toolData(await client.callTool("search_docs", { query: "routing", maxTokens: 256 }));
    },
    {
      nodeArgs: ["--import", canaryPath],
      env: { CANARY_MARKER: marker, PATH: execDirectory },
    },
  );
  const after = treeFingerprint(box.root);
  // The canary files themselves are the only difference: the preloaded
  // canary module and the PATH wrappers existed before the run and are not
  // modified by reading them.
  assert.deepEqual(after, before, "the tool session changed the sandbox tree");
  assert.equal(existsSync(marker), false, "a canary fired: " + (existsSync(marker) ? readFileSync(marker, "utf8") : ""));
});

test("the built tool modules import no write, exec or network capability", () => {
  const toolsDirectory = path.join(mcpRoot, "dist", "tools");
  const forbidden = [
    "node:child_process",
    "node:net",
    "node:http",
    "node:https",
    "node:dgram",
    "node:dns",
    "node:tls",
    "node:worker_threads",
  ];
  const forbiddenFs = [
    "writeFile",
    "appendFile",
    "mkdir",
    "rm",
    "rename",
    "unlink",
    "copyFile",
    "open",
    "createWriteStream",
    "chmod",
    "chown",
    "truncate",
  ];
  for (const file of readdirSync(toolsDirectory).filter((name) => name.endsWith(".js"))) {
    const text = readFileSync(path.join(toolsDirectory, file), "utf8");
    for (const specifier of forbidden) {
      assert.ok(!text.includes(specifier), file + " imports " + specifier);
    }
    const fsImports = [...text.matchAll(/import\s+(?:\{([^}]*)\}|[^;]*)\s+from\s+"node:fs[^"]*"/g)];
    for (const match of fsImports) {
      const names = (match[1] ?? "").split(",").map((name) => name.trim()).filter(Boolean);
      for (const name of names) {
        for (const prefix of forbiddenFs) {
          assert.ok(!name.startsWith(prefix), file + " imports fs." + name);
        }
      }
    }
    assert.ok(!/process\.(?:exit|kill|chdir)/.test(text), file + " manipulates the process");
  }
});
