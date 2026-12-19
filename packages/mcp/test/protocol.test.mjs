/**
 * Protocol tests for the MCP stdio server.
 *
 * Most cases are real subprocess tests: they spawn the built entry point and
 * speak newline-delimited JSON-RPC over stdin/stdout, never a mock of the
 * protocol. They assert that every response is a valid JSON-RPC 2.0 message,
 * that stdout carries only protocol messages, that notifications get no
 * response, that every malformed input maps to its stable error, that the
 * declared capabilities never grow a prompts/sampling/elicitation member and
 * that EOF and SIGTERM shut the process down cleanly.
 *
 * A short unit section at the end exercises the exported limits, depth
 * measurement and the dispatch guards (busy, timeout, internal error) that a
 * serial stdio loop cannot reach from the outside.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  JSON_RPC_ERROR_CODES,
  LATEST_PROTOCOL_VERSION,
  LIMITS,
  MAX_IN_FLIGHT_REQUESTS,
  MAX_MESSAGE_BYTES,
  MAX_NESTING_DEPTH,
  MCP_CAPABILITIES,
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
  PROTOCOL_ERROR_DATA,
  REQUEST_TIMEOUT_MS,
  SUPPORTED_PROTOCOL_VERSIONS,
  classifyMessage,
  createMcpServer,
  jsonDepth,
  parseMessageLine,
  readLineFrames,
  serializeMessage,
} from "../dist/index.js";

const mcpRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverPath = path.join(mcpRoot, "dist", "index.js");
const shutdownHelperPath = path.join(mcpRoot, "test-support", "shutdown-helper.mjs");
const packageJson = JSON.parse(readFileSync(path.join(mcpRoot, "package.json"), "utf8"));

const INITIALIZE = (id, version) => ({
  jsonrpc: "2.0",
  id,
  method: "initialize",
  params: {
    protocolVersion: version,
    capabilities: {},
    clientInfo: { name: "protocol-test", version: "0.0.0" },
  },
});

/** One spawned server with a line-oriented JSON-RPC client over its pipes. */
class StdioClient {
  constructor(entry = serverPath, args = []) {
    this.child = spawn(process.execPath, [entry, ...args], { stdio: ["pipe", "pipe", "pipe"] });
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
    this.sendRaw(JSON.stringify(value));
  }

  sendRaw(text) {
    this.child.stdin.write(text + "\n");
  }

  sendBytes(bytes) {
    this.child.stdin.write(Buffer.concat([Buffer.from(bytes), Buffer.from("\n")]));
  }

  nextLine(timeoutMs = 10_000) {
    const line = this.lines.shift();
    if (line !== undefined) return Promise.resolve(line);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
        reject(new Error("timed out waiting for a protocol line"));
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

  /**
   * Send a message that must not produce a response, then a ping sentinel:
   * the next line must be the sentinel response, never a reply to the first.
   */
  async expectNoResponse(raw, sentinelId) {
    this.sendRaw(raw);
    this.send({ jsonrpc: "2.0", id: sentinelId, method: "ping" });
    const response = await this.nextJson();
    assert.equal(response.id, sentinelId, "unexpected response to: " + raw.slice(0, 80));
    assert.deepEqual(response.result, {});
  }

  async waitForStderr(fragment, timeoutMs = 5000) {
    const started = Date.now();
    while (!this.stderr.includes(fragment)) {
      if (Date.now() - started > timeoutMs) {
        throw new Error("timed out waiting for stderr: " + fragment);
      }
      await delay(10);
    }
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

async function withServer(run, entry, args) {
  const client = new StdioClient(entry, args);
  try {
    await run(client);
  } finally {
    client.child.stdin.destroy();
    if (client.child.exitCode === null && client.child.signalCode === null) {
      client.child.kill("SIGKILL");
    }
    await client.exit;
  }
}

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function assertJsonRpc(response) {
  assert.equal(response.jsonrpc, "2.0");
  assert.ok(Object.hasOwn(response, "id"));
  const hasResult = Object.hasOwn(response, "result");
  const hasError = Object.hasOwn(response, "error");
  assert.notEqual(hasResult, hasError, "exactly one of result or error");
  if (hasError) {
    assert.equal(typeof response.error.code, "number");
    assert.equal(typeof response.error.message, "string");
    assert.ok(response.error.message.length > 0);
  }
}

function assertError(response, { id, code, dataCode }) {
  assertJsonRpc(response);
  assert.deepEqual(response.id, id);
  assert.equal(response.error.code, code);
  if (dataCode !== undefined) assert.equal(response.error.data?.code, dataCode);
}

/* ------------------------------------------------------------------ */
/* Handshake and capabilities                                          */
/* ------------------------------------------------------------------ */

test("initialize negotiates each supported version and declares only tools and resources", async (t) => {
  for (const version of SUPPORTED_PROTOCOL_VERSIONS) {
    await t.test(version, async () => {
      await withServer(async (client) => {
        client.send(INITIALIZE(1, version));
        const response = await client.nextJson();
        assertJsonRpc(response);
        assert.equal(response.id, 1);
        assert.equal(response.result.protocolVersion, version);
        assert.equal(response.result.serverInfo.name, MCP_SERVER_NAME);
        assert.equal(response.result.serverInfo.version, MCP_SERVER_VERSION);
        assert.deepEqual(Object.keys(response.result.capabilities).sort(), ["resources", "tools"]);
        for (const forbidden of ["prompts", "sampling", "elicitation", "logging", "experimental"]) {
          assert.equal(forbidden in response.result.capabilities, false, forbidden);
        }

        client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
        client.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
        const tools = await client.nextJson();
        assertJsonRpc(tools);
        assert.deepEqual(
          tools.result.tools.map((tool) => tool.name),
          ["search_docs", "get_doc", "list_skills", "list_sources", "get_source", "snapshot_info"],
        );
        for (const tool of tools.result.tools) {
          assert.equal(typeof tool.description, "string");
          assert.equal(tool.inputSchema.type, "object");
        }

        client.send({ jsonrpc: "2.0", id: 3, method: "resources/list" });
        const resources = await client.nextJson();
        assertJsonRpc(resources);
        assert.deepEqual(resources.result, { resources: [] });

        client.send({ jsonrpc: "2.0", id: 4, method: "ping" });
        const ping = await client.nextJson();
        assertJsonRpc(ping);
        assert.deepEqual(ping.result, {});

        client.close();
        const exit = await client.waitExit();
        assert.deepEqual(exit, { code: 0, signal: null });
        assert.equal(client.stderr, "");
      });
    });
  }
});

test("an unknown protocol revision is counter-offered with the latest supported version", async () => {
  await withServer(async (client) => {
    // Old, future and far-future revisions: the lifecycle MUST is to answer
    // with a normal result carrying a revision the server does support.
    let id = 0;
    for (const revision of ["2024-11-05", "2026-07-28", "2099-01-01"]) {
      id += 1;
      client.send(INITIALIZE(id, revision));
      const response = await client.nextJson();
      assertJsonRpc(response);
      assert.equal(response.id, id, revision);
      assert.equal(Object.hasOwn(response, "error"), false, revision);
      assert.equal(response.result.protocolVersion, LATEST_PROTOCOL_VERSION, revision);
      assert.ok(SUPPORTED_PROTOCOL_VERSIONS.includes(response.result.protocolVersion), revision);
      assert.equal(response.result.serverInfo.name, MCP_SERVER_NAME, revision);
    }
    // A supported revision is still echoed exactly.
    client.send(INITIALIZE(id + 1, "2025-06-18"));
    const supported = await client.nextJson();
    assert.equal(supported.result.protocolVersion, "2025-06-18");
    assert.equal(client.child.exitCode, null);
  });
});

test("a malformed protocol version is -32001 and never a crash", async () => {
  await withServer(async (client) => {
    let id = 0;
    for (const revision of [42, null, {}, [], "", "v".repeat(33), "2025-06-18\u0000", "2025-06-18\u0007"]) {
      id += 1;
      client.send(INITIALIZE(id, revision));
      const response = await client.nextJson();
      assertError(response, {
        id,
        code: JSON_RPC_ERROR_CODES.PROTOCOL_VERSION_UNSUPPORTED,
        dataCode: PROTOCOL_ERROR_DATA.PROTOCOL_VERSION_INVALID,
      });
      assert.equal(response.error.message, "Invalid protocol version");
      assert.equal(response.error.data.field, "protocolVersion");
      assert.equal(typeof response.error.data.detail, "string");
      assert.deepEqual(response.error.data.supported, [...SUPPORTED_PROTOCOL_VERSIONS]);
      assert.equal(JSON.stringify(response).includes("\u0000"), false);
    }
    // The server survives every malformed value and still negotiates.
    client.send(INITIALIZE(id + 1, LATEST_PROTOCOL_VERSION));
    const retry = await client.nextJson();
    assert.equal(retry.result.protocolVersion, LATEST_PROTOCOL_VERSION);
    assert.equal(client.child.exitCode, null);
  });
});

test("the server version matches package.json and the latest version is supported", () => {
  assert.equal(MCP_SERVER_VERSION, packageJson.version);
  assert.ok(SUPPORTED_PROTOCOL_VERSIONS.includes(LATEST_PROTOCOL_VERSION));
  assert.deepEqual(Object.keys(MCP_CAPABILITIES).sort(), ["resources", "tools"]);
});

/* ------------------------------------------------------------------ */
/* Framing and parse errors                                            */
/* ------------------------------------------------------------------ */

test("invalid JSON and invalid UTF-8 are parse errors and the stream resynchronizes", async () => {
  await withServer(async (client) => {
    client.sendRaw("{not json");
    const syntax = await client.nextJson();
    assertError(syntax, { id: null, code: JSON_RPC_ERROR_CODES.PARSE_ERROR });

    client.sendBytes([0x7b, 0xff, 0x7d]);
    const encoding = await client.nextJson();
    assertError(encoding, { id: null, code: JSON_RPC_ERROR_CODES.PARSE_ERROR });

    client.send({ jsonrpc: "2.0", id: "after", method: "ping" });
    const ping = await client.nextJson();
    assert.deepEqual(ping.result, {});
    assert.equal(ping.id, "after");
  });
});

test("valid JSON that is not a JSON-RPC message is an invalid request", async () => {
  await withServer(async (client) => {
    const cases = [
      ["null", null],
      ['"text"', null],
      ["42", null],
      ["true", null],
      ["{}", null],
      ['{"jsonrpc":"1.0","id":3,"method":"ping"}', 3],
    ];
    for (const [raw, expectedId] of cases) {
      client.sendRaw(raw);
      const response = await client.nextJson();
      assertError(response, { id: expectedId, code: JSON_RPC_ERROR_CODES.INVALID_REQUEST });
      assert.equal(response.error.data?.code, PROTOCOL_ERROR_DATA.INVALID_REQUEST, raw);
    }
  });
});

test("a JSON-RPC batch is rejected with one documented invalid-request error", async () => {
  await withServer(async (client) => {
    client.sendRaw('[{"jsonrpc":"2.0","id":1,"method":"ping"}]');
    const response = await client.nextJson();
    assertError(response, {
      id: null,
      code: JSON_RPC_ERROR_CODES.INVALID_REQUEST,
      dataCode: PROTOCOL_ERROR_DATA.BATCH_NOT_SUPPORTED,
    });
  });
});

test("CRLF line endings, blank lines and a final unterminated line are handled", async () => {
  await withServer(async (client) => {
    client.sendRaw("");
    client.sendRaw("   ");
    client.sendRaw('{"jsonrpc":"2.0","id":"crlf","method":"ping"}\r');
    const crlf = await client.nextJson();
    assert.equal(crlf.id, "crlf");
    assert.deepEqual(crlf.result, {});

    // The final line has no LF: it is processed at EOF.
    client.child.stdin.write('{"jsonrpc":"2.0","id":"eof-line","method":"ping"}');
    client.close();
    const last = await client.nextJson();
    assert.equal(last.id, "eof-line");
    const exit = await client.waitExit();
    assert.deepEqual(exit, { code: 0, signal: null });
  });
});

test("an oversized message is rejected with REQUEST_TOO_LARGE and the line is discarded", async () => {
  await withServer(async (client) => {
    // Exactly at the limit, with a CRLF terminator: the CR is transport, not
    // message, so the line is accepted.
    const exactBase = JSON.stringify({ jsonrpc: "2.0", id: "exact", method: "ping", params: { pad: "" } });
    const exact = JSON.stringify({
      jsonrpc: "2.0",
      id: "exact",
      method: "ping",
      params: { pad: "a".repeat(MAX_MESSAGE_BYTES - Buffer.byteLength(exactBase)) },
    });
    assert.equal(Buffer.byteLength(exact), MAX_MESSAGE_BYTES);
    client.child.stdin.write(exact + "\r\n");
    const exactResponse = await client.nextJson(20_000);
    assert.equal(exactResponse.id, "exact");
    assert.deepEqual(exactResponse.result, {});

    client.sendRaw("x".repeat(MAX_MESSAGE_BYTES + 1));
    const response = await client.nextJson(20_000);
    assertError(response, {
      id: null,
      code: JSON_RPC_ERROR_CODES.INVALID_REQUEST,
      dataCode: PROTOCOL_ERROR_DATA.REQUEST_TOO_LARGE,
    });
    assert.equal(response.error.data.limit, LIMITS.MAX_MESSAGE_BYTES);

    // A byte over the framing bound is discarded as a whole line even when it
    // is not valid UTF-8: the framing limit, not only the parser limit, is in
    // force (an unbounded reader would report a -32700 decoding error).
    client.child.stdin.write(
      Buffer.concat([Buffer.from("x".repeat(MAX_MESSAGE_BYTES + 1)), Buffer.from([0xff, 0x0a])]),
    );
    const framed = await client.nextJson(20_000);
    assertError(framed, {
      id: null,
      code: JSON_RPC_ERROR_CODES.INVALID_REQUEST,
      dataCode: PROTOCOL_ERROR_DATA.REQUEST_TOO_LARGE,
    });

    client.send({ jsonrpc: "2.0", id: "after-large", method: "ping" });
    const ping = await client.nextJson();
    assert.equal(ping.id, "after-large");
    assert.deepEqual(ping.result, {});
  });
});

test("a message deeper than the nesting limit is rejected with REQUEST_TOO_DEEP", async () => {
  await withServer(async (client) => {
    const prefix = '{"jsonrpc":"2.0","id":1,"method":"ping","params":';
    const nested = prefix + "[".repeat(MAX_NESTING_DEPTH) + "]".repeat(MAX_NESTING_DEPTH) + "}";
    client.sendRaw(nested);
    const response = await client.nextJson();
    assertError(response, {
      id: null,
      code: JSON_RPC_ERROR_CODES.INVALID_REQUEST,
      dataCode: PROTOCOL_ERROR_DATA.REQUEST_TOO_DEEP,
    });
    assert.equal(response.error.data.limit, MAX_NESTING_DEPTH);

    client.send({ jsonrpc: "2.0", id: "after-deep", method: "ping" });
    assert.equal((await client.nextJson()).id, "after-deep");
  });
});

/* ------------------------------------------------------------------ */
/* Method and params errors                                            */
/* ------------------------------------------------------------------ */

test("an unknown method is METHOD_NOT_FOUND with the id echoed", async () => {
  await withServer(async (client) => {
    const methods = ["resources/subscribe", "prompts/list", "sampling/createMessage", "elicitation/create", "constructor"];
    for (const method of methods) {
      client.send({ jsonrpc: "2.0", id: method, method });
      const response = await client.nextJson();
      assertError(response, {
        id: method,
        code: JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND,
        dataCode: PROTOCOL_ERROR_DATA.METHOD_NOT_FOUND,
      });
      assert.equal(response.error.data.method, method);
    }
  });
});

test("invalid params are rejected with INVALID_PARAMS and a stable field", async () => {
  await withServer(async (client) => {
    const cases = [
      { id: "missing", message: { jsonrpc: "2.0", id: "missing", method: "initialize", params: {} }, field: "protocolVersion" },
      { id: "caps", message: { jsonrpc: "2.0", id: "caps", method: "initialize", params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: "no" } }, field: "capabilities" },
      { id: "client", message: { jsonrpc: "2.0", id: "client", method: "initialize", params: { protocolVersion: LATEST_PROTOCOL_VERSION, clientInfo: [] } }, field: "clientInfo" },
      { id: "array-params", message: { jsonrpc: "2.0", id: "array-params", method: "initialize", params: [] } },
      { id: "list-params", message: { jsonrpc: "2.0", id: "list-params", method: "tools/list", params: "no" } },
      { id: "null-params", message: { jsonrpc: "2.0", id: "null-params", method: "ping", params: null } },
    ];
    for (const entry of cases) {
      client.send(entry.message);
      const response = await client.nextJson();
      assertError(response, {
        id: entry.id,
        code: JSON_RPC_ERROR_CODES.INVALID_PARAMS,
        dataCode: PROTOCOL_ERROR_DATA.INVALID_PARAMS,
      });
      if (entry.field !== undefined) assert.equal(response.error.data.field, entry.field);
    }
  });
});

/* ------------------------------------------------------------------ */
/* Ids, notifications and client responses                             */
/* ------------------------------------------------------------------ */

test("a request id is required: null is invalid and an absent id makes it a notification", async () => {
  await withServer(async (client) => {
    client.send({ jsonrpc: "2.0", id: null, method: "ping" });
    const nullId = await client.nextJson();
    assertError(nullId, {
      id: null,
      code: JSON_RPC_ERROR_CODES.INVALID_REQUEST,
      dataCode: PROTOCOL_ERROR_DATA.INVALID_ID,
    });

    await client.expectNoResponse('{"jsonrpc":"2.0","method":"ping"}', "sentinel-1");
  });
});

test("notifications never receive a response", async () => {
  await withServer(async (client) => {
    await client.expectNoResponse('{"jsonrpc":"2.0","method":"notifications/initialized"}', "sentinel-a");
    await client.expectNoResponse('{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}', "sentinel-b");
    await client.expectNoResponse('{"jsonrpc":"2.0","method":"unknown/notification"}', "sentinel-c");
  });
});

test("a client response is ignored because the skeleton sends no server requests", async () => {
  await withServer(async (client) => {
    await client.expectNoResponse('{"jsonrpc":"2.0","id":99,"result":{}}', "sentinel-d");
    await client.expectNoResponse('{"jsonrpc":"2.0","id":100,"error":{"code":-32601,"message":"nope"}}', "sentinel-e");
  });
});

/* ------------------------------------------------------------------ */
/* Lifecycle and stdout hygiene                                        */
/* ------------------------------------------------------------------ */

test("EOF shuts the server down with exit 0", async () => {
  const client = new StdioClient();
  client.send(INITIALIZE(1, LATEST_PROTOCOL_VERSION));
  await client.nextJson();
  client.close();
  const exit = await client.waitExit();
  assert.deepEqual(exit, { code: 0, signal: null });
  assert.equal(client.buffer, "");
});

test("SIGTERM shuts the server down cleanly", async () => {
  const client = new StdioClient();
  client.send(INITIALIZE(1, LATEST_PROTOCOL_VERSION));
  await client.nextJson();
  client.child.kill("SIGTERM");
  const exit = await client.waitExit();
  assert.deepEqual(exit, { code: 0, signal: null });
});

test("shutdown grace: a hanging request under SIGTERM exits 1 at the deadline with no output", async () => {
  await withServer(
    async (client) => {
      client.send({ jsonrpc: "2.0", id: "hang", method: "test/hang" });
      await client.waitForStderr("handler-started");
      const started = Date.now();
      client.child.kill("SIGTERM");
      const exit = await client.waitExit(8000);
      const elapsed = Date.now() - started;
      assert.deepEqual(exit, { code: 1, signal: null });
      assert.ok(elapsed < 2600, "shutdown took " + elapsed + " ms");
      assert.deepEqual(client.lines, [], "no protocol output after shutdown");
    },
    shutdownHelperPath,
    ["hang"],
  );
});

test("shutdown grace: a hanging request under EOF exits 1 at the deadline with no output", async () => {
  await withServer(
    async (client) => {
      client.send({ jsonrpc: "2.0", id: "hang", method: "test/hang" });
      await client.waitForStderr("handler-started");
      const started = Date.now();
      client.close();
      const exit = await client.waitExit(8000);
      const elapsed = Date.now() - started;
      assert.deepEqual(exit, { code: 1, signal: null });
      assert.ok(elapsed < 2600, "shutdown took " + elapsed + " ms");
      assert.deepEqual(client.lines, [], "no protocol output after shutdown");
    },
    shutdownHelperPath,
    ["hang"],
  );
});

test("shutdown grace: a 3 s handler under SIGTERM is cut at the deadline", async () => {
  await withServer(
    async (client) => {
      client.send({ jsonrpc: "2.0", id: "slow", method: "test/slow" });
      await client.waitForStderr("handler-started");
      const started = Date.now();
      client.child.kill("SIGTERM");
      const exit = await client.waitExit(8000);
      const elapsed = Date.now() - started;
      assert.deepEqual(exit, { code: 1, signal: null });
      assert.ok(elapsed < 2600, "shutdown took " + elapsed + " ms");
      assert.deepEqual(client.lines, [], "the late result must not be written");
    },
    shutdownHelperPath,
    ["slow"],
  );
});

test("shutdown grace: a request that settles within the grace is drained with exit 0", async () => {
  await withServer(
    async (client) => {
      client.send({ jsonrpc: "2.0", id: "delayed", method: "test/delayed" });
      await client.waitForStderr("handler-started");
      client.child.kill("SIGTERM");
      const exit = await client.waitExit(8000);
      assert.deepEqual(exit, { code: 0, signal: null });
      const response = await client.nextJson(3000);
      assert.equal(response.id, "delayed");
      assert.deepEqual(response.result, {});
    },
    shutdownHelperPath,
    ["delayed"],
  );
});

test("EOF after a fast request still writes its response and exits 0", async () => {
  await withServer(
    async (client) => {
      client.send({ jsonrpc: "2.0", id: "fast", method: "test/fast" });
      client.close();
      const response = await client.nextJson(3000);
      assert.equal(response.id, "fast");
      assert.deepEqual(response.result, {});
      const exit = await client.waitExit(8000);
      assert.deepEqual(exit, { code: 0, signal: null });
    },
    shutdownHelperPath,
    ["fast"],
  );
});

test("SIGTERM with no request in flight exits 0", async () => {
  const client = new StdioClient(shutdownHelperPath, ["fast"]);
  // A completed request proves the server installed its signal handlers:
  // sending SIGTERM before that would terminate the process by default.
  client.send({ jsonrpc: "2.0", id: "warm", method: "test/fast" });
  await client.nextJson();
  client.child.kill("SIGTERM");
  const exit = await client.waitExit(8000);
  assert.deepEqual(exit, { code: 0, signal: null });
});

test("a stdout write failure exits 1 promptly while stdin stays open", async () => {
  // The test never closes stdin: the server must exit on the output failure
  // alone. Enough responses are requested to overflow the pipe buffer and
  // surface EPIPE deterministically.
  const client = new StdioClient();
  try {
    client.send({ jsonrpc: "2.0", id: 1, method: "ping" });
    await client.nextJson();
    client.child.stdout.destroy();
    for (let index = 2; index < 2002; index += 1) {
      client.send({ jsonrpc: "2.0", id: index, method: "ping" });
    }
    const exit = await client.waitExit(3000);
    assert.deepEqual(exit, { code: 1, signal: null });
  } finally {
    client.child.stdin.destroy();
    if (client.child.exitCode === null && client.child.signalCode === null) {
      client.child.kill("SIGKILL");
    }
    await client.exit;
  }
});

test("EOF drains a cooperative in-flight request instead of aborting it", async () => {
  await withServer(
    async (client) => {
      client.send({ jsonrpc: "2.0", id: "coop", method: "test/cooperative" });
      await client.waitForStderr("handler-started");
      client.close();
      const response = await client.nextJson(3000);
      assert.equal(response.id, "coop");
      assert.equal(Object.hasOwn(response, "error"), false);
      assert.deepEqual(response.result, {});
      const exit = await client.waitExit(8000);
      assert.deepEqual(exit, { code: 0, signal: null });
    },
    shutdownHelperPath,
  );
});

test("stdout carries only JSON-RPC messages, never diagnostics", async () => {
  await withServer(async (client) => {
    const lines = [];
    client.sendRaw("{broken");
    lines.push(await client.nextJson());
    client.send({ jsonrpc: "2.0", id: 1, method: "unknown/method" });
    lines.push(await client.nextJson());
    client.send({ jsonrpc: "2.0", method: "unknown/notification" });
    client.send({ jsonrpc: "2.0", id: 2, method: "ping" });
    lines.push(await client.nextJson());
    for (const line of lines) {
      assertJsonRpc(line);
      assert.equal(typeof line, "object");
    }
    assert.equal(client.lines.length, 0);
    assert.equal(client.buffer, "");
  });
});

/* ------------------------------------------------------------------ */
/* Units: limits, depth and dispatch guards                            */
/* ------------------------------------------------------------------ */

test("the line reader discards an oversized line without buffering it", async () => {
  async function* source() {
    yield Buffer.from("x".repeat(600));
    yield Buffer.from("y".repeat(600));
    yield Buffer.from("\n" + JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\n");
  }
  const frames = [];
  for await (const frame of readLineFrames(source(), 1000)) frames.push(frame);
  assert.deepEqual(frames.map((frame) => frame.kind), ["too-large", "line"]);
  assert.equal(frames[0].bytes, 1200);
  assert.equal(frames[1].text, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));

  // The CR of a CRLF terminator does not count against the content limit.
  async function* exactSource() {
    yield Buffer.from("z".repeat(1000) + "\r\n");
  }
  const exactFrames = [];
  for await (const frame of readLineFrames(exactSource(), 1000)) exactFrames.push(frame);
  assert.equal(exactFrames.length, 1);
  assert.equal(exactFrames[0].kind, "line");
  assert.equal(exactFrames[0].text.length, 1000);

  async function* oneOverSource() {
    yield Buffer.from("z".repeat(1001) + "\r\n");
  }
  const oneOverFrames = [];
  for await (const frame of readLineFrames(oneOverSource(), 1000)) oneOverFrames.push(frame);
  assert.equal(oneOverFrames.length, 1);
  assert.equal(oneOverFrames[0].kind, "too-large");
  assert.equal(oneOverFrames[0].bytes, 1001);
});

test("LIMITS is frozen and holds the documented values", () => {
  assert.ok(Object.isFrozen(LIMITS));
  assert.deepEqual(LIMITS, {
    MAX_MESSAGE_BYTES: 1_048_576,
    MAX_LINE_BYTES: 1_048_576,
    MAX_NESTING_DEPTH: 32,
    MAX_IN_FLIGHT_REQUESTS: 4,
    REQUEST_TIMEOUT_MS: 5_000,
    SHUTDOWN_GRACE_MS: 2_000,
    MAX_ID_LENGTH: 128,
    MAX_METHOD_LENGTH: 128,
    MAX_PROTOCOL_VERSION_LENGTH: 32,
    MAX_DIAGNOSTIC_LENGTH: 512,
    MAX_RESOURCE_BYTES: 262_144,
    MAX_RESOURCE_URI_LENGTH: 1024,
    MAX_RESPONSE_BYTES: 1_048_576,
  });
  assert.equal(MAX_IN_FLIGHT_REQUESTS, LIMITS.MAX_IN_FLIGHT_REQUESTS);
  assert.equal(REQUEST_TIMEOUT_MS, LIMITS.REQUEST_TIMEOUT_MS);
});

test("depth is measured iteratively and the limit is exact", () => {
  assert.equal(jsonDepth(null), 1);
  assert.equal(jsonDepth({}), 1);
  assert.equal(jsonDepth({ a: [{ b: 1 }] }), 4);
  const atLimit = JSON.parse("[".repeat(MAX_NESTING_DEPTH) + "]".repeat(MAX_NESTING_DEPTH));
  assert.equal(jsonDepth(atLimit), MAX_NESTING_DEPTH);
  const overLimit = JSON.parse("[".repeat(MAX_NESTING_DEPTH + 1) + "]".repeat(MAX_NESTING_DEPTH + 1));
  assert.equal(jsonDepth(overLimit), MAX_NESTING_DEPTH + 1);
  const parsed = parseMessageLine(JSON.stringify(overLimit));
  assert.equal(parsed.ok, false);
  assert.equal(parsed.response.error.data?.code, PROTOCOL_ERROR_DATA.REQUEST_TOO_DEEP);
});

test("classifyMessage separates requests, notifications and client responses", () => {
  const request = classifyMessage({ jsonrpc: "2.0", id: 1, method: "ping" });
  assert.equal(request.ok, true);
  assert.equal(request.message.kind, "request");

  const notification = classifyMessage({ jsonrpc: "2.0", method: "ping" });
  assert.equal(notification.ok, true);
  assert.equal(notification.message.kind, "notification");

  const response = classifyMessage({ jsonrpc: "2.0", id: 5, result: {} });
  assert.equal(response.ok, true);
  assert.equal(response.message.kind, "response");
  assert.equal(response.message.payload, "result");

  const invalid = classifyMessage({ jsonrpc: "2.0", id: 5, result: {}, error: {} });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.response.error.code, JSON_RPC_ERROR_CODES.INVALID_REQUEST);
});

test("an internal handler failure becomes a stable INTERNAL_ERROR without a stack", async () => {
  const server = createMcpServer({
    handlers: {
      "test/throws": () => {
        throw new Error("secret detail /home/user/path");
      },
    },
  });
  const response = await server.handleValue({ jsonrpc: "2.0", id: "boom", method: "test/throws" });
  assertError(response, {
    id: "boom",
    code: JSON_RPC_ERROR_CODES.INTERNAL_ERROR,
    dataCode: PROTOCOL_ERROR_DATA.INTERNAL_ERROR,
  });
  assert.equal(JSON.stringify(response).includes("secret detail"), false);
  assert.equal(JSON.stringify(response).includes("/home/user"), false);
});

test("the in-flight limit rejects the extra concurrent request with BUSY", async () => {
  const server = createMcpServer({
    maxInFlightRequests: 1,
    handlers: {
      "test/slow": async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return {};
      },
    },
  });
  const first = server.handleValue({ jsonrpc: "2.0", id: 1, method: "test/slow" });
  const second = await server.handleValue({ jsonrpc: "2.0", id: 2, method: "test/slow" });
  assertError(second, {
    id: 2,
    code: JSON_RPC_ERROR_CODES.BUSY,
    dataCode: PROTOCOL_ERROR_DATA.BUSY,
  });
  assert.equal((await first).result !== undefined, true);
  assert.equal(server.inFlight, 0);
});

test("a handler that exceeds the request timeout is aborted with TIMEOUT", async () => {
  const server = createMcpServer({
    requestTimeoutMs: 25,
    handlers: {
      "test/hang": (_params, context) =>
        new Promise((resolve) => {
          context.signal.addEventListener("abort", () => resolve({ aborted: true }), { once: true });
        }),
    },
  });
  const response = await server.handleValue({ jsonrpc: "2.0", id: "hang", method: "test/hang" });
  assertError(response, {
    id: "hang",
    code: JSON_RPC_ERROR_CODES.TIMEOUT,
    dataCode: PROTOCOL_ERROR_DATA.TIMEOUT,
  });
  assert.equal(response.error.data.timeoutMs, 25);
  assert.equal(server.inFlight, 0);
});

test("a synchronous busy handler cannot be preempted by the request timeout", async () => {
  // Documented limitation: the timeout is a timer on the event loop, so a
  // handler that blocks the loop past the deadline completes and returns its
  // result; the timer fires afterwards and finds the request settled.
  const server = createMcpServer({
    requestTimeoutMs: 10,
    handlers: {
      "test/busy": () => {
        const end = Date.now() + 60;
        while (Date.now() < end) {
          // Block the event loop on purpose.
        }
        return { blocked: true };
      },
    },
  });
  const started = Date.now();
  const response = await server.handleValue({ jsonrpc: "2.0", id: "busy", method: "test/busy" });
  assert.ok(Date.now() - started >= 50);
  assert.equal(Object.hasOwn(response, "error"), false, "the timeout did not interrupt synchronous work");
  assert.deepEqual(response.result, { blocked: true });
  assert.equal(server.inFlight, 0);
});

test("a handler that ignores the abort signal still times out and releases its slot", async () => {
  let finished = false;
  const server = createMcpServer({
    requestTimeoutMs: 10,
    handlers: {
      "test/ignore": () =>
        new Promise((resolve) => {
          setTimeout(() => {
            finished = true;
            resolve({ late: true });
          }, 60);
        }),
    },
  });
  const response = await server.handleValue({ jsonrpc: "2.0", id: "ignore", method: "test/ignore" });
  assertError(response, {
    id: "ignore",
    code: JSON_RPC_ERROR_CODES.TIMEOUT,
    dataCode: PROTOCOL_ERROR_DATA.TIMEOUT,
  });
  assert.equal(server.inFlight, 0, "the slot is released even though the handler keeps running");
  await delay(80);
  assert.equal(finished, true);
});

test("notifications/cancelled aborts the matching in-flight request and writes no response", async () => {
  let aborted = false;
  const server = createMcpServer({
    handlers: {
      "test/cancel": (_params, context) =>
        new Promise((resolve) => {
          context.signal.addEventListener(
            "abort",
            () => {
              aborted = true;
              resolve({ aborted: true });
            },
            { once: true },
          );
        }),
    },
  });
  const pending = server.handleValue({ jsonrpc: "2.0", id: "cancel-me", method: "test/cancel" });
  await delay(10); // let the handler start and subscribe to its signal
  const cancellation = await server.handleValue({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: "cancel-me", reason: "test" },
  });
  assert.equal(cancellation, null, "a notification has no response");
  assert.equal(await pending, null, "a cancelled request writes no response");
  assert.equal(aborted, true, "the handler's AbortSignal fired");
  assert.equal(server.inFlight, 0);
});

test("a cancellation for an unknown, malformed or completed id is ignored", async () => {
  const server = createMcpServer();
  const cancelled = (params) => ({ jsonrpc: "2.0", method: "notifications/cancelled", params });
  assert.equal(await server.handleValue(cancelled({ requestId: "never-started" })), null);
  assert.equal(await server.handleValue(cancelled({ requestId: 1.5 })), null);
  assert.equal(await server.handleValue(cancelled({})), null);
  assert.equal(await server.handleValue(cancelled({ requestId: {} })), null);
  assert.equal(await server.handleValue({ jsonrpc: "2.0", method: "notifications/cancelled" }), null);
  const ping = await server.handleValue({ jsonrpc: "2.0", id: "after", method: "ping" });
  assert.deepEqual(ping.result, {});
});

test("serialized responses keep the documented field order", () => {
  const line = serializeMessage({ jsonrpc: "2.0", id: 1, result: {} });
  assert.equal(line, '{"jsonrpc":"2.0","id":1,"result":{}}\n');
});
