/**
 * Functional tests of @nuxt-skills/adapters against the built JS.
 *
 * Every test uses a real temporary home and the real filesystem: detection is
 * fingerprinted to prove it never writes, installs are compared byte by byte,
 * and uninstall is proved to restore the original file exactly.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import {
  ADAPTER_HOSTS,
  CAPABILITY_LEVELS,
  capabilityFor,
  detectHosts,
  installAdapter,
  mergeInstructionBlock,
  mergeJsonMcp,
  mergeTomlMcp,
  parseJsonc,
  planAdapterInstall,
  planAdapterUninstall,
  renderInstructionBlock,
  uninstallAdapter,
  MAX_HOST_FILE_BYTES,
} from "../dist/index.js";

function sandbox(t, prefix = "nuxt-skills-adapters-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeHome(root) {
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  return home;
}

function baseOptions(root, overrides = {}) {
  return {
    host: "opencode",
    location: { home: join(root, "home") },
    nuxtHome: join(root, "nuxt-home"),
    toolVersion: "0.0.0",
    ...overrides,
  };
}

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Every entry below `root` with its kind, mode, nanosecond mtime and hash. */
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
        path: relative(root, full).split(sep).join("/"),
        kind,
        mode: Number(stats.mode),
        mtimeNs: stats.mtimeNs.toString(),
      };
      if (kind === "file") {
        record.sha256 = createHash("sha256").update(readFileSync(full)).digest("hex");
      }
      entries.push(record);
      if (kind === "directory") walk(full);
    }
  };
  if (existsSync(root)) walk(root);
  return entries;
}

/** Apply one single-hunk unified diff (as produced by this package). */
function applyDiff(diff, before) {
  const beforeLines = before === "" ? [] : before.split("\n");
  if (before.endsWith("\n")) beforeLines.pop();
  const diffLines = diff.replace(/\n$/, "").split("\n");
  const headerIndex = diffLines.findIndex((line) => line.startsWith("@@"));
  assert.ok(headerIndex >= 0, "the diff has a hunk header");
  const match = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(diffLines[headerIndex]);
  assert.ok(match, `hunk header is well formed: ${diffLines[headerIndex]}`);
  const oldStart = Number(match[1]) - 1;
  const output = beforeLines.slice(0, oldStart);
  let oldIndex = oldStart;
  for (const line of diffLines.slice(headerIndex + 1)) {
    assert.notEqual(line, "\\ No newline at end of file", "this applier expects newline-terminated text");
    const marker = line[0];
    const content = line.slice(1);
    if (marker === " ") {
      assert.equal(beforeLines[oldIndex], content, "context line matches the original");
      output.push(content);
      oldIndex += 1;
    } else if (marker === "-") {
      assert.equal(beforeLines[oldIndex], content, "removed line matches the original");
      oldIndex += 1;
    } else {
      assert.equal(marker, "+");
      output.push(content);
    }
  }
  while (oldIndex < beforeLines.length) {
    output.push(beforeLines[oldIndex]);
    oldIndex += 1;
  }
  return output.join("\n") + "\n";
}

function assertJsonSafe(value, path = "$") {
  if (value === null) return;
  const type = typeof value;
  if (type === "string" || type === "boolean") return;
  if (type === "number") {
    assert.ok(Number.isFinite(value), `${path} is a finite number`);
    return;
  }
  assert.equal(type, "object", `${path} is a JSON value, not ${type}`);
  assert.ok(!ArrayBuffer.isView(value), `${path} is not a buffer`);
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertJsonSafe(item, `${path}[${index}]`));
    return;
  }
  assert.equal(Object.getPrototypeOf(value), Object.prototype, `${path} is a plain object`);
  for (const [key, item] of Object.entries(value)) assertJsonSafe(item, `${path}.${key}`);
}

function readTree(root) {
  const files = [];
  const walk = (directory) => {
    for (const name of readdirSync(directory).sort()) {
      const full = join(directory, name);
      const stats = lstatSync(full);
      if (stats.isDirectory()) walk(full);
      else if (stats.isFile()) files.push({ path: full, text: readFileSync(full, "utf8") });
    }
  };
  if (existsSync(root)) walk(root);
  return files;
}

function writeSkillsSource(root, label = "skills") {
  const source = join(root, label);
  mkdirSync(join(source, "nuxt-routing", "references"), { recursive: true });
  writeFileSync(join(source, "nuxt-routing", "SKILL.md"), "# Nuxt routing\n\nOwns routing.\n");
  writeFileSync(join(source, "nuxt-routing", "references", "pages.md"), "# Pages\n");
  mkdirSync(join(source, "nuxt-data"), { recursive: true });
  writeFileSync(join(source, "nuxt-data", "SKILL.md"), "# Nuxt data\n");
  return source;
}

/* ------------------------------------------------------------------ */
/* Capability matrix                                                   */
/* ------------------------------------------------------------------ */

test("the capability matrix is complete, frozen and honest about levels", () => {
  assert.deepEqual([...ADAPTER_HOSTS], ["opencode", "claude-code", "codex", "gemini-cli"]);
  for (const host of ADAPTER_HOSTS) {
    const capability = capabilityFor(host);
    assert.equal(capability.host, host);
    assert.ok(CAPABILITY_LEVELS.includes(capability.level), `${host} level`);
    assert.ok(Object.isFrozen(capability), `${host} is frozen`);
    assert.ok(capability.supports.includes("instructions"));
    assert.ok(capability.supports.includes("mcp"));
    assert.ok(capability.mcp.keyPath.length >= 2);
    assert.ok(["json", "toml"].includes(capability.mcp.format));
    assert.equal(capability.skills.supported, capability.skills.path !== null);
    assert.equal(capability.skills.supported, capability.supports.includes("skills"));
    assert.ok(capability.detectionPaths.length > 0);
  }
  assert.equal(capabilityFor("opencode").level, "L1");
  assert.equal(capabilityFor("claude-code").level, "L1");
  assert.equal(capabilityFor("codex").level, "L0");
  assert.equal(capabilityFor("gemini-cli").level, "L0");
  assert.equal(capabilityFor("codex").skills.supported, false);
  assert.equal(capabilityFor("gemini-cli").skills.supported, false);
});

/* ------------------------------------------------------------------ */
/* Detection                                                           */
/* ------------------------------------------------------------------ */

test("detection is read-only: bytes, modes and nanosecond mtimes are identical", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  mkdirSync(join(home, ".config", "opencode"), { recursive: true });
  writeFileSync(join(home, ".config", "opencode", "opencode.json"), "{\n  \"theme\": \"dark\"\n}\n");
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", "CLAUDE.md"), "# mine\n");
  const nuxtHome = join(root, "nuxt-home");
  mkdirSync(nuxtHome, { recursive: true });
  const before = [...fingerprint(home), ...fingerprint(nuxtHome)];
  const detections = detectHosts({ home });
  const after = [...fingerprint(home), ...fingerprint(nuxtHome)];
  assert.deepEqual(after, before, "detection must not write anything");
  assert.equal(detections.length, 4);
  assert.equal(detections.find((entry) => entry.host === "opencode").detected, true);
  assert.equal(detections.find((entry) => entry.host === "claude-code").detected, true);
  assert.equal(detections.find((entry) => entry.host === "codex").detected, false);
  assert.equal(detections.find((entry) => entry.host === "gemini-cli").detected, false);
});

test("detection reports missing hosts without creating their paths", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  const detections = detectHosts({ home });
  assert.deepEqual(detections.map((entry) => entry.detected), [false, false, false, false]);
  assert.deepEqual(readdirSync(home), [], "no host directory is created");
});

test("detection recognises the managed content as installed", (t) => {
  const root = sandbox(t);
  makeHome(root);
  const options = baseOptions(root);
  installAdapter(options);
  const detection = detectHosts({ home: options.location.home }).find((entry) => entry.host === "opencode");
  assert.equal(detection.detected, true);
  assert.equal(detection.installed, true);
});

/* ------------------------------------------------------------------ */
/* Plan                                                                */
/* ------------------------------------------------------------------ */

test("the plan lists every path, carries exact diffs and never writes", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  mkdirSync(join(home, ".config", "opencode"), { recursive: true });
  writeFileSync(join(home, ".config", "opencode", "AGENTS.md"), "# instructions\n");
  const skills = writeSkillsSource(root);
  const options = baseOptions(root, { skillsSource: skills });
  const before = fingerprint(home);
  const plan = planAdapterInstall(options);
  assert.deepEqual(fingerprint(home), before, "planning must not write");

  const paths = plan.files.map((file) => file.path);
  assert.ok(paths.includes(join(home, ".config", "opencode", "AGENTS.md").split(sep).join("/")));
  assert.ok(paths.includes(join(home, ".config", "opencode", "opencode.json").split(sep).join("/")));
  assert.ok(paths.some((path) => path.endsWith("/nuxt-routing/SKILL.md")));
  assert.ok(paths.some((path) => path.includes("/adapters/opencode/manifest.json")));
  assert.ok(plan.files.filter((file) => file.role === "backup").length >= 1);
  for (const file of plan.files) {
    assert.ok(file.path.startsWith("/"), `${file.path} is absolute`);
    assert.ok(!file.path.includes("\\"), `${file.path} is POSIX`);
  }
  const instruction = plan.files.find((file) => file.role === "instructions");
  assert.equal(instruction.action, "update");
  assert.match(instruction.diff, /^--- /);
  assert.match(instruction.diff, /\+<!-- nuxt-skills:begin/);
  assert.equal(plan.upToDate, false);
  assert.equal(plan.blocked, false);
  assert.equal(plan.skills.status, "planned");
  assert.equal(plan.skills.files, 3);
});

test("the planned diff is exact: applying it yields the installed bytes", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  mkdirSync(join(home, ".config", "opencode"), { recursive: true });
  const original = "# Title\n\nbody line\n\nlast\n";
  writeFileSync(join(home, ".config", "opencode", "AGENTS.md"), original);
  const options = baseOptions(root);
  const plan = planAdapterInstall(options);
  const instruction = plan.files.find((file) => file.role === "instructions");
  installAdapter(options);
  const installed = readFileSync(join(home, ".config", "opencode", "AGENTS.md"), "utf8");
  assert.equal(applyDiff(instruction.diff, original), installed);
  assert.equal(instruction.afterSha256, sha256(installed));
  assert.equal(instruction.beforeSha256, sha256(original));
});

/* ------------------------------------------------------------------ */
/* Idempotency and uninstall                                           */
/* ------------------------------------------------------------------ */

test("installing twice changes nothing and never duplicates an entry", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  const options = baseOptions(root);
  const first = installAdapter(options);
  assert.equal(first.installed, true);
  const afterFirst = fingerprint(home);
  const second = installAdapter(options);
  assert.equal(second.installed, false);
  assert.equal(second.alreadyInstalled, true);
  assert.deepEqual(fingerprint(home), afterFirst, "the second install writes nothing");
  const instruction = readFileSync(join(home, ".config", "opencode", "AGENTS.md"), "utf8");
  assert.equal(instruction.split("<!-- nuxt-skills:begin").length - 1, 1);
  assert.equal(instruction.split("<!-- nuxt-skills:end -->").length - 1, 1);
  const mcp = readFileSync(join(home, ".config", "opencode", "opencode.json"), "utf8");
  assert.equal(mcp.split("\"nuxt-skills\":").length - 1, 1);
});

test("uninstall restores the original bytes exactly (BOM, CRLF, JSONC, no final newline)", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  mkdirSync(join(home, ".config", "opencode"), { recursive: true });
  const instructionBytes = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from("# Instrucciones\r\n\r\nlínea con acentos\r\nno final newline", "utf8"),
  ]);
  const mcpText = "{\n  // user comment\n  \"theme\": \"dark\",\n  \"nested\": { \"a\": 1 }\n}";
  writeFileSync(join(home, ".config", "opencode", "AGENTS.md"), instructionBytes);
  writeFileSync(join(home, ".config", "opencode", "opencode.json"), mcpText);
  const instructionMode = statSync(join(home, ".config", "opencode", "AGENTS.md")).mode & 0o777;
  const options = baseOptions(root);
  installAdapter(options);
  assert.notDeepEqual(readFileSync(join(home, ".config", "opencode", "AGENTS.md")), instructionBytes);
  const result = uninstallAdapter(options);
  assert.equal(result.uninstalled, true);
  assert.deepEqual(readFileSync(join(home, ".config", "opencode", "AGENTS.md")), instructionBytes);
  assert.equal(readFileSync(join(home, ".config", "opencode", "opencode.json"), "utf8"), mcpText);
  assert.equal(statSync(join(home, ".config", "opencode", "AGENTS.md")).mode & 0o777, instructionMode);
});

test("uninstall without a manifest is a not-found error", (t) => {
  const root = sandbox(t);
  makeHome(root);
  assert.throws(
    () => uninstallAdapter(baseOptions(root)),
    (error) => error.code === "ADAPTER_NOT_INSTALLED",
  );
  assert.throws(
    () => planAdapterUninstall(baseOptions(root)),
    (error) => error.code === "ADAPTER_NOT_INSTALLED",
  );
});

test("uninstall refuses a file that changed after the install", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  const options = baseOptions(root);
  installAdapter(options);
  const instruction = join(home, ".config", "opencode", "AGENTS.md");
  writeFileSync(instruction, `${readFileSync(instruction, "utf8")}user edit\n`);
  assert.throws(
    () => uninstallAdapter(options),
    (error) => error.code === "ADAPTER_UNINSTALL_DRIFTED",
  );
});

/* ------------------------------------------------------------------ */
/* Collisions and force                                                */
/* ------------------------------------------------------------------ */

test("an unmanaged MCP entry is refused without force and replaced with force", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  mkdirSync(join(home, ".config", "opencode"), { recursive: true });
  const mcpPath = join(home, ".config", "opencode", "opencode.json");
  const original = "{\n  \"mcp\": {\n    \"nuxt-skills\": { \"command\": \"something-else\" }\n  }\n}\n";
  writeFileSync(mcpPath, original);
  const options = baseOptions(root);
  const plan = planAdapterInstall(options);
  assert.ok(plan.collisions.some((collision) => collision.kind === "mcp-entry" && collision.forceable));
  assert.equal(plan.requiresForce, true);
  assert.throws(
    () => installAdapter(options),
    (error) => error.code === "ADAPTER_UNMANAGED_COLLISION",
  );
  assert.equal(readFileSync(mcpPath, "utf8"), original, "a refused install writes nothing");
  installAdapter({ ...options, force: true });
  const installed = readFileSync(mcpPath, "utf8");
  assert.match(installed, /nuxt-skills/);
  assert.doesNotMatch(installed, /something-else/);
  uninstallAdapter(options);
  assert.equal(readFileSync(mcpPath, "utf8"), original, "force still keeps the original backup");
});

test("an unmanaged instruction marker is refused without force and repaired with force", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  mkdirSync(join(home, ".config", "opencode"), { recursive: true });
  const instruction = join(home, ".config", "opencode", "AGENTS.md");
  const original = "# mine\n\n<!-- nuxt-skills:begin v=1 tool=0.0.0 host=opencode hash=sha256:0000000000000000000000000000000000000000000000000000000000000000 -->\nstray\n";
  writeFileSync(instruction, original);
  const options = baseOptions(root);
  assert.throws(
    () => installAdapter(options),
    (error) => error.code === "ADAPTER_UNMANAGED_COLLISION",
  );
  installAdapter({ ...options, force: true });
  const installed = readFileSync(instruction, "utf8");
  assert.equal(installed.split("<!-- nuxt-skills:begin").length - 1, 1);
  assert.equal(installed.split("<!-- nuxt-skills:end -->").length - 1, 1);
  uninstallAdapter(options);
  assert.equal(readFileSync(instruction, "utf8"), original);
});

test("a conflicting Codex TOML table is refused and replaced with force", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  mkdirSync(join(home, ".codex"), { recursive: true });
  const config = join(home, ".codex", "config.toml");
  const original = "model = \"gpt\"\n\n[mcp_servers.nuxt-skills]\ncommand = \"other\"\n";
  writeFileSync(config, original);
  const options = baseOptions(root, { host: "codex" });
  assert.throws(
    () => installAdapter(options),
    (error) => error.code === "ADAPTER_UNMANAGED_COLLISION",
  );
  installAdapter({ ...options, force: true });
  const installed = readFileSync(config, "utf8");
  assert.match(installed, /\[mcp_servers\.nuxt-skills\]/);
  assert.match(installed, /command = "nuxt-skills"/);
  assert.doesNotMatch(installed, /command = "other"/);
  assert.match(installed, /model = "gpt"/, "unrelated TOML is preserved");
  uninstallAdapter(options);
  assert.equal(readFileSync(config, "utf8"), original);
});

test("dotted TOML declarations are refused even with force", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  mkdirSync(join(home, ".codex"), { recursive: true });
  const config = join(home, ".codex", "config.toml");
  const original = "mcp_servers.nuxt-skills.command = \"other\"\n";
  writeFileSync(config, original);
  const options = baseOptions(root, { host: "codex", force: true });
  assert.throws(
    () => installAdapter(options),
    (error) => error.code === "ADAPTER_UNMANAGED_COLLISION",
  );
  assert.equal(readFileSync(config, "utf8"), original);
});

/* ------------------------------------------------------------------ */
/* Skills                                                              */
/* ------------------------------------------------------------------ */

test("skills are copied per host directory and removed on uninstall", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  const skills = writeSkillsSource(root);
  const options = baseOptions(root, { host: "claude-code", skillsSource: skills });
  installAdapter(options);
  const skillsDir = join(home, ".claude", "skills");
  assert.equal(readFileSync(join(skillsDir, "nuxt-routing", "SKILL.md"), "utf8"), "# Nuxt routing\n\nOwns routing.\n");
  assert.ok(existsSync(join(skillsDir, "nuxt-routing", "references", "pages.md")));
  const detection = detectHosts({ home }).find((entry) => entry.host === "claude-code");
  assert.equal(detection.installed, true);
  uninstallAdapter(options);
  assert.equal(existsSync(skillsDir), false, "created skill directories are pruned");
});

test("a host without a verified skills surface reports it as unsupported", (t) => {
  const root = sandbox(t);
  makeHome(root);
  const skills = writeSkillsSource(root);
  const options = baseOptions(root, { host: "codex", skillsSource: skills });
  const plan = planAdapterInstall(options);
  assert.equal(plan.skills.status, "unsupported");
  assert.match(plan.skills.reason, /No Agent Skills directory/);
  assert.equal(plan.files.filter((file) => file.role === "skill").length, 0);
});

test("without a skills source the surface is reported as skipped", (t) => {
  const root = sandbox(t);
  makeHome(root);
  const plan = planAdapterInstall(baseOptions(root));
  assert.equal(plan.skills.status, "skipped");
  assert.match(plan.skills.reason, /no skills source/);
});

test("the skills source rejects symlinks and special entries", (t) => {
  const root = sandbox(t);
  makeHome(root);
  const skills = writeSkillsSource(root);
  symlinkSync(join(root, "outside.md"), join(skills, "nuxt-routing", "link.md"));
  assert.throws(
    () => planAdapterInstall(baseOptions(root, { skillsSource: skills })),
    (error) => error.code === "ADAPTER_SKILL_SOURCE_INVALID",
  );
});

/* ------------------------------------------------------------------ */
/* Secrets                                                             */
/* ------------------------------------------------------------------ */

test("no value from the environment is ever written", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  const secrets = {
    NUXT_SKILLS_API_TOKEN: "token-do-not-write-1",
    GITHUB_TOKEN: "token-do-not-write-2",
    OPENAI_API_KEY: "token-do-not-write-3",
  };
  const saved = {};
  for (const [key, value] of Object.entries(secrets)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  try {
    const options = baseOptions(root);
    const plan = planAdapterInstall(options);
    installAdapter(options);
    const everything = [
      JSON.stringify(plan),
      ...readTree(home).map((file) => file.text),
      ...readTree(join(root, "nuxt-home")).map((file) => file.text),
    ].join("\n");
    for (const value of Object.values(secrets)) {
      assert.equal(everything.includes(value), false, `the secret ${value} must never be written`);
    }
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

/* ------------------------------------------------------------------ */
/* Rollback                                                            */
/* ------------------------------------------------------------------ */

test("a failed install rolls back every written file and its state", (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("running as root: a read-only directory does not fail the write");
    return;
  }
  const root = sandbox(t);
  const home = makeHome(root);
  mkdirSync(join(home, ".claude"), { recursive: true });
  const instruction = join(home, ".claude", "CLAUDE.md");
  const mcp = join(home, ".claude.json");
  writeFileSync(instruction, "# original instructions\n");
  writeFileSync(mcp, "{}\n");
  const original = readFileSync(instruction);
  chmodSync(home, 0o555);
  try {
    assert.throws(
      () => installAdapter(baseOptions(root, { host: "claude-code" })),
      (error) => error.code === "ADAPTER_WRITE_FAILED",
    );
  } finally {
    chmodSync(home, 0o755);
  }
  assert.deepEqual(readFileSync(instruction), original, "the first written file is restored");
  assert.equal(readFileSync(mcp, "utf8"), "{}\n");
  assert.equal(existsSync(join(root, "nuxt-home", "adapters", "claude-code", "manifest.json")), false);
  assert.equal(existsSync(join(root, "nuxt-home", "adapters", "claude-code", "pending.json")), false);
  assert.equal(existsSync(join(root, "nuxt-home", "adapters", "claude-code", "files")), false);
});

/* ------------------------------------------------------------------ */
/* Symlinks, special files and hostile paths                           */
/* ------------------------------------------------------------------ */

test("a symlinked instruction file is refused and its target untouched", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  const outside = join(root, "outside.md");
  writeFileSync(outside, "outside\n");
  mkdirSync(join(home, ".config", "opencode"), { recursive: true });
  symlinkSync(outside, join(home, ".config", "opencode", "AGENTS.md"));
  assert.throws(
    () => installAdapter(baseOptions(root)),
    (error) => error.code === "ADAPTER_SYMLINK_NOT_ALLOWED",
  );
  assert.equal(readFileSync(outside, "utf8"), "outside\n");
});

test("a symlinked configuration directory is refused", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  const outside = join(root, "outside-dir");
  mkdirSync(outside);
  symlinkSync(outside, join(home, ".config"));
  assert.throws(
    () => installAdapter(baseOptions(root)),
    (error) => error.code === "ADAPTER_SYMLINK_NOT_ALLOWED",
  );
  assert.deepEqual(readdirSync(outside), []);
});

test("a symlinked MCP configuration file is refused", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  const outside = join(root, "outside.json");
  writeFileSync(outside, "{}\n");
  symlinkSync(outside, join(home, ".claude.json"));
  assert.throws(
    () => installAdapter(baseOptions(root, { host: "claude-code" })),
    (error) => error.code === "ADAPTER_SYMLINK_NOT_ALLOWED",
  );
  assert.equal(readFileSync(outside, "utf8"), "{}\n");
});

test("a symlinked skills directory is refused", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  const outside = join(root, "outside-skills");
  mkdirSync(outside);
  mkdirSync(join(home, ".claude"), { recursive: true });
  symlinkSync(outside, join(home, ".claude", "skills"));
  const skills = writeSkillsSource(root);
  assert.throws(
    () => installAdapter(baseOptions(root, { host: "claude-code", skillsSource: skills })),
    (error) => error.code === "ADAPTER_SYMLINK_NOT_ALLOWED",
  );
  assert.deepEqual(readdirSync(outside), []);
});

test("a FIFO target is refused without blocking", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  mkdirSync(join(home, ".config", "opencode"), { recursive: true });
  const fifo = join(home, ".config", "opencode", "AGENTS.md");
  const made = spawnSync("mkfifo", [fifo]);
  if (made.error || made.status !== 0) {
    t.skip("mkfifo is not available on this platform");
    return;
  }
  assert.throws(
    () => installAdapter(baseOptions(root)),
    (error) => error.code === "ADAPTER_NOT_REGULAR_FILE",
  );
});

test("non-UTF-8 and oversized configuration files are refused", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  mkdirSync(join(home, ".config", "opencode"), { recursive: true });
  const instruction = join(home, ".config", "opencode", "AGENTS.md");
  writeFileSync(instruction, Buffer.from([0xff, 0xfe, 0x00]));
  assert.throws(
    () => installAdapter(baseOptions(root)),
    (error) => error.code === "ADAPTER_FILE_NOT_UTF8",
  );
  writeFileSync(instruction, Buffer.alloc(MAX_HOST_FILE_BYTES + 1, 0x61));
  assert.throws(
    () => installAdapter(baseOptions(root)),
    (error) => error.code === "ADAPTER_FILE_TOO_LARGE",
  );
});

test("a tampered manifest cannot make uninstall write outside the host paths", (t) => {
  const root = sandbox(t);
  makeHome(root);
  const options = baseOptions(root);
  installAdapter(options);
  const manifestPath = join(root, "nuxt-home", "adapters", "opencode", "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.files[0].path = "/tmp/nuxt-skills-not-a-host-file";
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  assert.throws(
    () => uninstallAdapter(options),
    (error) => error.code === "ADAPTER_STATE_INVALID",
  );
});

test("install drift is reported and force keeps the original backup", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  mkdirSync(join(home, ".config", "opencode"), { recursive: true });
  const instruction = join(home, ".config", "opencode", "AGENTS.md");
  const original = "# original instructions\n";
  writeFileSync(instruction, original);
  const options = baseOptions(root);
  installAdapter(options);
  const installed = readFileSync(instruction, "utf8");
  writeFileSync(instruction, `${installed}\nuser edit\n`);
  const plan = planAdapterInstall(options);
  assert.ok(plan.collisions.some((collision) => collision.kind === "install-drift"));
  assert.throws(
    () => installAdapter(options),
    (error) => error.code === "ADAPTER_UNMANAGED_COLLISION",
  );
  installAdapter({ ...options, force: true });
  uninstallAdapter(options);
  assert.equal(readFileSync(instruction, "utf8"), original, "uninstall still restores the pre-install bytes");
});

/* ------------------------------------------------------------------ */
/* JSON safety and determinism                                         */
/* ------------------------------------------------------------------ */

test("plan and detection data are JSON-safe, POSIX and deterministic", (t) => {
  const root = sandbox(t);
  makeHome(root);
  const options = baseOptions(root);
  const first = planAdapterInstall(options);
  const second = planAdapterInstall(options);
  assert.equal(JSON.stringify(first), JSON.stringify(second), "the plan is byte-identical");
  assertJsonSafe(first);
  assertJsonSafe(detectHosts({ home: options.location.home }));
  const roundTrip = JSON.parse(JSON.stringify(first));
  assert.deepEqual(roundTrip, first);
  assert.deepEqual(JSON.stringify(roundTrip), JSON.stringify(first), "key order survives the round trip");
});

test("the uninstall plan is read-only and JSON-safe", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  const options = baseOptions(root);
  installAdapter(options);
  const before = fingerprint(home);
  const plan = planAdapterUninstall(options);
  assert.deepEqual(fingerprint(home), before);
  assertJsonSafe(plan);
  assert.ok(plan.files.some((file) => file.role === "state" && file.action === "delete"));
});

/* ------------------------------------------------------------------ */
/* Every host                                                          */
/* ------------------------------------------------------------------ */

test("every host installs and uninstalls back to an identical home", (t) => {
  const root = sandbox(t);
  for (const host of ADAPTER_HOSTS) {
    const home = join(root, `home-${host}`);
    mkdirSync(home, { recursive: true });
    const before = fingerprint(home);
    const skills = writeSkillsSource(root, `skills-${host}`);
    const options = baseOptions(root, {
      host,
      location: { home },
      nuxtHome: join(root, `nuxt-home-${host}`),
      skillsSource: skills,
    });
    installAdapter(options);
    const detection = detectHosts({ home }).find((entry) => entry.host === host);
    assert.equal(detection.installed, true, `${host} is installed`);
    uninstallAdapter(options);
    assert.deepEqual(fingerprint(home), before, `${host} leaves an identical home`);
  }
});

/* ------------------------------------------------------------------ */
/* Merge engines                                                       */
/* ------------------------------------------------------------------ */

test("JSONC accepts comments and trailing commas and rejects garbage", () => {
  const parsed = parseJsonc("{\n  // line\n  \"a\": 1, /* block */\n  \"b\": [1, 2,],\n}\n");
  assert.deepEqual(parsed.value, { a: 1, b: [1, 2] });
  assert.throws(() => parseJsonc("{ \"a\": }"), /invalid JSON/);
  assert.throws(() => parseJsonc("{ /* unterminated"), /invalid JSON/);
});

test("prototype-named keys are inert in merged JSON", () => {
  const result = mergeJsonMcp("{\n  \"__proto__\": { \"polluted\": true }\n}\n", ["mcp", "nuxt-skills"], { command: "nuxt-skills" });
  assert.equal({}.polluted, undefined);
  assert.equal(result.changed, true);
  assert.equal(result.collisions.length, 0);
});

test("the instruction merge is idempotent and preserves the surrounding bytes", () => {
  const block = renderInstructionBlock({
    host: "opencode",
    toolVersion: "0.0.0",
    skillsDirectory: true,
    mcpServerName: "nuxt-skills",
  });
  const original = "before\r\n\r\nkeep me\r\n";
  const first = mergeInstructionBlock(original, block);
  assert.equal(first.changed, true);
  const second = mergeInstructionBlock(first.text, block);
  assert.equal(second.changed, false);
  assert.ok(first.text.startsWith("before\r\n\r\nkeep me\r\n"));
  assert.ok(first.text.includes(block.split("\n").join("\r\n")), "the block follows the file line endings");
  assert.equal(first.text.split("<!-- nuxt-skills:begin").length - 1, 1);
});

test("the TOML merge preserves unrelated tables and comments", () => {
  const original = "# top\nmodel = \"gpt\"\n\n[other]\nkey = \"value\"\n";
  const result = mergeTomlMcp(original, ["mcp_servers", "nuxt-skills"], ['command = "nuxt-skills"', 'args = ["mcp"]']);
  assert.equal(result.changed, true);
  assert.ok(result.text.startsWith(original));
  assert.match(result.text, /\[mcp_servers\.nuxt-skills\]\ncommand = "nuxt-skills"\nargs = \["mcp"\]\n/);
  const second = mergeTomlMcp(result.text, ["mcp_servers", "nuxt-skills"], ['command = "nuxt-skills"', 'args = ["mcp"]']);
  assert.equal(second.changed, false);
});