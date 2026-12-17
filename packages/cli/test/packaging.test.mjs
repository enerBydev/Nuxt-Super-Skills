import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { binaryPath, cliRoot, indexUrl, parseJson, repoRoot, runBinary } from "../test-support/cli.mjs";
import { validateEnvelope } from "../dist/index.js";

const cliPackage = JSON.parse(readFileSync(path.join(cliRoot, "package.json"), "utf8"));

test("the built entry point exists and keeps the node shebang", () => {
  assert.ok(existsSync(binaryPath), "npm test must build packages/cli before testing");
  assert.equal(readFileSync(binaryPath, "utf8").split("\n", 1)[0], "#!/usr/bin/env node");
});

test("--help prints the usage on stdout and exits 0", () => {
  const result = runBinary(["--help"]);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /^nuxt-skills 0\.0\.0\n/);
  assert.match(result.stdout, /Usage: nuxt-skills \[global options\] <command> \[command options\]/);
  for (const fragment of [
    "--home <dir>",
    "--config <path>",
    "--snapshot <id>",
    "--json",
    "--quiet",
    "--no-color",
    "--help",
    "--version",
    "Commands are added by later milestones; this build provides:",
    "  init",
  ]) {
    assert.ok(result.stdout.includes(fragment), fragment);
  }
});

test("--version prints the package version and exits 0", () => {
  const result = runBinary(["--version"]);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout, `nuxt-skills ${cliPackage.version}\n`);
});

test("--json --help emits a valid help envelope on stdout", () => {
  const result = runBinary(["--json", "--help"]);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  const envelope = parseJson(result);
  assert.deepEqual(validateEnvelope(envelope), []);
  assert.equal(envelope.command, "help");
  assert.equal(envelope.ok, true);
  assert.equal(envelope.data.name, "nuxt-skills");
  assert.equal(envelope.data.version, cliPackage.version);
  assert.deepEqual(envelope.data.commands, [
    "init",
    "list",
    "get",
    "search",
    "source",
    "snapshot",
    "update",
    "verify",
    "doctor",
  ]);
  assert.equal(envelope.data.globalOptions.length, 8);
  assert.equal(envelope.data.exitCodes.length, 7);
});

test("--json --version emits a valid version envelope on stdout", () => {
  const result = runBinary(["--json", "--version"]);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  const envelope = parseJson(result);
  assert.deepEqual(validateEnvelope(envelope), []);
  assert.deepEqual(envelope, {
    schemaVersion: "1",
    command: "version",
    ok: true,
    data: { name: "nuxt-skills", version: cliPackage.version },
  });
});

test("error envelopes from the binary validate against the schema", () => {
  for (const argv of [["--json", "frobnicate"], ["--json", "--bogus"], ["--bogus", "--json"]]) {
    const result = runBinary(argv);
    assert.equal(result.status, 2, argv.join(" "));
    const envelope = parseJson(result);
    assert.deepEqual(validateEnvelope(envelope), [], argv.join(" "));
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error.exitCode, 2);
  }
});

test("the same invocation is byte-identical across runs", () => {
  for (const argv of [["--help"], ["--json", "--help"], ["--json", "frobnicate"]]) {
    const first = runBinary(argv);
    const second = runBinary(argv);
    assert.equal(first.stdout, second.stdout, argv.join(" "));
    assert.equal(first.stderr, second.stderr, argv.join(" "));
    assert.equal(first.status, second.status, argv.join(" "));
  }
});

test("JSON output carries no host path, host name, platform or timestamp", () => {
  const sandbox = mkdtempSync(path.join(tmpdir(), "nuxt-skills-cli-"));
  try {
    const result = runBinary(["--json", "--help"], {
      cwd: sandbox,
      env: { HOME: sandbox, NUXT_SKILLS_HOME: sandbox, NUXT_SKILLS_SNAPSHOT: `sha256:${"b".repeat(64)}` },
    });
    assert.equal(result.status, 0);
    for (const value of [sandbox, process.env.HOME ?? "", tmpdir(), "linux", "darwin", "win32"]) {
      if (value.length > 0) assert.ok(!result.stdout.includes(value), `leaked ${value}`);
    }
    assert.doesNotMatch(result.stdout, /\d{4}-\d{2}-\d{2}T/);
    assert.doesNotMatch(result.stdout, /"(?:cwd|home|hostname|platform|timestamp)"/);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("importing the programmatic entry point performs no I/O", () => {
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `await import(${JSON.stringify(indexUrl)});`],
    { cwd: repoRoot, encoding: "utf8" },
  );
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "");
});

function waitForExit(child, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("the CLI did not exit within the bounded timeout"));
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

function spawnWithClosedStdout(env = {}) {
  const child = spawn(process.execPath, [binaryPath, "--help"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  child.stdout.destroy();
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  return { child, stderr: () => stderr };
}

test("a closed stdout pipe exits 1 with no stack", async () => {
  const { child, stderr } = spawnWithClosedStdout();
  const { code, signal } = await waitForExit(child);
  assert.equal(code, 1);
  assert.equal(signal, null);
  assert.equal(stderr(), "");
});

test("a closed stdout pipe shows the stack only with NUXT_SKILLS_DEBUG=1", async () => {
  const { child, stderr } = spawnWithClosedStdout({ NUXT_SKILLS_DEBUG: "1" });
  const { code } = await waitForExit(child);
  assert.equal(code, 1);
  assert.match(stderr(), /EPIPE/);
  assert.match(stderr(), /\n\s+at /);
});

test("a full stdout device exits 1 with no stack", (t) => {
  if (!existsSync("/dev/full")) return t.skip("/dev/full is not available on this platform");
  const fd = openSync("/dev/full", "w");
  try {
    const result = spawnSync(process.execPath, [binaryPath, "--help"], {
      stdio: ["ignore", fd, "pipe"],
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(result.status, 1);
    assert.equal(result.signal, null);
    assert.equal(result.stderr, "");
  } finally {
    closeSync(fd);
  }
});

test("NUXT_SKILLS_DEBUG=1 with a full stderr exits 1 instead of looping", (t) => {
  if (!existsSync("/dev/full")) return t.skip("/dev/full is not available on this platform");
  const fd = openSync("/dev/full", "w");
  try {
    const result = spawnSync(process.execPath, [binaryPath, "--bogus"], {
      stdio: ["ignore", "pipe", fd],
      encoding: "utf8",
      timeout: 15_000,
      env: { ...process.env, NUXT_SKILLS_DEBUG: "1" },
    });
    assert.equal(result.status, 1);
    assert.equal(result.signal, null);
    assert.ok(!result.stdout.includes("at "), "no stack on stdout");
  } finally {
    closeSync(fd);
  }
});

test("NUXT_SKILLS_DEBUG=1 with both streams full exits 1 instead of looping", (t) => {
  if (!existsSync("/dev/full")) return t.skip("/dev/full is not available on this platform");
  const out = openSync("/dev/full", "w");
  const err = openSync("/dev/full", "w");
  try {
    const result = spawnSync(process.execPath, [binaryPath, "--help"], {
      stdio: ["ignore", out, err],
      encoding: "utf8",
      timeout: 15_000,
      env: { ...process.env, NUXT_SKILLS_DEBUG: "1" },
    });
    assert.equal(result.status, 1);
    assert.equal(result.signal, null);
  } finally {
    closeSync(out);
    closeSync(err);
  }
});

test("NUXT_SKILLS_DEBUG=1 with a destroyed stderr pipe exits 1 within the bound", async () => {
  const child = spawn(process.execPath, [binaryPath, "--bogus"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NUXT_SKILLS_DEBUG: "1" },
  });
  child.stderr.destroy();
  child.stdout.resume();
  const { code, signal } = await waitForExit(child);
  assert.equal(code, 1);
  assert.equal(signal, null);
});test("the declared bin target is the built entry point", () => {
  // npm links the workspace bin only when its target exists at install time, so a
  // fresh checkout runs it as `node packages/cli/dist/main.js` (or `npm exec -w
  // @nuxt-skills/cli -- nuxt-skills`); the link itself is not part of the contract.
  assert.equal(cliPackage.bin?.["nuxt-skills"], "./dist/main.js");
  assert.ok(existsSync(path.resolve(cliRoot, cliPackage.bin["nuxt-skills"])));
});