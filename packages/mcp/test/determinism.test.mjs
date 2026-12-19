/**
 * Determinism and concurrency tests of the MCP server (M3-004, issue #29).
 *
 * Every protocol case is real: the built stdio server is spawned and spoken
 * to over stdin/stdout, or the documented programmatic API
 * (\`createMcpServer\`) is driven directly. Nothing mocks JSON-RPC.
 *
 * Isolation model (honest): one MCP server instance pins exactly one
 * snapshot when it is created. There is no per-connection, per-client or
 * per-JSON-RPC-session snapshot, so two clients interleaving requests on one
 * server share that pin; isolation between different snapshots exists between
 * server instances (two \`createMcpServer\` objects in one process) and server
 * processes. The tests below prove both, with distinct markers in each
 * snapshot.
 *
 * Determinism methodology: the same request bytes are sent twice in one
 * process and once in each of two fresh processes (the second under a
 * different TZ/LANG/LC_ALL) and the raw response lines must be byte-identical
 * for every tool, resource and error form. Concurrency is checked both
 * programmatically (four in flight, completion in a different order than
 * arrival) and over stdio (pipelined requests), always correlating by JSON-RPC
 * id and comparing each response with its isolated sequential baseline.
 *
 * Known limitations of the design, documented rather than hidden: one
 * snapshot per server (restart to switch), the stdio runner dispatches one
 * frame at a time (so four-in-flight concurrency is a programmatic-API
 * property; stdio responses arrive in request order), and the search index is
 * built once per server over the immutable pinned snapshot and shared
 * read-only by its requests (no request can change what another observes).
 *
 * The two fixture snapshots are built once per file: they are immutable and
 * every test only reads them. Node runs each test file in its own process, so
 * nothing is shared across files.
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  activateSession,
  buildSnapshot,
  resolveConfig,
} from "@nuxt-skills/core";
import {
  GET_DOC_FIELDS,
  GET_SOURCE_FIELDS,
  JSON_RPC_ERROR_CODES,
  LIMITS,
  MCP_CAPABILITIES,
  MCP_TOOL_NAMES,
  MCP_TOOLS,
  PROTOCOL_ERROR_DATA,
  READ_ONLY_ANNOTATIONS,
  RESOURCE_AUTHORITIES,
  RESOURCE_ERROR_CODES,
  RESOURCE_MIME_TYPES,
  SEARCH_DOCS_FIELDS,
  SERVER_ERROR_RANGE,
  SUPPORTED_PROTOCOL_VERSIONS,
  TOOL_ERROR_CODES,
  TOOL_LIMITS,
  TOOL_PARAMS_ERROR_CODES,
  createMcpServer,
} from "@nuxt-skills/mcp";

const mcpRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverPath = path.join(mcpRoot, "dist", "index.js");
const CORPUS_ROOT = path.join(mcpRoot, "..", "core", "test", "fixtures", "corpus");
const SCHEME = "nuxt-skills://";

/** Distinct, searchable markers appended to the same skill document. */
const MARKER_A = "quokkaalpha";
const MARKER_B = "quokkabeta";
const MARKER_DOCUMENT = "skills/nuxt-routing/SKILL.md";

/* ------------------------------------------------------------------ */
/* Shared immutable sandbox                                            */
/* ------------------------------------------------------------------ */

function pin(home, project, snapshotId) {
  const config = resolveConfig({ overrides: { home }, cwd: project });
  activateSession({ config, snapshotId });
}

function buildSandbox() {
  const root = mkdtempSync(path.join(tmpdir(), "nuxt-skills-mcp-determinism-"));
  const home = path.join(root, "home");
  mkdirSync(home);
  const projects = {};
  const snapshots = {};
  for (const side of ["a", "b"]) {
    const project = path.join(root, "project-" + side);
    mkdirSync(project);
    const corpus = path.join(root, "corpus-" + side);
    cpSync(CORPUS_ROOT, corpus, { recursive: true });
    appendFileSync(
      path.join(corpus, MARKER_DOCUMENT),
      "\n\nIsolation marker " + (side === "a" ? MARKER_A : MARKER_B) + ".\n",
    );
    projects[side] = project;
    snapshots[side] = buildSnapshot({
      corpusRoot: corpus,
      storeDir: path.join(home, "snapshots"),
    }).id;
    pin(home, project, snapshots[side]);
  }
  assert.notEqual(snapshots.a, snapshots.b, "the two fixture snapshots must differ");
  return { root, home, projects, snapshots };
}

let shared = null;

function box() {
  if (shared === null) shared = buildSandbox();
  return shared;
}

after(() => {
  if (shared !== null) rmSync(shared.root, { recursive: true, force: true });
});

function envFor(extra = {}) {
  return {
    ...process.env,
    HOME: box().home,
    NUXT_SKILLS_HOME: box().home,
    NUXT_SKILLS_SNAPSHOT: "",
    ...extra,
  };
}

/* ------------------------------------------------------------------ */
/* Stdio client                                                        */
/* ------------------------------------------------------------------ */

class StdioClient {
  constructor({ cwd, env }) {
    this.child = spawn(process.execPath, [serverPath], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.buffer = "";
    this.lines = [];
    this.waiters = [];
    this.stderr = "";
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

  async request(message) {
    this.send(message);
    return this.nextJson();
  }

  kill() {
    if (this.child.exitCode === null && this.child.signalCode === null) {
      this.child.kill("SIGKILL");
    }
  }
}

async function withClient(project, run, extraEnv = {}) {
  const client = new StdioClient({ cwd: project, env: envFor(extraEnv) });
  try {
    await run(client);
  } finally {
    client.child.stdin.destroy();
    client.kill();
    await client.exit;
  }
}

/* ------------------------------------------------------------------ */
/* Request builders and response helpers                               */
/* ------------------------------------------------------------------ */

function toolCall(id, name, args) {
  const params = { name };
  if (args !== undefined) params.arguments = args;
  return { jsonrpc: "2.0", id, method: "tools/call", params };
}

function resourceRead(id, uri) {
  return { jsonrpc: "2.0", id, method: "resources/read", params: { uri } };
}

function resultOf(response) {
  assert.equal(response.jsonrpc, "2.0");
  assert.ok(Object.hasOwn(response, "result"), JSON.stringify(response));
  return response.result;
}

function structuredOf(response) {
  return resultOf(response).structuredContent;
}

function textOf(response) {
  return JSON.stringify(response);
}

function assertOwnSnapshot(response, options) {
  const {
    snapshotId,
    otherSnapshotId,
    marker,
    otherMarker,
    markerExpected = true,
  } = options;
  const text = textOf(response);
  assert.ok(text.includes(snapshotId), "expected own snapshot " + snapshotId + " in " + text);
  assert.equal(text.includes(otherSnapshotId), false, "leaked the other snapshot in " + text);
  if (markerExpected) {
    assert.ok(text.includes(marker), "expected own marker " + marker + " in " + text);
    assert.equal(text.includes(otherMarker), false, "leaked the other marker in " + text);
  }
}

/**
 * Every tool and resource form, plus representative error forms. The ids are
 * fixed so the exact response bytes can be compared across processes.
 */
function requestForms() {
  return [
    {
      label: "initialize",
      message: {
        jsonrpc: "2.0",
        id: "init",
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "determinism", version: "0.0.0" },
        },
      },
    },
    { label: "ping", message: { jsonrpc: "2.0", id: "ping", method: "ping" } },
    { label: "tools/list", message: { jsonrpc: "2.0", id: "tools-list", method: "tools/list" } },
    {
      label: "resources/list",
      message: { jsonrpc: "2.0", id: "resources-list", method: "resources/list" },
    },
    {
      label: "tool search_docs",
      message: toolCall("form-search", "search_docs", { query: "routing", maxTokens: 256 }),
    },
    {
      label: "tool get_doc",
      message: toolCall("form-get-doc", "get_doc", { id: MARKER_DOCUMENT }),
    },
    { label: "tool list_skills", message: toolCall("form-list-skills", "list_skills") },
    { label: "tool list_sources", message: toolCall("form-list-sources", "list_sources") },
    {
      label: "tool get_source",
      message: toolCall("form-get-source", "get_source", { sourceId: "nuxt-docs" }),
    },
    { label: "tool snapshot_info", message: toolCall("form-snapshot-info", "snapshot_info") },
    {
      label: "resource skill",
      message: resourceRead("form-resource-skill", SCHEME + "skills/nuxt-routing/SKILL.md"),
    },
    {
      label: "resource reference",
      message: resourceRead(
        "form-resource-reference",
        SCHEME + "references/nuxt-routing/pages.md",
      ),
    },
    {
      label: "resource source",
      message: resourceRead("form-resource-source", SCHEME + "sources/nuxt-docs"),
    },
    {
      label: "resource snapshot",
      message: resourceRead(
        "form-resource-snapshot",
        SCHEME + "snapshots/" + box().snapshots.a,
      ),
    },
    {
      label: "error unknown tool",
      message: toolCall("form-error-tool", "no_such_tool"),
    },
    {
      label: "error unknown resource",
      message: resourceRead("form-error-resource", SCHEME + "sources/unknown-source"),
    },
    {
      label: "error unknown method",
      message: { jsonrpc: "2.0", id: "form-error-method", method: "no/such" },
    },
  ];
}

/* ------------------------------------------------------------------ */
/* Determinism: same request, same bytes                               */
/* ------------------------------------------------------------------ */

test("every tool, resource and error form is byte-identical when repeated in one process", async () => {
  const current = box();
  await withClient(current.projects.a, async (client) => {
    for (const form of requestForms()) {
      client.send(form.message);
      const first = await client.nextLine();
      client.send(form.message);
      const second = await client.nextLine();
      assert.equal(second, first, form.label);
    }
  });
});

async function collectResponses(extraEnv) {
  const current = box();
  const lines = [];
  await withClient(
    current.projects.a,
    async (client) => {
      for (const form of requestForms()) {
        client.send(form.message);
        lines.push(await client.nextLine());
      }
    },
    extraEnv,
  );
  return lines;
}

test("every tool, resource and error form is byte-identical across fresh processes and environments", async () => {
  const first = await collectResponses({});
  const second = await collectResponses({
    TZ: "Pacific/Kiritimati",
    LANG: "tr_TR.UTF-8",
    LC_ALL: "tr_TR.UTF-8",
  });
  const labels = requestForms().map((form) => form.label);
  assert.equal(second.length, first.length);
  for (let index = 0; index < first.length; index += 1) {
    assert.equal(second[index], first[index], labels[index]);
  }
});

/* ------------------------------------------------------------------ */
/* Snapshot isolation                                                  */
/* ------------------------------------------------------------------ */

test("one stdio server serves one pinned snapshot to every interleaved client", async () => {
  const current = box();
  await withClient(current.projects.a, async (client) => {
    // Two logical clients on one connection. MCP has no per-client snapshot:
    // both must see project A's pin, never project B's.
    const interleaved = [
      { client: "one", message: toolCall("one-info", "snapshot_info"), markerExpected: false },
      {
        client: "two",
        message: toolCall("two-doc", "get_doc", { id: MARKER_DOCUMENT }),
        markerExpected: true,
      },
      {
        client: "one",
        message: toolCall("one-search", "search_docs", { query: MARKER_A }),
        markerExpected: true,
      },
      {
        client: "two",
        message: toolCall("two-search", "search_docs", { query: MARKER_A }),
        markerExpected: true,
      },
      {
        client: "one",
        message: resourceRead("one-resource", SCHEME + "skills/nuxt-routing/SKILL.md"),
        markerExpected: true,
      },
      {
        client: "two",
        message: resourceRead("two-resource", SCHEME + "skills/nuxt-routing/SKILL.md"),
        markerExpected: true,
      },
    ];
    for (const entry of interleaved) {
      const response = await client.request(entry.message);
      assertOwnSnapshot(response, {
        snapshotId: current.snapshots.a,
        otherSnapshotId: current.snapshots.b,
        marker: MARKER_A,
        otherMarker: MARKER_B,
        markerExpected: entry.markerExpected,
      });
      if (entry.message.params.name === "search_docs") {
        const data = structuredOf(response);
        assert.ok(data.hits.length > 0, "the marker search returned no hit");
        assert.equal(data.hits[0].documentId, MARKER_DOCUMENT);
      }
    }
    // The other snapshot is not reachable through this server at all.
    const other = await client.request(
      resourceRead("other-snapshot", SCHEME + "snapshots/" + current.snapshots.b),
    );
    assert.equal(other.error.code, -32002);
    assert.equal(other.error.data.code, RESOURCE_ERROR_CODES.RESOURCE_NOT_FOUND);
    assert.equal(other.error.data.uri, SCHEME + "snapshots/" + current.snapshots.b);
  });
  // The second project really pins the other snapshot.
  await withClient(current.projects.b, async (client) => {
    const info = structuredOf(await client.request(toolCall("b-info", "snapshot_info")));
    assert.equal(info.snapshotId, current.snapshots.b);
  });
});

test("two server processes with different pins, interleaved, never mix snapshots", async () => {
  const current = box();
  const first = new StdioClient({ cwd: current.projects.a, env: envFor() });
  const second = new StdioClient({ cwd: current.projects.b, env: envFor() });
  const sides = {
    a: { client: first, marker: MARKER_A, snapshotId: current.snapshots.a },
    b: { client: second, marker: MARKER_B, snapshotId: current.snapshots.b },
  };
  const forms = [
    { label: "snapshot_info", message: () => toolCall("info", "snapshot_info"), markerExpected: false },
    { label: "get_doc", message: () => toolCall("doc", "get_doc", { id: MARKER_DOCUMENT }) },
    {
      label: "search own marker",
      message: (side) => toolCall("search", "search_docs", { query: side.marker }),
    },
    {
      label: "resource skill",
      message: () => resourceRead("skill", SCHEME + "skills/nuxt-routing/SKILL.md"),
    },
    { label: "list_sources", message: () => toolCall("sources", "list_sources"), markerExpected: false },
    {
      label: "resource snapshot",
      message: (side) => resourceRead("snapshot", SCHEME + "snapshots/" + side.snapshotId),
      markerExpected: false,
    },
  ];
  try {
    // Isolated baseline: each form answered alone by its own server. The
    // interleaved answer must have exactly the same bytes.
    const baseline = new Map();
    for (const name of ["a", "b"]) {
      for (const form of forms) {
        sides[name].client.send(form.message(sides[name]));
        baseline.set(name + ":" + form.label, await sides[name].client.nextLine());
      }
    }
    for (const [index, form] of forms.entries()) {
      const order = index % 2 === 0 ? ["a", "b"] : ["b", "a"];
      for (const name of order) {
        sides[name].client.send(form.message(sides[name]));
      }
      for (const name of order) {
        const side = sides[name];
        const other = sides[name === "a" ? "b" : "a"];
        const line = await side.client.nextLine();
        assert.equal(line, baseline.get(name + ":" + form.label), name + ":" + form.label);
        assertOwnSnapshot(JSON.parse(line), {
          snapshotId: side.snapshotId,
          otherSnapshotId: other.snapshotId,
          marker: side.marker,
          otherMarker: other.marker,
          markerExpected: form.markerExpected !== false,
        });
        if (form.label === "search own marker") {
          const data = structuredOf(JSON.parse(line));
          assert.ok(data.hits.length > 0, name + " search returned no hit");
          assert.equal(data.hits[0].documentId, MARKER_DOCUMENT);
        }
      }
    }
  } finally {
    first.child.stdin.destroy();
    second.child.stdin.destroy();
    first.kill();
    second.kill();
    await Promise.all([first.exit, second.exit]);
  }
});

/* ------------------------------------------------------------------ */
/* Concurrency                                                         */
/* ------------------------------------------------------------------ */

test("four concurrent requests keep their own results", async () => {
  const current = box();
  const server = createMcpServer({
    snapshot: { overrides: { home: current.home }, cwd: current.projects.a },
  });
  const requests = [
    toolCall("concurrent-doc-router", "get_doc", { id: "skills/SKILL.md" }),
    toolCall("concurrent-doc-routing", "get_doc", { id: MARKER_DOCUMENT }),
    toolCall("concurrent-reference", "get_doc", { id: "references/nuxt-routing/pages.md" }),
    toolCall("concurrent-source", "get_source", { sourceId: "nuxt-docs" }),
  ];
  const baseline = new Map();
  for (const message of requests) {
    baseline.set(message.id, JSON.stringify(await server.handleValue(message)));
  }
  const responses = await Promise.all(requests.map((message) => server.handleValue(message)));
  assert.equal(responses.length, 4);
  for (const response of responses) {
    assert.equal(JSON.stringify(response), baseline.get(response.id), response.id);
    const data = structuredOf(response);
    if (response.id === "concurrent-source") {
      assert.equal(data.provenance.id, "nuxt-docs");
    } else {
      const request = requests.find((message) => message.id === response.id);
      assert.equal(data.documentId, request.params.arguments.id);
    }
  }
  assert.equal(new Set(responses.map((response) => response.id)).size, 4);
  assert.equal(server.inFlight, 0);
});

test("pipelined stdio requests keep their own results and the serial loop stays honest", async () => {
  const current = box();
  await withClient(current.projects.a, async (client) => {
    const requests = [
      toolCall("pipeline-1", "get_doc", { id: "skills/SKILL.md" }),
      toolCall("pipeline-2", "get_doc", { id: MARKER_DOCUMENT }),
      toolCall("pipeline-3", "get_doc", { id: "references/nuxt-routing/pages.md" }),
      toolCall("pipeline-4", "get_source", { sourceId: "nuxt-docs" }),
    ];
    const baseline = new Map();
    for (const message of requests) {
      client.send(message);
      baseline.set(message.id, await client.nextLine());
    }
    for (const message of requests) client.send(message);
    const lines = [];
    for (let index = 0; index < requests.length; index += 1) lines.push(await client.nextLine());
    // The stdio runner dispatches one frame at a time, so responses arrive in
    // request order; each is still correlated by id, never by position alone.
    assert.deepEqual(
      lines.map((line) => JSON.parse(line).id),
      requests.map((message) => message.id),
    );
    for (const line of lines) {
      assert.equal(line, baseline.get(JSON.parse(line).id));
    }
  });
});

test("responses correlate by id even when handlers complete out of order", async () => {
  const delays = [
    ["slow", 120],
    ["medium", 60],
    ["fast", 20],
    ["instant", 0],
  ];
  const server = createMcpServer({
    maxInFlightRequests: 4,
    handlers: {
      "test/delayed": async (params) => {
        const label = params.label;
        const milliseconds = params.ms;
        await new Promise((resolve) => setTimeout(resolve, milliseconds));
        return { label };
      },
    },
  });
  const completionOrder = [];
  const responses = await Promise.all(
    delays.map(([label, ms]) =>
      server
        .handleValue({
          jsonrpc: "2.0",
          id: label,
          method: "test/delayed",
          params: { label, ms },
        })
        .then((response) => {
          completionOrder.push(response.id);
          return response;
        }),
    ),
  );
  assert.deepEqual(completionOrder, ["instant", "fast", "medium", "slow"]);
  for (const response of responses) {
    assert.equal(response.result.label, response.id);
  }
  assert.equal(server.inFlight, 0);
});

test("a fifth concurrent request is rejected with BUSY for its own id", async () => {
  const server = createMcpServer({
    handlers: {
      "test/hold": async (params) => {
        const label = params.label;
        await new Promise((resolve) => setTimeout(resolve, 80));
        return { label };
      },
    },
  });
  const accepted = ["one", "two", "three", "four"].map((label) =>
    server.handleValue({ jsonrpc: "2.0", id: label, method: "test/hold", params: { label } }),
  );
  const rejected = await server.handleValue({
    jsonrpc: "2.0",
    id: "five",
    method: "test/hold",
    params: { label: "five" },
  });
  assert.equal(rejected.id, "five");
  assert.equal(rejected.error.code, JSON_RPC_ERROR_CODES.BUSY);
  assert.equal(rejected.error.data.code, PROTOCOL_ERROR_DATA.BUSY);
  for (const response of await Promise.all(accepted)) {
    assert.equal(response.result.label, response.id);
  }
});

/* ------------------------------------------------------------------ */
/* No shared mutable state between clients                             */
/* ------------------------------------------------------------------ */

test("two servers in one process keep independent pins and responses", async () => {
  const current = box();
  const first = createMcpServer({
    snapshot: { overrides: { home: current.home }, cwd: current.projects.a },
  });
  const second = createMcpServer({
    snapshot: { overrides: { home: current.home }, cwd: current.projects.b },
  });
  const pairs = [
    [toolCall("a-info", "snapshot_info"), toolCall("b-info", "snapshot_info"), false],
    [
      toolCall("a-doc", "get_doc", { id: MARKER_DOCUMENT }),
      toolCall("b-doc", "get_doc", { id: MARKER_DOCUMENT }),
      true,
    ],
    [
      resourceRead("a-resource", SCHEME + "skills/nuxt-routing/SKILL.md"),
      resourceRead("b-resource", SCHEME + "skills/nuxt-routing/SKILL.md"),
      true,
    ],
    [
      toolCall("a-search", "search_docs", { query: MARKER_A }),
      toolCall("b-search", "search_docs", { query: MARKER_B }),
      true,
    ],
  ];
  for (const [messageA, messageB, markerExpected] of pairs) {
    const [responseA, responseB] = await Promise.all([
      first.handleValue(messageA),
      second.handleValue(messageB),
    ]);
    assertOwnSnapshot(responseA, {
      snapshotId: current.snapshots.a,
      otherSnapshotId: current.snapshots.b,
      marker: MARKER_A,
      otherMarker: MARKER_B,
      markerExpected,
    });
    assertOwnSnapshot(responseB, {
      snapshotId: current.snapshots.b,
      otherSnapshotId: current.snapshots.a,
      marker: MARKER_B,
      otherMarker: MARKER_A,
      markerExpected,
    });
    if (messageA.params.name === "search_docs") {
      assert.ok(structuredOf(responseA).hits.length > 0, "server A search returned no hit");
      assert.ok(structuredOf(responseB).hits.length > 0, "server B search returned no hit");
    }
  }
  assert.equal(first.inFlight, 0);
  assert.equal(second.inFlight, 0);
});

test("server instances share no handler registry, abort controller or counter", async () => {
  const first = createMcpServer({
    handlers: { "test/private": () => ({ owner: "first" }) },
  });
  const second = createMcpServer();
  const own = await first.handleValue({ jsonrpc: "2.0", id: "own", method: "test/private" });
  assert.deepEqual(own.result, { owner: "first" });
  const foreign = await second.handleValue({ jsonrpc: "2.0", id: "foreign", method: "test/private" });
  assert.equal(foreign.error.code, JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND);

  const makeWaitingServer = () =>
    createMcpServer({
      handlers: {
        "test/wait": (_params, context) =>
          new Promise((resolve) => {
            setTimeout(() => resolve({ aborted: context.signal.aborted }), 60);
          }),
      },
    });
  const aborted = makeWaitingServer();
  const untouched = makeWaitingServer();
  const abortedRequest = aborted.handleValue({ jsonrpc: "2.0", id: "aborted", method: "test/wait" });
  const untouchedRequest = untouched.handleValue({
    jsonrpc: "2.0",
    id: "untouched",
    method: "test/wait",
  });
  assert.equal(aborted.inFlight, 1);
  assert.equal(untouched.inFlight, 1);
  assert.equal(aborted.abortInFlight(), 1);
  const [abortedResponse, untouchedResponse] = await Promise.all([
    abortedRequest,
    untouchedRequest,
  ]);
  assert.deepEqual(abortedResponse.result, { aborted: true });
  assert.deepEqual(untouchedResponse.result, { aborted: false });
  assert.equal(aborted.inFlight, 0);
  assert.equal(untouched.inFlight, 0);
});

function sourceFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(full));
    else if (entry.name.endsWith(".ts")) files.push(full);
  }
  return files.sort();
}

test("the MCP surface has no mutable module-level state and every shared constant is frozen", () => {
  const files = sourceFiles(path.join(mcpRoot, "src"));
  assert.ok(files.length >= 15, "expected the whole MCP source tree, got " + files.length);
  for (const file of files) {
    const relative = path.relative(mcpRoot, file);
    const lines = readFileSync(file, "utf8").split("\n");
    for (const [index, line] of lines.entries()) {
      assert.equal(
        /^(?:export\s+)?(?:let|var)\s/.test(line),
        false,
        relative + ":" + (index + 1) + " declares a module-level mutable binding: " + line.trim(),
      );
      assert.equal(
        /^\s*(?:globalThis|global)\.[A-Za-z_$][\w$]*\s*=/.test(line),
        false,
        relative + ":" + (index + 1) + " mutates a global: " + line.trim(),
      );
    }
  }
  const shared = {
    LIMITS,
    MCP_CAPABILITIES,
    SUPPORTED_PROTOCOL_VERSIONS,
    MCP_TOOLS,
    MCP_TOOL_NAMES,
    JSON_RPC_ERROR_CODES,
    PROTOCOL_ERROR_DATA,
    SERVER_ERROR_RANGE,
    RESOURCE_AUTHORITIES,
    RESOURCE_MIME_TYPES,
    RESOURCE_ERROR_CODES,
    TOOL_LIMITS,
    TOOL_ERROR_CODES,
    TOOL_PARAMS_ERROR_CODES,
    READ_ONLY_ANNOTATIONS,
    SEARCH_DOCS_FIELDS,
    GET_DOC_FIELDS,
    GET_SOURCE_FIELDS,
  };
  for (const [name, value] of Object.entries(shared)) {
    assert.equal(Object.isFrozen(value), true, name + " is not frozen");
  }
  for (const tool of MCP_TOOLS) {
    assert.equal(Object.isFrozen(tool), true, tool.name);
    assert.equal(Object.isFrozen(tool.inputSchema), true, tool.name + " inputSchema");
    assert.equal(Object.isFrozen(tool.annotations), true, tool.name + " annotations");
  }
});
