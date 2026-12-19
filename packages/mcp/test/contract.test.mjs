/**
 * Frozen wire contract of the MCP server (ISS-M3-006).
 *
 * Every case is a real stdio contract test: the built server is spawned with a
 * sandbox HOME and a project whose session pins a snapshot built from the core
 * fixture corpus, then driven by `test-support/contract-client.mjs` over
 * newline-delimited JSON-RPC. Nothing is a protocol mock.
 *
 * Coverage: `initialize` for both supported revisions (negotiated version,
 * server name/version, exact capability surface); `tools/list` against the
 * frozen inventory with every tool input schema; every tool call with valid
 * arguments validated against its advertised input schema and its
 * structuredContent against the frozen output schema; `resources/list` and
 * `resources/read` for every URI form with MIME type, byte size, hash and
 * provenance; the executed error table (JSON-RPC and tool-level codes); the
 * reviewed inventory hash with its UPDATE/ACCEPT protocol; in-suite drift
 * mutations (removed tool, removed/renamed/undocumented field, changed error
 * code); and byte-identical repeats.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  activateSession,
  buildSnapshot,
  readSnapshotManifest,
  resolveConfig,
  resolveSnapshotDirectory,
} from "@nuxt-skills/core";
import { McpContractClient } from "../test-support/contract-client.mjs";
import { contractHash, unknownKeywords, validateSchema } from "../test-support/contract-schema.mjs";

const mcpRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(mcpRoot, "..", "..");
const serverPath = path.join(mcpRoot, "dist", "index.js");
const CORPUS_ROOT = path.join(mcpRoot, "..", "core", "test", "fixtures", "corpus");
const CONTRACTS_ROOT = path.join(mcpRoot, "contracts", "v1");
const CONTRACT_SCHEMA = JSON.parse(readFileSync(path.join(CONTRACTS_ROOT, "protocol.schema.json"), "utf8"));
const CONTRACT_ERRORS = JSON.parse(readFileSync(path.join(CONTRACTS_ROOT, "errors.json"), "utf8"));
const CONTRACT_INVENTORY = JSON.parse(readFileSync(path.join(CONTRACTS_ROOT, "inventory.json"), "utf8"));
const packageJson = JSON.parse(readFileSync(path.join(mcpRoot, "package.json"), "utf8"));

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-11-25"];

/**
 * Operations actually executed per protocol revision. The claim itself lives
 * in the contract schema (`x-revision-coverage`), so the prose, the schema and
 * the executed suite cannot drift apart: the last test asserts equality.
 */
const revisionCoverage = new Set();

function cover(protocolVersion, operation) {
  assert.ok(PROTOCOL_VERSIONS.includes(protocolVersion), protocolVersion);
  revisionCoverage.add(`${protocolVersion} ${operation}`);
}
const TOOL_NAMES = [
  "search_docs",
  "get_doc",
  "list_skills",
  "list_sources",
  "get_source",
  "snapshot_info",
];
const TOOL_OUTPUT_DEFS = {
  search_docs: "searchDocsOutput",
  get_doc: "getDocOutput",
  list_skills: "listSkillsOutput",
  list_sources: "listSourcesOutput",
  get_source: "getSourceOutput",
  snapshot_info: "snapshotInfoOutput",
};
const TOOL_CALLS = [
  { tool: "search_docs", args: { query: "route", limit: 5, maxTokens: 32000 } },
  { tool: "search_docs", args: { query: "route", limit: 5, skill: "nuxt-routing", source: "nuxt-docs" } },
  { tool: "get_doc", args: { id: "skills/nuxt-routing/SKILL.md" } },
  { tool: "get_doc", args: { id: "skills/nuxt-routing/SKILL.md#0" } },
  { tool: "list_skills", args: {} },
  { tool: "list_sources", args: {} },
  { tool: "get_source", args: { sourceId: "nuxt-docs" } },
  { tool: "snapshot_info", args: {} },
];

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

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

function sandbox(t, options = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "nuxt-skills-mcp-contract-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  mkdirSync(home);
  mkdirSync(project);
  const store = path.join(home, "snapshots");
  let corpusRoot = CORPUS_ROOT;
  let oversizedId = null;
  if (options.oversizedSourceBytes !== undefined) {
    // One locked source unit is padded past the response bound and the
    // fixture lockfile is recomposed, so the snapshot is really verified.
    corpusRoot = path.join(root, "corpus");
    cpSync(CORPUS_ROOT, corpusRoot, { recursive: true });
    oversizedId = padCorpusUnit(corpusRoot, options.oversizedSourceBytes);
  }
  const snapshotId = buildSnapshot({ corpusRoot, storeDir: store }).id;
  const config = resolveConfig({ overrides: { home }, cwd: project });
  activateSession({ config, snapshotId });
  return {
    root,
    home,
    project,
    store,
    snapshotId,
    oversizedId,
    manifest: readSnapshotManifest(resolveSnapshotDirectory(store, snapshotId)),
  };
}

function envFor(box) {
  return {
    ...process.env,
    HOME: box.home,
    NUXT_SKILLS_HOME: box.home,
    NUXT_SKILLS_SNAPSHOT: "",
    NUXT_SKILLS_DEBUG: "",
  };
}

/** Spawn one server for `run`, always reaping it and asserting a silent stderr. */
async function withServer(t, run, options = {}) {
  const box = sandbox(t, options);
  const client = new McpContractClient({
    serverPath,
    cwd: box.project,
    env: envFor(box),
    timeoutMs: options.timeoutMs ?? 10_000,
  });
  t.after(async () => {
    await client.close();
  });
  const init = await client.initialize(options.protocolVersion ?? "2025-11-25");
  await run(client, box, init);
  assert.equal(client.stderrText, "", "the server writes no diagnostic for contract traffic");
  assert.equal(client.pendingMessageCount, 0, "stdout carries only the expected protocol responses");
  const exit = await client.close();
  assert.equal(exit.code, 0, "EOF shuts the server down cleanly");
}

function assertSchema(value, definition, label = "value") {
  assert.deepEqual(validateSchema(value, definition, CONTRACT_SCHEMA), [], label);
}

function assertRpcError(response, entry) {
  assert.equal(response.jsonrpc, "2.0", entry.id);
  assert.ok(Object.hasOwn(response, "error"), `${entry.id}: ${JSON.stringify(response)}`);
  assert.equal(response.error.code, entry.code, entry.id);
  assert.equal(response.error.message, entry.message, entry.id);
  if (entry.dataCode === null) {
    assert.equal("data" in response.error, false, entry.id);
    assert.deepEqual(entry.dataKeys, [], entry.id);
  } else {
    assert.equal(response.error.data.code, entry.dataCode, entry.id);
    assert.deepEqual(Object.keys(response.error.data).sort(), entry.dataKeys, entry.id);
  }
}

function assertToolError(response, entry) {
  assert.equal(response.jsonrpc, "2.0", entry.id);
  assert.ok(Object.hasOwn(response, "result"), `${entry.id}: ${JSON.stringify(response)}`);
  assert.equal(response.result.isError, true, entry.id);
  const error = response.result.structuredContent.error;
  assert.equal(error.code, entry.dataCode, entry.id);
  assert.deepEqual(Object.keys(error).sort(), entry.dataKeys, entry.id);
}

/* ------------------------------------------------------------------ */
/* initialize                                                          */
/* ------------------------------------------------------------------ */

test("contract: initialize negotiates both revisions with the exact capability surface", { timeout: 60_000 }, async (t) => {
  for (const protocolVersion of PROTOCOL_VERSIONS) {
    await withServer(
      t,
      async (client, box, init) => {
        const response = init;
        assert.equal(response.jsonrpc, "2.0");
        assert.equal(Object.hasOwn(response, "result"), true, JSON.stringify(response));
        const result = response.result;
        assertSchema(result, CONTRACT_SCHEMA.$defs.initializeResult, protocolVersion);
        assert.equal(result.protocolVersion, protocolVersion, "the server echoes the requested revision");
        assert.deepEqual(result.capabilities, {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
        });
        assert.deepEqual(Object.keys(result.capabilities).sort(), ["resources", "tools"]);
        assert.equal(result.serverInfo.name, "nuxt-skills");
        assert.equal(result.serverInfo.version, packageJson.version);

        // An unknown revision is a normal result carrying the latest supported
        // version (the MCP lifecycle MUST), never an error.
        const negotiated = await client.request("initialize", {
          protocolVersion: "2099-01-01",
          capabilities: {},
          clientInfo: { name: "mcp-contract-client", version: "0.0.0" },
        });
        assertSchema(negotiated, CONTRACT_SCHEMA.$defs.successResponse, "initialize counter-offer");
        assertSchema(
          negotiated.result,
          CONTRACT_SCHEMA.$defs.initializeResult,
          "initialize counter-offer",
        );
        assert.equal(negotiated.result.protocolVersion, "2025-11-25");
        cover(protocolVersion, "initialize");
      },
      { protocolVersion },
    );
  }
});

/* ------------------------------------------------------------------ */
/* tools                                                               */
/* ------------------------------------------------------------------ */

test("contract: tools/list matches the frozen inventory and input schemas", { timeout: 60_000 }, async (t) => {
  for (const protocolVersion of PROTOCOL_VERSIONS) {
    await withServer(
      t,
      async (client) => {
        const response = await client.request("tools/list", {});
        assertSchema(response, CONTRACT_SCHEMA.$defs.successResponse, "tools/list");
        assertSchema(response.result, CONTRACT_SCHEMA.$defs.toolsListResult, "tools/list result");
        assert.deepEqual(response.result.tools.map((tool) => tool.name), TOOL_NAMES);
        assert.equal(new Set(response.result.tools.map((tool) => tool.name)).size, TOOL_NAMES.length);
        for (const tool of response.result.tools) {
          assert.ok(tool.description.length > 0, tool.name);
          assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
          assert.equal(tool.annotations.readOnlyHint, true, tool.name);
          assert.equal(tool.annotations.openWorldHint, false, tool.name);
        }
        cover(protocolVersion, "tools/list");
      },
      { protocolVersion },
    );
  }
});

test("contract: every tool call validates its input and frozen structured content", { timeout: 60_000 }, async (t) => {
  for (const protocolVersion of PROTOCOL_VERSIONS) {
    await withServer(t, async (client, box) => {
      const listing = (await client.request("tools/list", {})).result;
      const byName = Object.fromEntries(listing.tools.map((tool) => [tool.name, tool]));
      const results = new Map();
      for (const { tool, args } of TOOL_CALLS) {
        assert.deepEqual(validateSchema(args, byName[tool].inputSchema), [], `${tool} arguments`);
        const response = await client.callTool(tool, args);
        assertSchema(response, CONTRACT_SCHEMA.$defs.successResponse, tool);
        assertSchema(response.result, CONTRACT_SCHEMA.$defs.toolCallSuccess, tool);
        assert.equal(response.result.isError, undefined, tool);
        const data = response.result.structuredContent;
        assertSchema(data, CONTRACT_SCHEMA.$defs[TOOL_OUTPUT_DEFS[tool]], tool);
        assert.equal(data.snapshotId, box.snapshotId, tool);
        results.set(tool, [...(results.get(tool) ?? []), data]);
      }

      const [packedSearch, filteredSearch] = results.get("search_docs");
      assert.equal(packedSearch.query, "route");
      assert.equal(packedSearch.limit, 5);
      assert.ok(packedSearch.hits.length > 0);
      assert.ok(packedSearch.hits.length <= packedSearch.limit);
      assert.notEqual(packedSearch.pack, null);
      assert.equal(packedSearch.pack.reason, "PACKED");
      assert.equal(packedSearch.pack.usedTokens + packedSearch.pack.remainingTokens, packedSearch.pack.maxTokens);
      assert.equal(filteredSearch.pack, null);
      assert.deepEqual(filteredSearch.filters, { skill: "nuxt-routing", source: "nuxt-docs" });
      for (const document of filteredSearch.hits) {
        assert.ok(document.sourceIds.includes("nuxt-docs"));
      }

      const [document, chunk] = results.get("get_doc");
      assert.equal(document.chunkId, null);
      assert.equal(document.ordinal, null);
      assert.equal(chunk.chunkId, "skills/nuxt-routing/SKILL.md#0");
      assert.equal(chunk.ordinal, 0);
      assert.equal(chunk.content, document.content);
      assert.equal(chunk.contentSha256, document.contentSha256);

      const skills = results.get("list_skills")[0];
      assert.equal(skills.total, skills.skills.length);
      assert.ok(skills.total > 0);
      const sources = results.get("list_sources")[0];
      assert.equal(sources.total, sources.sources.length);
      assert.ok(sources.total > 0);
      const source = results.get("get_source")[0];
      assert.equal(source.provenance.id, "nuxt-docs");
      assert.ok(source.units.length > 0);
      const info = results.get("snapshot_info")[0];
      assert.equal(info.schema.name, "nuxt-skills-snapshot");
      assert.equal(info.sourceCount, sources.total);
      cover(protocolVersion, "tools/call");
    }, { protocolVersion });
  }
});

/* ------------------------------------------------------------------ */
/* resources                                                           */
/* ------------------------------------------------------------------ */

test("contract: resources/list and resources/read cover every URI form", { timeout: 60_000 }, async (t) => {
  for (const protocolVersion of PROTOCOL_VERSIONS) {
    await withServer(t, async (client, box) => {
      const first = await client.request("resources/list", {});
      const second = await client.request("resources/list", {});
      assert.deepEqual(second.result, first.result, "the listing is deterministic");
      cover(protocolVersion, "resources/list");
      assertSchema(first, CONTRACT_SCHEMA.$defs.successResponse, "resources/list");
      assertSchema(first.result, CONTRACT_SCHEMA.$defs.resourcesListResult, "resources/list result");
      const descriptors = first.result.resources;
      const uris = descriptors.map((entry) => entry.uri);
      assert.deepEqual(uris, [...uris].sort(), "sorted by URI");
      assert.equal(new Set(uris).size, uris.length, "deduplicated");
      for (const authority of ["skills", "references", "sources", "snapshots"]) {
        assert.ok(
          uris.some((uri) => uri.startsWith(`nuxt-skills://${authority}/`)),
          `the listing covers the ${authority} authority`,
        );
      }
      const fixed = [
        "nuxt-skills://skills/SKILL.md",
        "nuxt-skills://skills/nuxt-routing/SKILL.md",
        "nuxt-skills://references/nuxt-routing/pages.md",
        "nuxt-skills://sources/nuxt-docs",
        `nuxt-skills://snapshots/${box.snapshotId}`,
      ];
      for (const uri of fixed) assert.ok(uris.includes(uri), `the listing contains ${uri}`);

      const kinds = new Set();
      for (const uri of new Set([...fixed, ...uris])) {
        const response = await client.readResource(uri);
        assertSchema(response, CONTRACT_SCHEMA.$defs.successResponse, uri);
        assertSchema(response.result, CONTRACT_SCHEMA.$defs.resourceReadResult, uri);
        const content = response.result.contents[0];
        const meta = content._meta;
        const provenance = meta["nuxt-skills/provenance"];
        assert.equal(content.uri, uri);
        assert.equal(meta["nuxt-skills/snapshotId"], box.snapshotId, uri);
        assert.equal(Buffer.byteLength(content.text, "utf8"), meta["nuxt-skills/size"], uri);
        // The snapshot manifest attributes every source but has no citation of its own.
        if (provenance.kind !== "snapshot") {
          assert.equal(provenance.sourceIds.length, provenance.citations.length, uri);
        }
        assert.deepEqual(provenance.sourceIds, [...new Set(provenance.sourceIds)].sort(), uri);
        const rest = uri.slice("nuxt-skills://".length);
        const expectedId =
          provenance.kind === "source"
            ? rest.replace(/^sources\//, "")
            : provenance.kind === "snapshot"
              ? rest.replace(/^snapshots\//, "")
              : rest;
        assert.equal(provenance.id, expectedId, uri);
        const descriptor = descriptors.find((entry) => entry.uri === uri);
        assert.ok(descriptor, `${uri} is listed`);
        assert.equal(descriptor.mimeType, content.mimeType, uri);

        if (content.mimeType === "application/json") {
          const parsed = JSON.parse(content.text);
          if (provenance.kind === "source") {
            assertSchema(parsed, CONTRACT_SCHEMA.$defs.sourceDocument, uri);
            assert.equal(parsed.provenance.id, provenance.id, uri);
            assert.equal(
              meta["nuxt-skills/sha256"],
              createHash("sha256").update(content.text, "utf8").digest("hex"),
              uri,
            );
          } else {
            assertSchema(parsed, CONTRACT_SCHEMA.$defs.snapshotManifest, uri);
            const expected = box.snapshotId.slice("sha256:".length);
            assert.equal(meta["nuxt-skills/sha256"], expected, uri);
            assert.equal(createHash("sha256").update(content.text, "utf8").digest("hex"), expected, uri);
          }
        } else {
          assert.ok(["skill", "reference"].includes(provenance.kind), uri);
          const document = (await client.callTool("get_doc", { id: provenance.id })).result
            .structuredContent;
          assert.equal(meta["nuxt-skills/sha256"], document.contentSha256, uri);
          assert.equal(meta["nuxt-skills/size"], document.bytes, uri);
        }
        kinds.add(provenance.kind);
      }
      assert.deepEqual([...kinds].sort(), ["reference", "skill", "snapshot", "source"]);
      cover(protocolVersion, "resources/read");
    }, { protocolVersion });
  }
});

/* ------------------------------------------------------------------ */
/* error table                                                         */
/* ------------------------------------------------------------------ */

const ERROR_CASES = {
  "parse-error": (client) => {
    client.sendRaw("this is not json");
    return client.nextMessage();
  },
  "invalid-request": (client) => {
    client.sendRaw(JSON.stringify({ jsonrpc: "2.0" }));
    return client.nextMessage();
  },
  "batch-not-supported": (client) => {
    client.sendRaw("[]");
    return client.nextMessage();
  },
  "invalid-id": (client) => {
    client.sendRaw(JSON.stringify({ jsonrpc: "2.0", id: null, method: "ping" }));
    return client.nextMessage();
  },
  "malformed-protocol-version": (client) =>
    client.request("initialize", { protocolVersion: 42 }),
  "initialize-invalid-params": (client) =>
    client.request("initialize", { protocolVersion: "2025-11-25", capabilities: "no" }),
  "method-not-found": (client) => client.request("no/such-method", {}),
  "tool-not-found": (client) => client.callTool("no_such_tool", {}),
  "tool-argument-invalid": (client) => client.callTool("get_doc", { id: 5 }),
  "tool-params-unknown-member": (client) =>
    client.request("tools/call", { name: "get_doc", bogus: true }),
  "resource-uri-invalid": (client) => client.readResource("nuxt-skills://skills/../x"),
  "resource-read-missing-uri": (client) => client.request("resources/read", {}),
  "resource-not-found": (client) => client.readResource("nuxt-skills://skills/nope/NOPE.md"),
  "get-doc-not-found": (client) => client.callTool("get_doc", { id: "skills/nope/SKILL.md" }),
  "get-source-not-found": (client) => client.callTool("get_source", { sourceId: "unknown-source" }),
  "get-doc-too-large-budget": (client) =>
    client.callTool("get_doc", { id: "skills/nuxt-routing/SKILL.md", maxTokens: 64 }),
  // The next two run on a sandbox with one 1.2 MiB source unit (see below).
  "get-doc-too-large-bytes": (client, box) => client.callTool("get_doc", { id: box.oversizedId }),
  "get-doc-too-large-tokenizer": (client, box) =>
    client.callTool("get_doc", { id: box.oversizedId, maxTokens: 64 }),
};

/** Cases that need the oversized sandbox; every other case runs normally. */
const OVERSIZED_CASES = new Set(["get-doc-too-large-bytes", "get-doc-too-large-tokenizer"]);

test("contract: the executed error table matches every frozen code and data key", { timeout: 60_000 }, async (t) => {
  assert.deepEqual(
    Object.keys(ERROR_CASES).sort(),
    CONTRACT_ERRORS.cases.map((entry) => entry.id).sort(),
    "every frozen case is executed and nothing undeclared runs",
  );
  const runCases = async (client, box, cases) => {
    for (const entry of cases) {
      const response = await ERROR_CASES[entry.id](client, box);
      if (entry.kind === "rpc-error") {
        assertSchema(response, CONTRACT_SCHEMA.$defs.errorResponse, entry.id);
        assertRpcError(response, entry);
      } else {
        assertSchema(response, CONTRACT_SCHEMA.$defs.successResponse, entry.id);
        assertSchema(response.result, CONTRACT_SCHEMA.$defs.toolCallError, entry.id);
        assertToolError(response, entry);
      }
    }
    const ping = await client.request("ping", {});
    assert.deepEqual(ping.result, {}, "the server stays healthy after every error");
  };
  await withServer(t, (client, box) =>
    runCases(
      client,
      box,
      CONTRACT_ERRORS.cases.filter((entry) => !OVERSIZED_CASES.has(entry.id)),
    ),
  );
  await withServer(
    t,
    (client, box) =>
      runCases(
        client,
        box,
        CONTRACT_ERRORS.cases.filter((entry) => OVERSIZED_CASES.has(entry.id)),
      ),
    { oversizedSourceBytes: 1_200_000, timeoutMs: 30_000 },
  );
});

/* ------------------------------------------------------------------ */
/* drift mutations                                                     */
/* ------------------------------------------------------------------ */

test("contract: removing or changing a tool, field or error code is rejected", { timeout: 60_000 }, async (t) => {
  await withServer(t, async (client) => {
    const init = (await client.request("initialize", { protocolVersion: "2025-11-25" })).result;
    assertSchema(init, CONTRACT_SCHEMA.$defs.initializeResult, "initialize");
    const initializeMutations = [
      ["added capability", (value) => { value.capabilities.prompts = {}; }],
      ["removed capability", (value) => { delete value.capabilities.resources; }],
      ["changed capability flag", (value) => { value.capabilities.tools.listChanged = true; }],
      ["changed server name", (value) => { value.serverInfo.name = "other"; }],
      ["unsupported revision", (value) => { value.protocolVersion = "2099-01-01"; }],
      ["removed server version", (value) => { delete value.serverInfo.version; }],
    ];
    for (const [label, mutate] of initializeMutations) {
      const copy = structuredClone(init);
      mutate(copy);
      assert.notDeepEqual(
        validateSchema(copy, CONTRACT_SCHEMA.$defs.initializeResult, CONTRACT_SCHEMA),
        [],
        label,
      );
    }

    const listing = (await client.request("tools/list", {})).result;
    assert.deepEqual(validateSchema(listing, CONTRACT_SCHEMA.$defs.toolsListResult, CONTRACT_SCHEMA), []);
    const listingMutations = [
      ["removed tool", (value) => { value.tools.pop(); }],
      ["renamed tool", (value) => { value.tools[0].name = "search"; }],
      ["removed tool field", (value) => { delete value.tools[0].inputSchema.properties.limit; }],
      ["renamed tool field", (value) => {
        const properties = value.tools[1].inputSchema.properties;
        properties.identifier = properties.id;
        delete properties.id;
      }],
      ["undocumented tool field", (value) => {
        value.tools[2].inputSchema.properties.extra = { type: "string" };
      }],
      ["removed annotation", (value) => { delete value.tools[3].annotations.readOnlyHint; }],
      ["changed annotation", (value) => { value.tools[4].annotations.destructiveHint = true; }],
    ];
    for (const [label, mutate] of listingMutations) {
      const copy = structuredClone(listing);
      mutate(copy);
      assert.notDeepEqual(
        validateSchema(copy, CONTRACT_SCHEMA.$defs.toolsListResult, CONTRACT_SCHEMA),
        [],
        label,
      );
    }

    const info = (await client.callTool("snapshot_info", {})).result.structuredContent;
    assertSchema(info, CONTRACT_SCHEMA.$defs.snapshotInfoOutput, "snapshot_info");
    const outputMutations = [
      ["removed field", (value) => { delete value.unitCount; }],
      ["renamed field", (value) => { value.unitTotal = value.unitCount; delete value.unitCount; }],
      ["undocumented field", (value) => { value.extra = true; }],
      ["wrong type", (value) => { value.byteCount = "many"; }],
    ];
    for (const [label, mutate] of outputMutations) {
      const copy = structuredClone(info);
      mutate(copy);
      assert.notDeepEqual(
        validateSchema(copy, CONTRACT_SCHEMA.$defs.snapshotInfoOutput, CONTRACT_SCHEMA),
        [],
        label,
      );
    }

    const errorResponse = await client.readResource("nuxt-skills://skills/nope/NOPE.md");
    const entry = CONTRACT_ERRORS.cases.find((candidate) => candidate.id === "resource-not-found");
    assertRpcError(errorResponse, entry);
    for (const [label, mutate] of [
      ["changed RPC code", (value) => { value.error.code = -32603; }],
      ["changed data code", (value) => { value.error.data.code = "RESOURCE_READ_FAILED"; }],
      ["added data field", (value) => { value.error.data.extra = true; }],
      ["removed data field", (value) => { delete value.error.data.uri; }],
    ]) {
      const copy = structuredClone(errorResponse);
      mutate(copy);
      assert.throws(() => assertRpcError(copy, entry), undefined, label);
    }
  });
});

/* ------------------------------------------------------------------ */
/* determinism                                                         */
/* ------------------------------------------------------------------ */

test("contract: repeated requests are byte-identical", { timeout: 60_000 }, async (t) => {
  await withServer(t, async (client) => {
    const invocations = [
      () => client.request("tools/list", {}),
      () => client.request("resources/list", {}),
      () => client.callTool("list_skills", {}),
      () => client.callTool("search_docs", { query: "route", limit: 5 }),
      () => client.readResource("nuxt-skills://skills/SKILL.md"),
      () => client.readResource("nuxt-skills://sources/nuxt-docs"),
    ];
    for (const invoke of invocations) {
      const first = await invoke();
      const second = await invoke();
      // The id is the request's own and must differ; the payload is the contract.
      assert.notEqual(second.id, first.id);
      assert.equal(JSON.stringify(second.result ?? second.error), JSON.stringify(first.result ?? first.error));
    }
  });
});

/* ------------------------------------------------------------------ */
/* frozen documents                                                    */
/* ------------------------------------------------------------------ */

test("contract: every schema keyword is supported by the contract validator", () => {
  assert.deepEqual(unknownKeywords(CONTRACT_SCHEMA), []);
});

test("contract: the frozen inventory hash matches the schema and error table", () => {
  const changelog = readFileSync(path.join(mcpRoot, "CONTRACT-CHANGELOG.md"), "utf8");
  const versions = [...changelog.matchAll(/^### (\d+\.\d+\.\d+)/gm)].map((match) => match[1]);
  assert.ok(
    versions.includes(CONTRACT_INVENTORY.apiVersion),
    `CONTRACT-CHANGELOG.md has a section for ${CONTRACT_INVENTORY.apiVersion}`,
  );
  assert.equal(CONTRACT_INVENTORY.schema, "protocol.schema.json");
  assert.equal(CONTRACT_INVENTORY.errors, "errors.json");

  const update = process.env.UPDATE_MCP_CONTRACT === "1";
  const accept = process.env.ACCEPT_MCP_CONTRACT === "1";
  assert.ok(!(accept && !update), "ACCEPT_MCP_CONTRACT=1 requires UPDATE_MCP_CONTRACT=1");

  const hash = contractHash({
    apiVersion: CONTRACT_INVENTORY.apiVersion,
    schema: CONTRACT_SCHEMA,
    errors: CONTRACT_ERRORS,
  });
  if (update && hash !== CONTRACT_INVENTORY.sha256) {
    const proposed = { ...CONTRACT_INVENTORY, sha256: hash };
    const reviewDirectory = path.join(repoRoot, "reports", "contract-review");
    mkdirSync(reviewDirectory, { recursive: true });
    const before = JSON.stringify(CONTRACT_INVENTORY, null, 2).split("\n");
    const after = JSON.stringify(proposed, null, 2).split("\n");
    const diff = ["--- contracts/v1/inventory.json (frozen)", "+++ contracts/v1/inventory.json (proposed)"];
    for (let index = 0; index < Math.max(before.length, after.length); index += 1) {
      if (before[index] === after[index]) {
        diff.push(`  ${before[index] ?? ""}`);
      } else {
        if (before[index] !== undefined) diff.push(`- ${before[index]}`);
        if (after[index] !== undefined) diff.push(`+ ${after[index]}`);
      }
    }
    writeFileSync(path.join(reviewDirectory, "mcp-contract-v1.diff"), `${diff.join("\n")}\n`);
    writeFileSync(
      path.join(reviewDirectory, "mcp-contract-v1.proposed.json"),
      `${JSON.stringify(proposed, null, 2)}\n`,
    );
    if (!accept) {
      assert.fail(
        "contract changed: review reports/contract-review/mcp-contract-v1.diff, then rerun with UPDATE_MCP_CONTRACT=1 ACCEPT_MCP_CONTRACT=1",
      );
    }
    writeFileSync(
      path.join(CONTRACTS_ROOT, "inventory.json"),
      `${JSON.stringify(proposed, null, 2)}\n`,
    );
    CONTRACT_INVENTORY.sha256 = hash;
  }
  assert.equal(CONTRACT_INVENTORY.sha256, hash, "inventory hash");
});
/* ------------------------------------------------------------------ */
/* revision coverage                                                   */
/* ------------------------------------------------------------------ */

test("contract: every documented revision-coverage claim is executed", () => {
  const documented = CONTRACT_SCHEMA["x-revision-coverage"];
  assert.deepEqual(Object.keys(documented).sort(), [...PROTOCOL_VERSIONS].sort());
  const expected = Object.entries(documented)
    .flatMap(([revision, operations]) =>
      operations.map((operation) => `${revision} ${operation}`),
    )
    .sort();
  assert.deepEqual([...revisionCoverage].sort(), expected);
});
