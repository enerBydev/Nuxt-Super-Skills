/**
 * Host verification matrix for the four adapters.
 *
 * Every host is exercised against a real temporary home and the real
 * filesystem: detection is fingerprinted to prove it never writes, install is
 * checked file by file (exact paths, exact bytes, idempotent second run) and
 * uninstall is proved to restore the seeded home byte for byte.
 *
 * The last layer is a real host MCP handshake. When the Claude Code binary is
 * present, the host loads the configuration our adapter installed into an
 * isolated HOME and talks to the real nuxt-skills MCP server; a shim records
 * the JSON-RPC transcript and the test asserts initialize + tools/list. The
 * host only ever runs against the sandbox, never the user's home, and the
 * real host configuration is fingerprinted before and after to prove no
 * write. Hosts whose binary is absent or cannot complete the handshake stay
 * at L0/L1 (see HARNESSES.md and src/verification.ts).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ADAPTER_HOSTS,
  HOST_VERIFICATION,
  HostVerificationError,
  assertHostVerification,
  assertVerificationMatrix,
  capabilityFor,
  checkHostEvidence,
  demoteOnHostUpgrade,
  detectHost,
  hostAdapterFor,
  installAdapter,
  parseHostVersion,
  parseJsonc,
  uninstallAdapter,
} from "../dist/index.js";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const REPO_ROOT = resolve(PACKAGE_ROOT, "..", "..");
const CLI_MAIN = join(REPO_ROOT, "packages", "cli", "dist", "main.js");
const MCP_TOOL_NAMES = [
  "get_doc",
  "get_source",
  "list_skills",
  "list_sources",
  "search_docs",
  "snapshot_info",
];

/* ------------------------------------------------------------------ */
/* Filesystem helpers                                                  */
/* ------------------------------------------------------------------ */

function sandbox(t, prefix = "nuxt-skills-hosts-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function posix(path) {
  return path.split(sep).join("/");
}

/** Every entry below root with kind, mode, nanosecond mtime and file hash. */
function fingerprint(root) {
  const entries = [];
  const walk = (directory) => {
    for (const name of readdirSync(directory).sort()) {
      const full = join(directory, name);
      const stats = lstatSync(full, { bigint: true });
      const kind = stats.isSymbolicLink()
        ? "symlink"
        : stats.isDirectory()
          ? "directory"
          : stats.isFile()
            ? "file"
            : "other";
      const record = {
        path: posix(relative(root, full)),
        kind,
        mode: Number(stats.mode),
        mtimeNs: stats.mtimeNs.toString(),
      };
      if (kind === "file") record.sha256 = sha256(readFileSync(full));
      entries.push(record);
      if (kind === "directory") walk(full);
    }
  };
  if (existsSync(root)) walk(root);
  return entries;
}

/** Path -> kind/mode/hash, without mtimes: the byte-exact tree state. */
function treeState(root) {
  const state = new Map();
  const walk = (directory) => {
    for (const name of readdirSync(directory).sort()) {
      const full = join(directory, name);
      const stats = lstatSync(full);
      const kind = stats.isSymbolicLink()
        ? "symlink"
        : stats.isDirectory()
          ? "directory"
          : stats.isFile()
            ? "file"
            : "other";
      const key = posix(relative(root, full));
      state.set(key, {
        kind,
        mode: stats.mode & 0o777,
        sha256: kind === "file" ? sha256(readFileSync(full)) : null,
      });
      if (kind === "directory") walk(full);
    }
  };
  if (existsSync(root)) walk(root);
  return state;
}

function writeSkillsSource(root, label = "skills") {
  const source = join(root, label);
  mkdirSync(join(source, "nuxt-routing", "references"), { recursive: true });
  writeFileSync(join(source, "nuxt-routing", "SKILL.md"), "# Nuxt routing\n\nOwns routing.\n");
  writeFileSync(join(source, "nuxt-routing", "references", "pages.md"), "# Pages\n");
  return source;
}

const SKILL_FILES = ["nuxt-routing/SKILL.md", "nuxt-routing/references/pages.md"];

/* ------------------------------------------------------------------ */
/* Per-host fixture: the user's pre-existing configuration             */
/* ------------------------------------------------------------------ */

function fixtureFor(host, home) {
  const configHome = join(home, ".config");
  switch (host) {
    case "opencode":
      return {
        configHome,
        instruction: join(configHome, "opencode", "AGENTS.md"),
        mcp: join(configHome, "opencode", "opencode.json"),
        skills: join(configHome, "opencode", "skills"),
        instructionText: "# User OpenCode instructions\n\nKeep this line.\n",
        mcpText:
          '{\n  // user comment\n  "theme": "dark",\n  "mcp": { "servers": { "user-server": { "type": "local", "command": ["user-server"] } } }\n}\n',
      };
    case "claude-code":
      return {
        configHome,
        instruction: join(home, ".claude", "CLAUDE.md"),
        mcp: join(home, ".claude.json"),
        skills: join(home, ".claude", "skills"),
        instructionText: "# User Claude instructions\n\nKeep this line.\n",
        mcpText:
          '{\n  "numStartups": 3,\n  "mcpServers": { "user-server": { "type": "stdio", "command": "user-server" } }\n}\n',
      };
    case "codex":
      return {
        configHome,
        instruction: join(home, ".codex", "AGENTS.md"),
        mcp: join(home, ".codex", "config.toml"),
        skills: join(home, ".codex", "skills"),
        instructionText: "# User Codex instructions\n\nKeep this line.\n",
        mcpText:
          '# user config\nmodel = "gpt-5"\n\n[mcp_servers.user-server]\ncommand = "user-server"\n',
      };
    case "gemini-cli":
      return {
        configHome,
        instruction: join(home, ".gemini", "GEMINI.md"),
        mcp: join(home, ".gemini", "settings.json"),
        skills: join(home, ".gemini", "skills"),
        instructionText: "# User Gemini instructions\n\nKeep this line.\n",
        mcpText:
          '{\n  "theme": "dark",\n  "mcpServers": { "user-server": { "command": "user-server" } }\n}\n',
      };
    default:
      throw new Error("unknown host " + host);
  }
}

function seedHome(fixture) {
  mkdirSync(resolve(fixture.instruction, ".."), { recursive: true });
  mkdirSync(resolve(fixture.mcp, ".."), { recursive: true });
  writeFileSync(fixture.instruction, fixture.instructionText);
  writeFileSync(fixture.mcp, fixture.mcpText);
}

function baseOptions(root, host, fixture, overrides = {}) {
  return {
    host,
    location: { home: join(root, "home"), configHome: fixture.configHome },
    nuxtHome: join(root, "nuxt-home"),
    toolVersion: "0.0.0",
    ...overrides,
  };
}

function mcpEntry(document, keyPath) {
  let cursor = document;
  for (const key of keyPath) {
    if (typeof cursor !== "object" || cursor === null) return undefined;
    cursor = cursor[key];
  }
  return cursor;
}

function userServerEntry(host, document) {
  if (host === "opencode") return mcpEntry(document, ["mcp", "servers", "user-server"]);
  if (host === "codex") return undefined;
  return mcpEntry(document, ["mcpServers", "user-server"]);
}

/* ------------------------------------------------------------------ */
/* Detection: read-only, per host                                      */
/* ------------------------------------------------------------------ */

for (const host of ADAPTER_HOSTS) {
  test(`[${host}] detection is read-only and reports the host surfaces`, (t) => {
    const root = sandbox(t);
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    const fixture = fixtureFor(host, home);
    const location = { home, configHome: fixture.configHome };

    const emptyBefore = fingerprint(home);
    const missing = detectHost(host, location);
    assert.deepEqual(fingerprint(home), emptyBefore, "detection writes nothing on an empty home");
    assert.equal(missing.host, host);
    assert.equal(missing.detected, false);
    assert.equal(missing.installed, false);
    assert.equal(missing.mcpFormat, capabilityFor(host).mcp.format);
    assert.ok(missing.evidence.every((entry) => entry.kind === "missing"));

    seedHome(fixture);
    const seeded = fingerprint(home);
    const present = detectHost(host, location);
    assert.deepEqual(fingerprint(home), seeded, "detection writes nothing on a seeded home");
    assert.equal(present.detected, true);
    assert.equal(present.installed, false);
    assert.equal(present.skillsDir, fixture.skills);

    installAdapter(baseOptions(root, host, fixture));
    const installed = detectHost(host, location);
    assert.equal(installed.installed, true);
    assert.equal(installed.level, capabilityFor(host).level);
  });
}

/* ------------------------------------------------------------------ */
/* Install, idempotency and byte-exact uninstall, per host             */
/* ------------------------------------------------------------------ */

for (const host of ADAPTER_HOSTS) {
  test(`[${host}] install writes exactly the declared files, is idempotent and uninstalls byte-exactly`, (t) => {
    const root = sandbox(t);
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    const fixture = fixtureFor(host, home);
    seedHome(fixture);
    const seeded = treeState(home);
    const skills = writeSkillsSource(root);
    const nuxtHome = join(root, "nuxt-home");
    const options = baseOptions(root, host, fixture, { skillsSource: skills });

    const first = installAdapter(options);
    assert.equal(first.installed, true);
    assert.equal(first.alreadyInstalled, false);
    assert.equal(first.plan.host, host);

    const capability = capabilityFor(host);
    const expectedFiles = [fixture.instruction, fixture.mcp];
    if (capability.skills.supported) {
      for (const skillFile of SKILL_FILES) expectedFiles.push(join(fixture.skills, skillFile));
    }
    const homeState = treeState(home);
    const actualFiles = [...homeState.entries()]
      .filter(([, value]) => value.kind === "file")
      .map(([path]) => path);
    assert.deepEqual(
      actualFiles.sort(),
      expectedFiles.map((path) => posix(relative(home, path))).sort(),
    );
    if (!capability.skills.supported) {
      assert.equal(fixture.skills, null, "the host declares no skills directory");
      assert.equal(existsSync(join(home, ".config", "opencode", "skills")), false);
      assert.equal(existsSync(join(home, ".claude", "skills")), false);
    } else {
      for (const skillFile of SKILL_FILES) {
        assert.equal(
          readFileSync(join(fixture.skills, skillFile), "utf8"),
          readFileSync(join(skills, skillFile), "utf8"),
          "skill content is copied verbatim: " + skillFile,
        );
      }
    }

    // No other host's configuration is touched.
    for (const other of ADAPTER_HOSTS) {
      if (other === host) continue;
      const otherFixture = fixtureFor(other, home);
      assert.equal(existsSync(otherFixture.instruction), false, other + " instruction is untouched");
      assert.equal(existsSync(otherFixture.mcp), false, other + " MCP file is untouched");
    }

    // The instruction file keeps the user's bytes and gains one managed block.
    const instruction = readFileSync(fixture.instruction, "utf8");
    assert.ok(instruction.startsWith(fixture.instructionText), "user instructions are preserved");
    assert.equal(instruction.split("<!-- nuxt-skills:begin").length - 1, 1);
    assert.equal(instruction.split("<!-- nuxt-skills:end -->").length - 1, 1);

    // The MCP entry is merged next to the user's own server.
    const mcpText = readFileSync(fixture.mcp, "utf8");
    assert.match(mcpText, /nuxt-skills/);
    const adapter = hostAdapterFor(host);
    if (capability.mcp.format === "json") {
      const document = parseJsonc(mcpText).value;
      assert.deepEqual(
        mcpEntry(document, capability.mcp.keyPath),
        adapter.mcpServerJson,
        "the managed MCP entry is exactly the declared one",
      );
      assert.notEqual(userServerEntry(host, document), undefined, "the user MCP entry survives");
    } else {
      assert.match(mcpText, /\[mcp_servers\.nuxt-skills\]/);
      for (const line of adapter.mcpServerToml) {
        assert.ok(mcpText.includes(line), "the managed TOML body contains: " + line);
      }
      assert.match(mcpText, /\[mcp_servers\.user-server\]/);
      assert.match(mcpText, /model = "gpt-5"/);
      assert.match(mcpText, /# user config/);
    }

    // The manifest only points inside the host home, not at the state home.
    const manifest = JSON.parse(
      readFileSync(join(nuxtHome, "adapters", host, "manifest.json"), "utf8"),
    );
    assert.equal(manifest.host, host);
    assert.equal(manifest.schemaVersion, 1);
    assert.ok(manifest.files.some((file) => file.role === "instructions"));
    assert.ok(manifest.files.some((file) => file.role === "mcp"));
    if (capability.skills.supported) {
      assert.ok(manifest.files.some((file) => file.role === "skill"));
    }
    const portableHome = posix(home);
    for (const file of manifest.files) {
      assert.ok(
        file.path === portableHome || file.path.startsWith(portableHome + "/"),
        "manifest path is portable and inside the host home: " + file.path,
      );
      assert.ok(!file.path.includes("\\"), "manifest path is POSIX: " + file.path);
      if (!file.created) assert.notEqual(file.backup, null, "a replaced file keeps a backup");
    }

    // Idempotency: the second install changes no byte, mode or mtime.
    const homeAfterFirst = fingerprint(home);
    const stateAfterFirst = fingerprint(nuxtHome);
    const second = installAdapter(options);
    assert.equal(second.installed, false);
    assert.equal(second.alreadyInstalled, true);
    assert.equal(second.plan.upToDate, true);
    assert.deepEqual(fingerprint(home), homeAfterFirst, "the second install writes nothing");
    assert.deepEqual(
      fingerprint(nuxtHome),
      stateAfterFirst,
      "the second install leaves the state intact",
    );
    assert.equal(
      readFileSync(fixture.instruction, "utf8").split("<!-- nuxt-skills:begin").length - 1,
      1,
    );

    // Uninstall restores the seeded tree exactly and removes the adapter state.
    const removed = uninstallAdapter(options);
    assert.equal(removed.uninstalled, true);
    assert.deepEqual(treeState(home), seeded, "uninstall restores every original byte and mode");
    assert.equal(existsSync(join(nuxtHome, "adapters", host)), false, "the adapter state is removed");
  });
}

/* ------------------------------------------------------------------ */
/* Evidence ledger and demotion                                        */
/* ------------------------------------------------------------------ */

test("the verification ledger agrees with the capability matrix and never inflates a level", () => {
  assertVerificationMatrix();
  for (const host of ADAPTER_HOSTS) {
    assert.equal(HOST_VERIFICATION[host].host, host);
    assert.equal(
      HOST_VERIFICATION[host].level,
      capabilityFor(host).level,
      host + ": the level is declared once in the ledger and the matrix",
    );
  }
  assert.equal(HOST_VERIFICATION["claude-code"].level, "L2");
  assert.equal(HOST_VERIFICATION["claude-code"].evidenceKind, "host-mcp-handshake");
  for (const host of ["opencode", "codex", "gemini-cli"]) {
    assert.ok(["L0", "L1"].includes(HOST_VERIFICATION[host].level), host + " stays unverified");
    assert.equal(HOST_VERIFICATION[host].transcript, null);
    assert.equal(HOST_VERIFICATION[host].evidenceKind, "fixture-install");
  }

  // The public matrix is prose, so a machine check keeps its levels honest.
  const harnesses = join(REPO_ROOT, "docs", "public", "HARNESSES.md");
  if (existsSync(harnesses)) {
    const text = readFileSync(harnesses, "utf8");
    const start = text.indexOf("## 5. Host matrix");
    const end = text.indexOf("### 5.1", start);
    assert.ok(start >= 0 && end > start, "HARNESSES.md has the host matrix section");
    const section = text.slice(start, end);
    const labels = {
      "Claude Code": "claude-code",
      OpenCode: "opencode",
      "Codex CLI": "codex",
      "Gemini CLI": "gemini-cli",
    };
    for (const [label, hostId] of Object.entries(labels)) {
      const row = section.split("\n").find((line) => line.startsWith("| " + label + " |"));
      assert.ok(row, label + " row exists in HARNESSES.md");
      const cells = row.split("|").map((cell) => cell.trim());
      assert.equal(
        cells[5],
        HOST_VERIFICATION[hostId].level,
        label + ": HARNESSES.md cites the level in the ledger",
      );
    }
  }
});

test("an L2 claim without a transcript, version, command, date or environment is rejected", () => {
  const row = HOST_VERIFICATION["claude-code"];
  assert.doesNotThrow(() => assertHostVerification(row));
  for (const field of ["hostVersion", "command", "transcript", "date", "environment"]) {
    const inflated = { ...row, [field]: null };
    assert.throws(
      () => assertHostVerification(inflated),
      (error) => error instanceof HostVerificationError && error.message.includes(field),
      field + " is required at L2",
    );
  }
  // An L2 handshake transcript can never be relabelled as L3.
  assert.throws(
    () => assertHostVerification({ ...row, level: "L3" }),
    (error) => error instanceof HostVerificationError && error.message.includes("end-to-end"),
  );
  // L1 is still honest with no transcript: demotion never needs evidence.
  assert.doesNotThrow(() => assertHostVerification({ ...row, level: "L1", transcript: null }));
});

test("a host upgrade that breaks the handshake demotes the row to L1 and opens RISK-009", () => {
  const row = HOST_VERIFICATION["claude-code"];
  const healthy = demoteOnHostUpgrade(row, {
    observedHostVersion: row.hostVersion,
    handshakeOk: true,
  });
  assert.equal(healthy.demoted, false);
  assert.equal(healthy.risk, null);
  assert.equal(healthy.row.level, "L2");

  const broken = demoteOnHostUpgrade(row, { observedHostVersion: "9.9.9", handshakeOk: false });
  assert.equal(broken.demoted, true);
  assert.equal(broken.row.level, "L1");
  assert.match(broken.row.note, /Demoted from L2/);
  assert.equal(broken.risk.id, "RISK-009");
  assert.equal(broken.risk.host, "claude-code");
  assert.equal(broken.risk.previousLevel, "L2");
  assert.equal(broken.risk.newLevel, "L1");
  assert.equal(broken.risk.evidenceHostVersion, row.hostVersion);
  assert.equal(broken.risk.observedHostVersion, "9.9.9");
  assert.doesNotThrow(() => assertHostVerification(broken.row));

  // Re-promotion without a fresh transcript is refused.
  assert.throws(
    () => assertHostVerification({ ...broken.row, level: "L2", transcript: null }),
    HostVerificationError,
  );

  // L0/L1 rows have nothing to demote.
  const low = demoteOnHostUpgrade(HOST_VERIFICATION.opencode, {
    observedHostVersion: "9.9.9",
    handshakeOk: false,
  });
  assert.equal(low.demoted, false);
  assert.equal(low.risk, null);
  assert.equal(low.row, HOST_VERIFICATION.opencode);
});

test("a host version mismatch cannot keep L2: it demotes to L1 and opens RISK-009", () => {
  const row = HOST_VERIFICATION["claude-code"];
  const mismatch = checkHostEvidence(row, { observedHostVersion: "9.9.9", handshakeOk: true });
  assert.equal(mismatch.demoted, true);
  assert.equal(mismatch.row.level, "L1");
  assert.equal(mismatch.risk.id, "RISK-009");
  assert.equal(mismatch.risk.host, "claude-code");
  assert.equal(mismatch.risk.evidenceHostVersion, row.hostVersion);
  assert.equal(mismatch.risk.observedHostVersion, "9.9.9");
  assert.match(mismatch.risk.reason, /9\.9\.9/);
  assert.doesNotThrow(() => assertHostVerification(mismatch.row));

  // The raw demotion rule, fed the unusable handshake, produces the same
  // L1 row and RISK entry: the version mismatch is wired to it, not invented.
  const expected = demoteOnHostUpgrade(row, { observedHostVersion: "9.9.9", handshakeOk: false });
  assert.equal(mismatch.row.level, expected.row.level);
  assert.equal(mismatch.risk.id, expected.risk.id);
  assert.equal(mismatch.risk.previousLevel, expected.risk.previousLevel);

  // A matching version keeps L2 only while the handshake works.
  assert.equal(
    checkHostEvidence(row, { observedHostVersion: row.hostVersion, handshakeOk: true }).demoted,
    false,
  );
  assert.equal(
    checkHostEvidence(row, { observedHostVersion: row.hostVersion, handshakeOk: false }).demoted,
    true,
  );

  // L0/L1 rows have nothing to demote, even on a version mismatch.
  const low = checkHostEvidence(HOST_VERIFICATION.opencode, {
    observedHostVersion: "9.9.9",
    handshakeOk: false,
  });
  assert.equal(low.demoted, false);
  assert.equal(low.risk, null);
});

test("host version output is parsed to its SemVer token or rejected", () => {
  assert.equal(parseHostVersion("2.1.337 (Claude Code)"), "2.1.337");
  assert.equal(parseHostVersion("claude 2.1.337"), "2.1.337");
  assert.equal(parseHostVersion("claude v2.1.337"), "2.1.337");
  assert.equal(parseHostVersion("0.167.2"), "0.167.2");
  assert.equal(parseHostVersion("2.2.0-beta.1"), "2.2.0-beta.1");
  assert.equal(parseHostVersion("not installed"), null);
});

/* ------------------------------------------------------------------ */
/* Real host handshake (L2)                                            */
/* ------------------------------------------------------------------ */

/** The MCP shim: runs the real CLI server and records the JSON-RPC lines. */
function shimSource() {
  return `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";

const child = spawn(process.execPath, [${JSON.stringify(CLI_MAIN)}, "mcp"], {
  cwd: ${JSON.stringify(REPO_ROOT)},
  stdio: ["pipe", "pipe", "inherit"],
});
const log = process.env.NUXT_SKILLS_TRANSCRIPT;
const record = (direction, line) => {
  if (log && line.trim() !== "") appendFileSync(log, JSON.stringify({ direction, line }) + "\\n");
};
let input = "";
let output = "";
process.stdin.on("data", (chunk) => {
  input += chunk.toString("utf8");
  let index;
  while ((index = input.indexOf("\\n")) >= 0) {
    const line = input.slice(0, index);
    input = input.slice(index + 1);
    record("client->server", line);
    child.stdin.write(line + "\\n");
  }
});
process.stdin.on("end", () => {
  if (input !== "") {
    record("client->server", input);
    child.stdin.write(input);
  }
  child.stdin.end();
});
child.stdout.on("data", (chunk) => {
  output += chunk.toString("utf8");
  let index;
  while ((index = output.indexOf("\\n")) >= 0) {
    const line = output.slice(0, index);
    output = output.slice(index + 1);
    record("server->client", line);
    process.stdout.write(line + "\\n");
  }
});
child.on("exit", (code) => {
  if (output !== "") {
    record("server->client", output);
    process.stdout.write(output);
  }
  process.exit(code ?? 0);
});
`;
}

/** Environment-variable prefixes owned by the four host integrations. */
const HOST_ENV_PREFIXES = ["CLAUDE", "CODEX", "GEMINI", "OPENCODE"];
/** Known config-locating variables, removed even when the value is relative. */
const HOST_CONFIG_ENV_VARS = [
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "GEMINI_CONFIG_DIR",
  "GEMINI_CLI_HOME",
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_DIR",
];

function pathLikeEnvValue(value) {
  return (
    typeof value === "string" &&
    (value.startsWith("/") || value.startsWith("~") || value.includes("/"))
  );
}

function resolvedEnvPath(value) {
  return resolve(value.startsWith("~") ? join(homedir(), value.slice(1)) : value);
}

function isInside(root, target) {
  const inside = relative(resolve(root), resolve(target));
  return inside === "" || (!inside.startsWith("..") && !isAbsolute(inside));
}

/**
 * Inherited host variables that would point a host at configuration outside
 * the fixture. Only absolute/~/path-like values count: API keys and flags are
 * not paths and are left alone.
 */
function escapedHostEnv(env, home) {
  const escaped = [];
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== "string" || value === "") continue;
    if (!HOST_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
    if (!pathLikeEnvValue(value)) continue;
    const target = resolvedEnvPath(value);
    if (!isInside(home, target)) escaped.push({ name, value: target });
  }
  return escaped;
}

/** Copy of the process environment without host variables that escape the fixture. */
function isolatedEnvironment(home, configHome, extra = {}) {
  const env = { ...process.env };
  for (const name of HOST_CONFIG_ENV_VARS) delete env[name];
  for (const [name, value] of Object.entries(env)) {
    if (!HOST_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
    if (pathLikeEnvValue(value)) delete env[name];
  }
  return {
    ...env,
    HOME: home,
    XDG_CONFIG_HOME: configHome,
    XDG_CACHE_HOME: join(home, "..", "cache"),
    XDG_DATA_HOME: join(home, "..", "data"),
    XDG_STATE_HOME: join(home, "..", "state"),
    ...extra,
  };
}

/** Reject any environment that lets a host read or write outside the fixture. */
function assertIsolatedEnvironment(env, home) {
  for (const name of ["HOME", "XDG_CONFIG_HOME"]) {
    assert.ok(
      typeof env[name] === "string" && isInside(home, env[name]),
      name + " points inside the fixture home",
    );
  }
  assert.deepEqual(
    escapedHostEnv(env, home),
    [],
    "no inherited host config variable escapes the fixture home",
  );
}

function isolatedHostEnv(home, configHome, extra = {}) {
  const env = isolatedEnvironment(home, configHome, extra);
  assertIsolatedEnvironment(env, home);
  return env;
}

/** The host must never run against the real home or outside the sandbox. */
function assertIsolatedHome(home, root) {
  assert.notEqual(resolve(home), resolve(homedir()), "the host never runs against the real home");
  const inside = relative(resolve(root), resolve(home));
  assert.ok(
    inside !== "" && !inside.startsWith("..") && !isAbsolute(inside),
    "the host home is inside the sandbox",
  );
}

/** Bounded fingerprint of the real host configuration documents (read-only). */
function realConfigFingerprint() {
  const home = homedir();
  const files = [
    join(home, ".claude.json"),
    join(home, ".claude", "settings.json"),
    join(home, ".claude", "settings.local.json"),
    join(home, ".claude", "CLAUDE.md"),
    join(home, ".codex", "config.toml"),
    join(home, ".codex", "AGENTS.md"),
    join(home, ".gemini", "settings.json"),
    join(home, ".gemini", "GEMINI.md"),
    join(home, ".config", "opencode", "opencode.json"),
    join(home, ".config", "opencode", "opencode.jsonc"),
    join(home, ".config", "opencode", "AGENTS.md"),
  ].map((path) => {
    try {
      const stats = lstatSync(path, { bigint: true });
      if (!stats.isFile()) return { path, kind: "other" };
      return {
        path,
        kind: "file",
        size: stats.size.toString(),
        mtimeNs: stats.mtimeNs.toString(),
        sha256: sha256(readFileSync(path)),
      };
    } catch {
      return { path, kind: "missing" };
    }
  });
  const directories = [
    join(home, ".claude"),
    join(home, ".claude", "backups"),
    join(home, ".codex"),
    join(home, ".gemini"),
    join(home, ".config", "opencode"),
  ].map((path) => {
    try {
      return { path, entries: readdirSync(path).sort() };
    } catch {
      return { path, entries: [] };
    }
  });
  return { files, directories };
}

/** Install Claude Code in a sandbox fixture; null when the binary is absent. */
function prepareClaudeHost(t, root) {
  const home = join(root, "home");
  const configHome = join(home, ".config");
  const bin = join(root, "bin");
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  assertIsolatedHome(home, root);

  const version = spawnSync("claude", ["--version"], {
    env: isolatedHostEnv(home, configHome),
    encoding: "utf8",
    timeout: 60000,
  });
  if (version.error || version.status !== 0) return null;
  const versionOutput = version.stdout.trim();
  t.diagnostic("claude version: " + versionOutput);

  const fixture = fixtureFor("claude-code", home);
  installAdapter(baseOptions(root, "claude-code", fixture));

  // Trust the sandbox project so the host health-checks user-scope stdio servers.
  const claudeJsonPath = join(home, ".claude.json");
  const claudeJson = JSON.parse(readFileSync(claudeJsonPath, "utf8"));
  claudeJson.projects = claudeJson.projects ?? {};
  claudeJson.projects[REPO_ROOT] = {
    ...(claudeJson.projects[REPO_ROOT] ?? {}),
    hasTrustDialogAccepted: true,
  };
  writeFileSync(claudeJsonPath, JSON.stringify(claudeJson, null, 2) + "\n");

  const shim = join(bin, "nuxt-skills");
  writeFileSync(shim, shimSource());
  chmodSync(shim, 0o755);

  return {
    home,
    configHome,
    bin,
    claudeJsonPath,
    transcriptPath: join(root, "transcript.jsonl"),
    versionOutput,
  };
}

test("[claude-code] real host loads the installed MCP config and completes initialize + tools/list (L2)", (t) => {
  if (process.platform === "win32") return t.skip("the MCP shim is a POSIX executable script");
  if (!existsSync(CLI_MAIN)) return t.skip("packages/cli/dist/main.js is not built");

  const root = sandbox(t, "nuxt-skills-host-l2-");
  const prepared = prepareClaudeHost(t, root);
  if (prepared === null) return t.skip("the claude binary is not installed in this environment");
  const { home, configHome, bin, claudeJsonPath, transcriptPath, versionOutput } = prepared;

  // L2 evidence names one host version. A different binary cannot inherit the
  // recorded transcript: it is demoted exactly like a broken handshake and the
  // test fails with the RISK-009 entry, never a silent green.
  const ledger = HOST_VERIFICATION["claude-code"];
  const observedVersion = parseHostVersion(versionOutput);
  assert.ok(observedVersion, "the host reports a parseable version: " + versionOutput);
  const preflight = checkHostEvidence(ledger, {
    observedHostVersion: observedVersion,
    handshakeOk: true,
  });
  if (preflight.demoted) {
    assert.equal(preflight.row.level, "L1");
    assert.equal(preflight.risk.id, "RISK-009");
    assert.fail(
      "host version mismatch: ledger " +
        ledger.hostVersion +
        ", observed " +
        observedVersion +
        ". Demote HARNESSES.md to L1 and open " +
        preflight.risk.id +
        ": " +
        preflight.risk.reason +
        " " +
        preflight.risk.action,
    );
  }

  const realBefore = realConfigFingerprint();
  const run = spawnSync("claude", ["mcp", "list"], {
    cwd: REPO_ROOT,
    env: isolatedHostEnv(home, configHome, {
      PATH: bin + ":" + (process.env.PATH ?? ""),
      NUXT_SKILLS_TRANSCRIPT: transcriptPath,
    }),
    encoding: "utf8",
    timeout: 180000,
  });
  const realAfter = realConfigFingerprint();

  assert.deepEqual(realAfter, realBefore, "the real host configuration is never written");
  assert.equal(run.error, undefined, "the host ran: " + String(run.error));
  const handshakeOk = run.status === 0 && /Connected/.test(run.stdout);
  if (!handshakeOk) {
    const demotion = checkHostEvidence(ledger, {
      observedHostVersion: observedVersion,
      handshakeOk: false,
    });
    assert.equal(demotion.demoted, true);
    assert.equal(demotion.row.level, "L1");
    assert.equal(demotion.risk.id, "RISK-009");
    assert.fail(
      "the L2 handshake failed for host " +
        observedVersion +
        "; demote HARNESSES.md to L1 and open " +
        demotion.risk.id +
        ": " +
        demotion.risk.reason +
        "\n" +
        run.stdout +
        "\n" +
        run.stderr,
    );
  }
  assert.equal(run.status, 0, "claude mcp list exits 0:\n" + run.stdout + "\n" + run.stderr);
  assert.match(run.stdout, /nuxt-skills/);
  assert.match(run.stdout, /Connected/);

  assert.ok(existsSync(transcriptPath), "the shim recorded the handshake");
  const recorded = readFileSync(transcriptPath, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
  const client = recorded
    .filter((entry) => entry.direction === "client->server")
    .map((entry) => JSON.parse(entry.line));
  const server = recorded
    .filter((entry) => entry.direction === "server->client")
    .map((entry) => JSON.parse(entry.line));

  const initialize = client.find((message) => message.method === "initialize");
  assert.ok(initialize, "the host sends initialize");
  assert.equal(initialize.params.clientInfo.name, "claude-code");
  const initializeResult = server.find((message) => message.id === initialize.id && message.result);
  assert.ok(initializeResult, "the server answers initialize");
  assert.equal(initializeResult.result.serverInfo.name, "nuxt-skills");
  assert.equal(
    initializeResult.result.protocolVersion,
    "2025-11-25",
    "the server negotiates the 2025-11-25 revision",
  );

  assert.ok(client.some((message) => message.method === "notifications/initialized"));
  const toolsList = client.find((message) => message.method === "tools/list");
  assert.ok(toolsList, "the host sends tools/list");
  const toolsResult = server.find((message) => message.id === toolsList.id && message.result);
  assert.ok(toolsResult, "the server answers tools/list");
  assert.deepEqual(
    toolsResult.result.tools.map((tool) => tool.name).sort(),
    [...MCP_TOOL_NAMES].sort(),
  );
  for (const tool of toolsResult.result.tools) {
    assert.equal(tool.annotations.readOnlyHint, true, tool.name + " is read-only");
  }

  // The installed configuration is what the host loaded: the shim only runs
  // because ~/.claude.json in the fixture names `nuxt-skills mcp`.
  const installed = JSON.parse(readFileSync(claudeJsonPath, "utf8"));
  assert.deepEqual(installed.mcpServers["nuxt-skills"], {
    type: "stdio",
    command: "nuxt-skills",
    args: ["mcp"],
  });
  t.diagnostic("transcript: " + transcriptPath);
});

test("[claude-code] an inherited CLAUDE_CONFIG_DIR never redirects the host or receives a write", (t) => {
  if (process.platform === "win32") return t.skip("the MCP shim is a POSIX executable script");
  if (!existsSync(CLI_MAIN)) return t.skip("packages/cli/dist/main.js is not built");

  const root = sandbox(t, "nuxt-skills-host-env-");
  const hostile = join(root, "alt-claude");
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = hostile;
  t.after(() => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
  });

  const prepared = prepareClaudeHost(t, root);
  if (prepared === null) return t.skip("the claude binary is not installed in this environment");
  const { home, configHome, bin, transcriptPath } = prepared;

  const env = isolatedHostEnv(home, configHome, {
    PATH: bin + ":" + (process.env.PATH ?? ""),
    NUXT_SKILLS_TRANSCRIPT: transcriptPath,
  });
  assert.equal(env.CLAUDE_CONFIG_DIR, undefined, "the inherited CLAUDE_CONFIG_DIR is stripped");
  // The guard, not only the stripping, rejects a hostile environment.
  assert.throws(
    () => assertIsolatedEnvironment({ ...env, CLAUDE_CONFIG_DIR: hostile }, home),
    /host config variable/,
  );
  for (const name of HOST_CONFIG_ENV_VARS) {
    assert.throws(
      () => assertIsolatedEnvironment({ ...env, [name]: hostile }, home),
      /host config variable/,
      name + " is rejected when it points outside the fixture",
    );
  }

  const run = spawnSync("claude", ["mcp", "list"], {
    cwd: REPO_ROOT,
    env,
    encoding: "utf8",
    timeout: 180000,
  });
  assert.equal(run.status, 0, "claude mcp list exits 0:\n" + run.stdout + "\n" + run.stderr);
  assert.match(run.stdout, /Connected/);
  assert.equal(existsSync(hostile), false, "the inherited directory is never created or written");
});
