/**
 * Minimal MCP stdio client used by the contract suite.
 *
 * It spawns the real built server (`packages/mcp/dist/index.js`) and speaks
 * newline-delimited JSON-RPC over its stdin/stdout: no protocol mock, no
 * in-process shortcut. Every wait is bounded by a timeout, responses are
 * correlated by JSON-RPC id (never by arrival position), stderr is captured
 * (bounded) for failure diagnostics, and `close()` always reaps the child:
 * it ends stdin, waits for the exit and kills it if the shutdown deadline
 * expires. Tests register `t.after(() => client.close())` so a failing
 * assertion can never leak a process.
 */
import { spawn } from "node:child_process";

/** Longest stderr tail kept for diagnostics. */
const MAX_STDERR = 64 * 1024;

export class McpContractClient {
  #child;
  #buffer = "";
  #lines = [];
  #lineWaiters = [];
  #pending = new Map();
  #nextId = 1;
  #stderr = "";
  #exit;
  #closed = false;
  #timeoutMs;

  constructor({ serverPath, cwd, env = process.env, timeoutMs = 10_000 }) {
    this.#timeoutMs = timeoutMs;
    this.#child = spawn(process.execPath, [serverPath], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.#child.stdout.setEncoding("utf8");
    this.#child.stdout.on("data", (chunk) => this.#receive(chunk));
    this.#child.stderr.setEncoding("utf8");
    this.#child.stderr.on("data", (chunk) => {
      this.#stderr = (this.#stderr + chunk).slice(-MAX_STDERR);
    });
    this.#child.stdin.on("error", () => {});
    this.#child.on("error", (error) => this.#failAll(error));
    this.#exit = new Promise((resolve) => {
      this.#child.once("exit", (code, signal) => {
        this.#failAll(new Error(`the server exited (code ${code}, signal ${signal}); stderr: ${this.#stderr}`));
        resolve({ code, signal });
      });
    });
  }

  get stderrText() {
    return this.#stderr;
  }

  /** Protocol messages received but never consumed; a pure stdout leaves 0. */
  get pendingMessageCount() {
    return this.#lines.length;
  }

  #receive(chunk) {
    this.#buffer += chunk;
    let index = this.#buffer.indexOf("\n");
    while (index !== -1) {
      const line = this.#buffer.slice(0, index);
      this.#buffer = this.#buffer.slice(index + 1);
      this.#deliver(line);
      index = this.#buffer.indexOf("\n");
    }
  }

  #deliver(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      message = { raw: line };
    }
    if (
      message !== null &&
      typeof message === "object" &&
      Object.hasOwn(message, "id") &&
      this.#pending.has(message.id)
    ) {
      const waiter = this.#pending.get(message.id);
      this.#pending.delete(message.id);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
      return;
    }
    const waiter = this.#lineWaiters.shift();
    if (waiter === undefined) this.#lines.push(message);
    else {
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    }
  }

  #failAll(error) {
    for (const [id, waiter] of this.#pending) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
      this.#pending.delete(id);
    }
    for (const waiter of this.#lineWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  #write(value) {
    if (this.#closed) throw new Error("the contract client is closed");
    this.#child.stdin.write(`${JSON.stringify(value)}\n`);
  }

  /** Send one raw line (malformed input, batches) without an id. */
  sendRaw(text) {
    if (this.#closed) throw new Error("the contract client is closed");
    this.#child.stdin.write(`${text}\n`);
  }

  /** Next message with no matching pending id, bounded by the timeout. */
  nextMessage(timeoutMs = this.#timeoutMs) {
    const queued = this.#lines.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: (value) => {
          clearTimeout(waiter.timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(waiter.timer);
          reject(error);
        },
        timer: undefined,
      };
      waiter.timer = setTimeout(() => {
        const index = this.#lineWaiters.indexOf(waiter);
        if (index !== -1) this.#lineWaiters.splice(index, 1);
        reject(new Error(`timed out waiting for a protocol message; stderr: ${this.#stderr}`));
      }, timeoutMs);
      this.#lineWaiters.push(waiter);
    });
  }

  /** Send one request and resolve with the response carrying its own id. */
  request(method, params, timeoutMs = this.#timeoutMs) {
    const id = this.#nextId++;
    const response = new Promise((resolve, reject) => {
      const waiter = {
        resolve: (value) => {
          clearTimeout(waiter.timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(waiter.timer);
          reject(error);
        },
        timer: undefined,
      };
      waiter.timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`timed out waiting for ${method}; stderr: ${this.#stderr}`));
      }, timeoutMs);
      this.#pending.set(id, waiter);
    });
    this.#write({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
    return response;
  }

  notify(method, params) {
    this.#write({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
  }

  /** Real MCP handshake: initialize, then notifications/initialized. */
  async initialize(protocolVersion = "2025-11-25") {
    const response = await this.request("initialize", {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: "mcp-contract-client", version: "0.0.0" },
    });
    this.notify("notifications/initialized");
    return response;
  }

  callTool(name, args) {
    return this.request("tools/call", args === undefined ? { name } : { name, arguments: args });
  }

  readResource(uri) {
    return this.request("resources/read", { uri });
  }

  /** End stdin, wait for exit, kill after the deadline. Always safe to call twice. */
  async close() {
    if (this.#closed) return this.#exit;
    this.#closed = true;
    this.#child.stdin.end();
    const timer = setTimeout(() => this.#child.kill("SIGKILL"), this.#timeoutMs);
    try {
      return await this.#exit;
    } finally {
      clearTimeout(timer);
    }
  }
}
