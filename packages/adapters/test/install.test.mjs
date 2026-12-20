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
import { dirname, join, relative, sep, win32 } from "node:path";
import {
  ADAPTER_HOSTS,
  CAPABILITY_LEVELS,
  capabilityFor,
  detectHost,
  detectHosts,
  hostAdapterFor,
  isCanonicalSkillsSource,
  installAdapter,
  mergeInstructionBlock,
  mergeJsonMcp,
  mergeTomlMcp,
  parseJsonc,
  planAdapterInstall,
  planAdapterUninstall,
  renderInstructionBlock,
  uninstallAdapter,
  unifiedDiff,
  fsyncDirectory,
  isPortableAbsolutePath,
  normalizeManifestPath,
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
  let beforeUnterminated = false;
  let afterUnterminated = false;
  let lastMarker = " ";
  for (const line of diffLines.slice(headerIndex + 1)) {
    if (line === "\\ No newline at end of file") {
      if (lastMarker === "-" || lastMarker === " ") beforeUnterminated = true;
      if (lastMarker === "+" || lastMarker === " ") afterUnterminated = true;
      continue;
    }
    const marker = line[0];
    const content = line.slice(1);
    lastMarker = marker;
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
  assert.equal(beforeUnterminated, before !== "" && !before.endsWith("\n"), "the marker matches the original");
  return output.join("\n") + (afterUnterminated ? "" : "\n");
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
  assert.equal(capabilityFor("claude-code").level, "L2");
  assert.equal(capabilityFor("codex").level, "L1");
  assert.equal(capabilityFor("gemini-cli").level, "L1");
  assert.equal(capabilityFor("codex").skills.supported, true);
  assert.equal(capabilityFor("gemini-cli").skills.supported, true);
  assert.equal(capabilityFor("opencode").mcp.keyPath.join("."), "mcp.servers.nuxt-skills");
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

test("detection never reports foreign content as installed", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  const detection = (host) => detectHosts({ home }).find((entry) => entry.host === host);
  mkdirSync(join(home, ".claude", "skills"), { recursive: true });
  assert.equal(detection("claude-code").installed, false, "an empty foreign skills directory is not an install");
  mkdirSync(join(home, ".claude", "skills", "foreign"), { recursive: true });
  writeFileSync(join(home, ".claude", "skills", "foreign", "SKILL.md"), "# foreign\n");
  assert.equal(detection("claude-code").installed, false, "a populated foreign skills directory is not an install");
  writeFileSync(
    join(home, ".claude.json"),
    '{\n  "mcpServers": { "nuxt-skills": { "command": "not-ours" } }\n}\n',
  );
  assert.equal(detection("claude-code").installed, false, "a same-named foreign MCP entry is not an install");
  writeFileSync(
    join(home, ".claude", "CLAUDE.md"),
    "<!-- nuxt-skills:begin v=1 tool=0.0.0 host=claude-code hash=sha256:" +
      "0".repeat(64) +
      " -->\nbody\n<!-- nuxt-skills:end -->\n",
  );
  assert.equal(detection("claude-code").installed, false, "a lookalike marker with a wrong body hash is not an install");

  installAdapter(baseOptions(root));
  assert.equal(detection("claude-code").installed, false, "opencode's install is not claude-code's");
  assert.equal(detection("opencode").installed, true);

  // A block managed for another host in this host's file is not this host's install.
  writeFileSync(
    join(home, ".claude", "CLAUDE.md"),
    readFileSync(join(home, ".config", "opencode", "AGENTS.md"), "utf8"),
  );
  assert.equal(detection("claude-code").installed, false, "a block for another host does not count");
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
    // Portable absolute path: POSIX (/), drive letter (C:/) or UNC (//host/).
    assert.match(file.path, /^(?:\/|[A-Za-z]:\/|\/\/[^/]+\/)/, `${file.path} is absolute`);
    assert.ok(!file.path.includes("\\"), `${file.path} uses POSIX separators`);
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
  const original =
    "{\n  \"mcp\": {\n    \"servers\": {\n      \"nuxt-skills\": { \"command\": \"something-else\" }\n    }\n  }\n}\n";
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

test("every foreign TOML declaration of the server is refused, with and without force", (t) => {
  const forms = [
    ["header with a trailing comment", "[mcp_servers.nuxt-skills] # managed elsewhere\n"],
    ["header with extra spaces", "[ mcp_servers . nuxt-skills ]\n"],
    ["double-quoted segment", '[mcp_servers."nuxt-skills"]\n'],
    ["single-quoted segment", "[mcp_servers.'nuxt-skills']\n"],
    ["dotted key under the parent table", '[mcp_servers]\nnuxt-skills.command = "other"\n'],
    ["inline table under the parent table", '[mcp_servers]\nnuxt-skills = { command = "other" }\n'],
    ["child table", "[mcp_servers.nuxt-skills.extra]\n"],
    ["root inline table", 'mcp_servers = { nuxt-skills = { command = "other" } }\n'],
    ["array of tables", "[[mcp_servers]]\n"],
  ];
  for (const [label, declaration] of forms) {
    for (const force of [false, true]) {
      const root = sandbox(t);
      const home = makeHome(root);
      mkdirSync(join(home, ".codex"), { recursive: true });
      const config = join(home, ".codex", "config.toml");
      const original = `model = "gpt"\n\n${declaration}`;
      writeFileSync(config, original);
      const options = baseOptions(root, { host: "codex", force });
      const plan = planAdapterInstall(options);
      assert.ok(
        plan.collisions.some(
          (collision) =>
            collision.kind === "toml-unsupported" && collision.detail.includes("mcp_servers.nuxt-skills"),
        ),
        `${label} (force ${force}) is attributed to the real path: ${JSON.stringify(plan.collisions)}`,
      );
      assert.throws(
        () => installAdapter(options),
        (error) => error.code === "ADAPTER_UNMANAGED_COLLISION",
        `${label} (force ${force}) must be refused`,
      );
      assert.equal(readFileSync(config, "utf8"), original, `${label} (force ${force}) leaves the file untouched`);
    }
  }
});

test("the canonical Codex table is merged once and stays valid TOML", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  installAdapter(baseOptions(root, { host: "codex" }));
  const config = join(home, ".codex", "config.toml");
  const first = readFileSync(config, "utf8");
  assert.equal(first.split("[mcp_servers.nuxt-skills]").length - 1, 1);
  const second = installAdapter(baseOptions(root, { host: "codex" }));
  assert.equal(second.alreadyInstalled, true);
  assert.equal(readFileSync(config, "utf8"), first);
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

test("the instruction block never claims skills it did not install", () => {
  const render = (skills) =>
    renderInstructionBlock({ host: "codex", toolVersion: "0.0.0", skills, mcpServerName: "nuxt-skills" });
  for (const status of ["skipped", "unsupported"]) {
    const block = render({ status, names: [] });
    assert.doesNotMatch(block, /Installed skills/, status + ": no install claim");
    assert.doesNotMatch(block, /router skill/, status + ": no router request");
    assert.match(block, /No skills were installed/);
  }
  const installed = render({
    status: "installed",
    names: ["nuxt-super-skills", "nuxt-routing", "nuxt-data"],
  });
  assert.match(installed, /Installed skills: nuxt-super-skills \(router\), nuxt-routing, nuxt-data\./);
  assert.match(installed, /router skill/);
  // A custom source without a router never asks for one.
  const custom = render({ status: "installed", names: ["nuxt-routing"] });
  assert.match(custom, /Installed skills: nuxt-routing\./);
  assert.doesNotMatch(custom, /router skill/);
});

test("install passes the real skills status to the instruction block", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  const instruction = join(home, ".config", "opencode", "AGENTS.md");
  const options = baseOptions(root);
  installAdapter(options);
  const withoutSkills = readFileSync(instruction, "utf8");
  assert.doesNotMatch(withoutSkills, /Installed skills/);
  assert.doesNotMatch(withoutSkills, /router skill/);

  installAdapter({ ...options, skillsSource: writeSkillsSource(root) });
  const withSkills = readFileSync(instruction, "utf8");
  assert.match(withSkills, /Installed skills: nuxt-data, nuxt-routing\./);
  assert.doesNotMatch(withSkills, /router skill/, "the custom source has no router");
});

test("the canonical pack installs the router as nuxt-super-skills and the domains as themselves", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  const canonical = join(root, "canonical");
  mkdirSync(join(canonical, "nuxt-routing"), { recursive: true });
  writeFileSync(join(canonical, "SKILL.md"), "# Router\n");
  writeFileSync(join(canonical, "nuxt-routing", "SKILL.md"), "# Routing\n");
  assert.equal(isCanonicalSkillsSource(canonical), true);
  assert.equal(isCanonicalSkillsSource(join(root, "missing")), false);
  const options = baseOptions(root, { skillsSource: canonical });
  installAdapter(options);
  const skillsDir = join(home, ".config", "opencode", "skills");
  assert.equal(readFileSync(join(skillsDir, "nuxt-super-skills", "SKILL.md"), "utf8"), "# Router\n");
  assert.equal(readFileSync(join(skillsDir, "nuxt-routing", "SKILL.md"), "utf8"), "# Routing\n");
  assert.match(
    readFileSync(join(home, ".config", "opencode", "AGENTS.md"), "utf8"),
    /Installed skills: nuxt-super-skills \(router\), nuxt-routing\./,
  );
  uninstallAdapter(options);
  assert.equal(existsSync(skillsDir), false, "every installed skill file is removed");
});

test("without a skills source the surface is reported as skipped", (t) => {
  const root = sandbox(t);
  makeHome(root);
  const plan = planAdapterInstall(baseOptions(root));
  assert.equal(plan.skills.status, "skipped");
  assert.match(plan.skills.reason, /no skills source/);
});

test("an empty skills source is skipped, never reported as installed with zero files", (t) => {
  const root = sandbox(t);
  makeHome(root);
  const empty = join(root, "empty-skills");
  mkdirSync(empty, { recursive: true });
  const plan = planAdapterInstall(baseOptions(root, { skillsSource: empty }));
  assert.equal(plan.skills.status, "skipped");
  assert.equal(plan.skills.files, 0);
  assert.match(plan.skills.reason, /no files/);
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
/* OpenCode V2 documents                                               */
/* ------------------------------------------------------------------ */

function opencodeDirectory(home) {
  return join(home, ".config", "opencode");
}

test("an opencode.jsonc entry is detected and never duplicated", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  const directory = opencodeDirectory(home);
  mkdirSync(directory, { recursive: true });
  const jsonc = join(directory, "opencode.jsonc");
  const managed = hostAdapterFor("opencode").mcpServerJson;
  writeFileSync(
    jsonc,
    `{\n  // user comment\n  "mcp": { "servers": { "nuxt-skills": ${JSON.stringify(managed)} } }\n}\n`,
  );
  const options = baseOptions(root);
  const plan = planAdapterInstall(options);
  assert.equal(plan.collisions.length, 0);
  assert.equal(
    plan.files.filter((file) => file.role === "mcp").length,
    0,
    "the managed entry is not duplicated into opencode.json",
  );
  installAdapter(options);
  assert.equal(existsSync(join(directory, "opencode.json")), false);
  assert.equal(detectHosts({ home }).find((entry) => entry.host === "opencode").installed, true);
  uninstallAdapter(options);
  assert.match(readFileSync(jsonc, "utf8"), /nuxt-skills/, "uninstall never touches the pre-existing jsonc");
});

test("a conflicting opencode.jsonc entry is reported, not shadowed", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  const directory = opencodeDirectory(home);
  mkdirSync(directory, { recursive: true });
  const jsonc = join(directory, "opencode.jsonc");
  writeFileSync(jsonc, '{\n  "mcp": { "servers": { "nuxt-skills": { "command": "other" } } }\n}\n');
  const options = baseOptions(root);
  const plan = planAdapterInstall(options);
  const collision = plan.collisions.find(
    (entry) => entry.kind === "mcp-entry" && entry.path.endsWith("opencode.jsonc"),
  );
  assert.ok(collision, "the jsonc entry is reported");
  assert.equal(collision.forceable, false);
  assert.throws(
    () => installAdapter(options),
    (error) => error.code === "ADAPTER_UNMANAGED_COLLISION",
  );
  assert.throws(
    () => installAdapter({ ...options, force: true }),
    (error) => error.code === "ADAPTER_UNMANAGED_COLLISION",
  );
  assert.equal(existsSync(join(directory, "opencode.json")), false, "nothing is duplicated");
});

test("a legacy pre-V2 OpenCode entry is reported instead of coexisting", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  const directory = opencodeDirectory(home);
  mkdirSync(directory, { recursive: true });
  const mcpPath = join(directory, "opencode.json");
  const original = '{\n  "mcp": {\n    "nuxt-skills": { "command": "something-else" }\n  }\n}\n';
  writeFileSync(mcpPath, original);
  const options = baseOptions(root);
  const plan = planAdapterInstall(options);
  assert.ok(plan.collisions.some((entry) => entry.kind === "mcp-entry-legacy" && !entry.forceable));
  assert.equal(plan.blocked, true);
  for (const force of [false, true]) {
    assert.throws(
      () => installAdapter({ ...options, force }),
      (error) => error.code === "ADAPTER_UNMANAGED_COLLISION",
    );
  }
  assert.equal(readFileSync(mcpPath, "utf8"), original);
});

/* ------------------------------------------------------------------ */
/* Host environment overrides                                          */
/* ------------------------------------------------------------------ */

const HOST_ENV_CASES = [
  {
    host: "claude-code",
    variable: "CLAUDE_CONFIG_DIR",
    value: "claude-alt",
    expected: (directory) => [
      join(directory, "CLAUDE.md"),
      join(directory, "skills"),
      join(directory, ".claude.json"),
    ],
  },
  {
    host: "codex",
    variable: "CODEX_HOME",
    value: "codex-alt",
    expected: (directory) => [
      join(directory, "AGENTS.md"),
      join(directory, "skills"),
      join(directory, "config.toml"),
    ],
  },
  {
    host: "gemini-cli",
    variable: "GEMINI_CONFIG_DIR",
    value: "gemini-alt",
    expected: (directory) => [
      join(directory, "GEMINI.md"),
      join(directory, "skills"),
      join(directory, "settings.json"),
    ],
  },
  {
    host: "gemini-cli",
    variable: "GEMINI_CLI_HOME",
    value: "gemini-home",
    expected: (directory) => [
      join(directory, ".gemini", "GEMINI.md"),
      join(directory, ".gemini", "skills"),
      join(directory, ".gemini", "settings.json"),
    ],
  },
  {
    host: "opencode",
    variable: "OPENCODE_CONFIG_DIR",
    value: "opencode-alt",
    expected: (directory) => [
      join(directory, "AGENTS.md"),
      join(directory, "skills"),
      join(directory, "opencode.json"),
    ],
  },
];

for (const entry of HOST_ENV_CASES) {
  test(`[${entry.host}] ${entry.variable} relocates every surface and leaves the default untouched`, (t) => {
    const root = sandbox(t);
    const home = makeHome(root);
    const configHome = join(home, ".config");
    const value = join(root, entry.value);
    const location = { home, configHome, env: { [entry.variable]: value } };
    const options = baseOptions(root, {
      host: entry.host,
      location,
      skillsSource: writeSkillsSource(root),
    });
    installAdapter(options);
    const [instruction, skills, mcp] = entry.expected(value);
    assert.ok(existsSync(instruction), instruction + " is written below the override");
    assert.ok(existsSync(skills), skills + " is written below the override");
    assert.ok(existsSync(mcp), mcp + " is written below the override");
    assert.equal(
      detectHost(entry.host, { home, configHome }).installed,
      false,
      "nothing is written to the default location",
    );
    uninstallAdapter(options);
    assert.equal(existsSync(skills), false, "uninstall removes the relocated skills");
  });
}

test("[opencode] OPENCODE_CONFIG is the managed MCP document", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  const configFile = join(root, "custom", "config.json");
  mkdirSync(dirname(configFile), { recursive: true });
  const options = baseOptions(root, {
    location: { home, configHome: join(home, ".config"), env: { OPENCODE_CONFIG: configFile } },
  });
  installAdapter(options);
  const document = parseJsonc(readFileSync(configFile, "utf8")).value;
  let cursor = document;
  for (const key of ["mcp", "servers", "nuxt-skills"]) cursor = cursor[key];
  assert.deepEqual(cursor, hostAdapterFor("opencode").mcpServerJson);
  assert.equal(existsSync(join(home, ".config", "opencode", "opencode.json")), false);
  uninstallAdapter(options);
  assert.equal(existsSync(configFile), false);
});

test("[gemini-cli] GEMINI_CLI_HOME wins over GEMINI_CONFIG_DIR", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  const homeRoot = join(root, "gemini-home");
  const configDir = join(root, "gemini-alt");
  const options = baseOptions(root, {
    host: "gemini-cli",
    location: {
      home,
      configHome: join(home, ".config"),
      env: { GEMINI_CLI_HOME: homeRoot, GEMINI_CONFIG_DIR: configDir },
    },
  });
  const plan = planAdapterInstall(options);
  assert.equal(plan.collisions.length, 0, "the superseded variable is not a collision");
  installAdapter(options);
  assert.ok(existsSync(join(homeRoot, ".gemini", "settings.json")));
  assert.equal(existsSync(configDir), false, "the superseded directory is never written");
});

test("a relative host environment value is reported and never guessed", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  const options = baseOptions(root, {
    host: "claude-code",
    location: {
      home,
      configHome: join(home, ".config"),
      env: { CLAUDE_CONFIG_DIR: "relative-claude" },
    },
  });
  const plan = planAdapterInstall(options);
  assert.ok(plan.collisions.some((entry) => entry.kind === "host-environment" && !entry.forceable));
  assert.throws(
    () => installAdapter(options),
    (error) => error.code === "ADAPTER_UNMANAGED_COLLISION",
  );
  assert.equal(existsSync(join(home, ".claude")), false);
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

/* ------------------------------------------------------------------ */
/* Manifest path portability                                           */
/* ------------------------------------------------------------------ */

test("manifest paths are portable: path.win32 entries normalize to POSIX", () => {
  const drive = win32.join("C:/Users/Test", ".config", "opencode", "AGENTS.md");
  assert.equal(drive, "C:\\Users\\Test\\.config\\opencode\\AGENTS.md");
  assert.equal(normalizeManifestPath(drive), "C:/Users/Test/.config/opencode/AGENTS.md");
  const unc = win32.join("//server/share", "home", "AGENTS.md");
  assert.equal(unc, "\\\\server\\share\\home\\AGENTS.md");
  assert.equal(normalizeManifestPath(unc), "//server/share/home/AGENTS.md");
  assert.equal(normalizeManifestPath("/home/me/AGENTS.md"), "/home/me/AGENTS.md");
  assert.equal(normalizeManifestPath("relative/path"), "relative/path");
  assert.equal(normalizeManifestPath("C:relative"), "C:relative");
  assert.equal(isPortableAbsolutePath(drive), true);
  assert.equal(isPortableAbsolutePath(unc), true);
  assert.equal(isPortableAbsolutePath("/home/me"), true);
  assert.equal(isPortableAbsolutePath("relative/path"), false);
  assert.equal(isPortableAbsolutePath("C:relative"), false);
  assert.equal(isPortableAbsolutePath(""), false);
});

test("a manifest written with path.win32 entries is parsed and then confined", (t) => {
  const root = sandbox(t);
  makeHome(root);
  const state = join(root, "nuxt-home", "adapters", "opencode");
  mkdirSync(state, { recursive: true });
  const manifestPath = join(state, "manifest.json");
  const manifest = (path) => ({
    schemaVersion: 1,
    host: "opencode",
    toolVersion: "0.0.0",
    files: [
      {
        path,
        role: "instructions",
        created: false,
        originalSha256: "a".repeat(64),
        originalMode: 0o644,
        installedSha256: "b".repeat(64),
        backup: `files/${"a".repeat(64)}.orig`,
      },
    ],
    directories: [],
  });
  const options = baseOptions(root);
  for (const windowsPath of [
    win32.join("C:/Users/Test", ".config", "opencode", "AGENTS.md"),
    win32.join("//server/share", "home", ".config", "opencode", "AGENTS.md"),
  ]) {
    writeFileSync(manifestPath, `${JSON.stringify(manifest(windowsPath), null, 2)}\n`);
    assert.throws(
      () => planAdapterUninstall(options),
      (error) =>
        error.code === "ADAPTER_STATE_INVALID" &&
        /outside the host configuration/.test(error.message) &&
        error.message.includes(normalizeManifestPath(windowsPath)),
      `${windowsPath} parses (no "must be absolute") and is rejected by confinement`,
    );
  }
  writeFileSync(manifestPath, `${JSON.stringify(manifest("relative/AGENTS.md"), null, 2)}\n`);
  assert.throws(
    () => planAdapterUninstall(options),
    (error) => error.code === "ADAPTER_STATE_INVALID" && /must be absolute/.test(error.message),
  );
});

test("the manifest stores portable POSIX paths and the install round-trips", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  const options = baseOptions(root);
  installAdapter(options);
  const manifestPath = join(root, "nuxt-home", "adapters", "opencode", "manifest.json");
  const manifestText = readFileSync(manifestPath, "utf8");
  const manifest = JSON.parse(manifestText);
  const paths = [...manifest.files.map((file) => file.path), ...manifest.directories];
  assert.ok(paths.length > 0);
  for (const path of paths) {
    assert.equal(path.includes("\\"), false, `${path} has no backslash`);
    assert.equal(isPortableAbsolutePath(path), true, `${path} is portable absolute`);
    assert.equal(normalizeManifestPath(path), path, `${path} is already normalized`);
  }
  const second = installAdapter(options);
  assert.equal(second.installed, false);
  assert.equal(second.alreadyInstalled, true);
  assert.equal(readFileSync(manifestPath, "utf8"), manifestText, "the second install leaves the manifest byte-identical");
  uninstallAdapter(options);
  assert.equal(existsSync(manifestPath), false);
  assert.deepEqual(readdirSync(home), [], "the home is empty again");
});

test("force after drift refreshes the backup: uninstall restores the user's edits", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  mkdirSync(join(home, ".config", "opencode"), { recursive: true });
  const instruction = join(home, ".config", "opencode", "AGENTS.md");
  const mcp = join(home, ".config", "opencode", "opencode.json");
  writeFileSync(instruction, "# original instructions\n");
  writeFileSync(mcp, '{\n  "theme": "dark"\n}\n');
  const options = baseOptions(root);
  installAdapter(options);
  const installedInstruction = readFileSync(instruction, "utf8");
  const installedMcp = readFileSync(mcp, "utf8");

  // Edits outside the managed content: neither merge needs a rewrite.
  const editedInstruction = `${installedInstruction}\nuser edit outside the block\n`;
  const editedMcp = installedMcp.replace('"theme": "dark"', '"theme": "light"');
  writeFileSync(instruction, editedInstruction);
  writeFileSync(mcp, editedMcp);
  const plan = planAdapterInstall(options);
  assert.ok(plan.collisions.some((collision) => collision.kind === "install-drift"));
  assert.throws(
    () => installAdapter(options),
    (error) => error.code === "ADAPTER_INSTALL_DRIFTED",
  );
  installAdapter({ ...options, force: true });
  uninstallAdapter(options);
  assert.equal(
    readFileSync(instruction, "utf8"),
    editedInstruction,
    "the instruction edit survives byte-exactly",
  );
  assert.equal(readFileSync(mcp, "utf8"), editedMcp, "the JSONC edit survives byte-exactly");
});

test("force after an edit inside the managed block restores the pre-force bytes", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  const options = baseOptions(root);
  installAdapter(options);
  const instruction = join(home, ".config", "opencode", "AGENTS.md");
  const installed = readFileSync(instruction, "utf8");
  const tampered = installed.replace(
    "This host has the Nuxt Super Skills knowledge pack installed.",
    "Edited by the user.",
  );
  assert.notEqual(tampered, installed);
  writeFileSync(instruction, tampered);
  installAdapter({ ...options, force: true });
  assert.notEqual(readFileSync(instruction, "utf8"), tampered, "force rewrites the managed block");
  uninstallAdapter(options);
  assert.equal(readFileSync(instruction, "utf8"), tampered, "uninstall restores the pre-force edit");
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
    skills: { status: "installed", names: ["nuxt-super-skills", "nuxt-routing"] },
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
/* ------------------------------------------------------------------ */
/* Review round 1 regressions                                          */
/* ------------------------------------------------------------------ */

test("a tampered pending journal cannot delete a file outside the host paths", (t) => {
  const root = sandbox(t);
  makeHome(root);
  const options = baseOptions(root);
  installAdapter(options);
  const victim = join(root, "victim.txt");
  writeFileSync(victim, "victim\n");
  const pendingPath = join(root, "nuxt-home", "adapters", "opencode", "pending.json");
  const journal = (host, path) => ({
    schemaVersion: 1,
    host,
    toolVersion: "0.0.0",
    files: [
      {
        path,
        role: "instructions",
        created: true,
        originalSha256: null,
        originalMode: null,
        installedSha256: sha256("victim\n"),
        backup: null,
      },
    ],
    directories: [],
  });
  writeFileSync(pendingPath, `${JSON.stringify(journal("opencode", victim), null, 2)}\n`);
  assert.throws(
    () => installAdapter(options),
    (error) => error.code === "ADAPTER_STATE_INVALID",
  );
  assert.equal(readFileSync(victim, "utf8"), "victim\n", "the victim is untouched");
  assert.ok(existsSync(pendingPath), "the journal is kept for manual inspection");

  writeFileSync(pendingPath, `${JSON.stringify(journal("codex", victim), null, 2)}\n`);
  assert.throws(
    () => installAdapter(options),
    (error) => error.code === "ADAPTER_STATE_INVALID",
  );
  assert.equal(readFileSync(victim, "utf8"), "victim\n");
});

test("the original file mode is restored under a restrictive umask", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  mkdirSync(join(home, ".config", "opencode"), { recursive: true });
  const instruction = join(home, ".config", "opencode", "AGENTS.md");
  writeFileSync(instruction, "# mode\\n");
  const options = baseOptions(root);
  const previous = process.umask(0o022);
  try {
    for (const mode of [0o600, 0o640, 0o664, 0o755]) {
      chmodSync(instruction, mode);
      installAdapter(options);
      assert.equal(statSync(instruction).mode & 0o777, mode, `install keeps ${mode.toString(8)}`);
      uninstallAdapter(options);
      assert.equal(statSync(instruction).mode & 0o777, mode, `uninstall restores ${mode.toString(8)}`);
    }
  } finally {
    process.umask(previous);
  }
});

test("a comma inside a JSONC comment does not confuse the merge", () => {
  const original = '{\n  "theme": "dark" // keep, this comma\n}\n';
  const result = mergeJsonMcp(original, ["mcp", "nuxt-skills"], { command: "nuxt-skills" });
  assert.equal(result.changed, true);
  assert.equal(result.collisions.length, 0);
  assert.ok(result.text.includes("// keep, this comma"), "the comment survives");
  assert.doesNotThrow(() => parseJsonc(result.text));
  const second = mergeJsonMcp(result.text, ["mcp", "nuxt-skills"], { command: "nuxt-skills" });
  assert.equal(second.changed, false);
});

test("a BOM-prefixed MCP configuration is merged and restored exactly", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  mkdirSync(join(home, ".config", "opencode"), { recursive: true });
  const file = join(home, ".config", "opencode", "opencode.json");
  const original = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from('{\n  "theme": "dark"\n}\n', "utf8"),
  ]);
  writeFileSync(file, original);
  const options = baseOptions(root);
  installAdapter(options);
  const installed = readFileSync(file);
  assert.deepEqual([...installed.subarray(0, 3)], [0xef, 0xbb, 0xbf], "the BOM is preserved");
  assert.doesNotThrow(() => parseJsonc(installed.toString("utf8")));
  uninstallAdapter(options);
  assert.deepEqual(readFileSync(file), original);
});

test("the diff of text without a final newline is valid and applicable", () => {
  const cases = [
    ["# title\nbody", "# title\nbody\n\nmore"],
    ["a\n", "a"],
    ["a", "a\n"],
    ["x\na", "y\na"],
    ["x\na\n", "y\na"],
  ];
  for (const [before, after] of cases) {
    const diff = unifiedDiff(before, after, "probe.md");
    assert.notEqual(diff, "", `${JSON.stringify(before)} differs from ${JSON.stringify(after)}`);
    assert.equal(applyDiff(diff, before), after, `the diff applies for ${JSON.stringify(before)}`);
  }
});
test("escaped TOML key segments are attributed to the real path and refused", (t) => {
  const forms = [
    ["escaped dash in the child", '[mcp_servers."nuxt\\u002Dskills"]\n'],
    ["escaped underscore in the parent", '["mcp\\u005Fservers".nuxt-skills]\n'],
    ["escaped uppercase code point", '[mcp_servers."nuxt\\U0000002Dskills"]\n'],
    ["escaped dotted key", '[mcp_servers]\n"nuxt\\u002Dskills".command = "other"\n'],
    [
      "escaped header next to the canonical table",
      '[mcp_servers."nuxt\\u002Dskills"]\n[mcp_servers.nuxt-skills]\ncommand = "x"\n',
    ],
  ];
  for (const [label, declaration] of forms) {
    for (const force of [false, true]) {
      const root = sandbox(t);
      const home = makeHome(root);
      mkdirSync(join(home, ".codex"), { recursive: true });
      const config = join(home, ".codex", "config.toml");
      const original = `model = "gpt"\n\n${declaration}`;
      writeFileSync(config, original);
      const options = baseOptions(root, { host: "codex", force });
      const plan = planAdapterInstall(options);
      assert.ok(
        plan.collisions.some(
          (collision) =>
            collision.kind === "toml-unsupported" && collision.detail.includes("mcp_servers.nuxt-skills"),
        ),
        `${label} (force ${force}) is attributed to the real path: ${JSON.stringify(plan.collisions)}`,
      );
      assert.throws(
        () => installAdapter(options),
        (error) => error.code === "ADAPTER_UNMANAGED_COLLISION",
        `${label} (force ${force}) must be refused`,
      );
      assert.equal(readFileSync(config, "utf8"), original, `${label} (force ${force}) leaves the file untouched`);
    }
  }
});

test("a literal-quoted backslash is a different key, not a collision", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  mkdirSync(join(home, ".codex"), { recursive: true });
  const config = join(home, ".codex", "config.toml");
  // Literal strings do not decode escapes: this table is nuxt\u002Dskills.
  const original = "model = \"gpt\"\n\n[mcp_servers.'nuxt\\u002Dskills']\nkey = 1\n";
  writeFileSync(config, original);
  const options = baseOptions(root, { host: "codex" });
  installAdapter(options);
  const installed = readFileSync(config, "utf8");
  assert.ok(installed.startsWith(original), "the literal table is preserved");
  assert.equal(installed.split("[mcp_servers.nuxt-skills]").length - 1, 1);
  uninstallAdapter(options);
  assert.equal(readFileSync(config, "utf8"), original);
});

test("multi-line TOML values are preserved and do not hide the managed table", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  mkdirSync(join(home, ".codex"), { recursive: true });
  const config = join(home, ".codex", "config.toml");
  const original = [
    "approval = [",
    '  "a",',
    '  "b",',
    "]",
    'note = """line # one',
    "[not-a-header]",
    '"""',
    "literal = '''raw [text]",
    "second'''",
    "",
  ].join("\n");
  writeFileSync(config, original);
  const options = baseOptions(root, { host: "codex" });
  installAdapter(options);
  const installed = readFileSync(config, "utf8");
  assert.ok(installed.startsWith(original), "multi-line values are preserved verbatim");
  assert.equal(installed.split("[mcp_servers.nuxt-skills]").length - 1, 1);
  assert.equal(installAdapter(options).alreadyInstalled, true);
  uninstallAdapter(options);
  assert.equal(readFileSync(config, "utf8"), original);
});

test("a new file keeps umask semantics while a restored file keeps its mode", (t) => {
  const fresh = sandbox(t);
  const freshHome = makeHome(fresh);
  const existing = sandbox(t);
  const existingHome = makeHome(existing);
  mkdirSync(join(existingHome, ".config", "opencode"), { recursive: true });
  const instruction = join(existingHome, ".config", "opencode", "AGENTS.md");
  writeFileSync(instruction, "# mode\n");
  chmodSync(instruction, 0o664);
  const previous = process.umask(0o077);
  try {
    installAdapter(baseOptions(fresh));
    assert.equal(
      statSync(join(freshHome, ".config", "opencode", "AGENTS.md")).mode & 0o777,
      0o600,
      "a new 0o644 file is masked by umask 0o077",
    );
    assert.equal(
      statSync(join(fresh, "nuxt-home", "adapters", "opencode", "manifest.json")).mode & 0o777,
      0o600,
    );
    installAdapter(baseOptions(existing));
    assert.equal(statSync(instruction).mode & 0o777, 0o664, "an existing mode is kept exactly");
    uninstallAdapter(baseOptions(existing));
    assert.equal(statSync(instruction).mode & 0o777, 0o664, "a recorded mode is restored exactly");
  } finally {
    process.umask(previous);
  }
});

test("an unclosed multi-line TOML value is refused and never merged into", (t) => {
  const forms = [
    ["array", "foo = [\n  1,\n"],
    ["inline table", "foo = {\n  a = 1,\n"],
    ["basic string", 'note = """\nabc\n'],
    ["literal string", "note = '''\nabc\n"],
  ];
  for (const [label, tail] of forms) {
    const root = sandbox(t);
    const home = makeHome(root);
    mkdirSync(join(home, ".codex"), { recursive: true });
    const config = join(home, ".codex", "config.toml");
    const original = `model = "gpt"\n\n${tail}`;
    writeFileSync(config, original);
    const options = baseOptions(root, { host: "codex" });
    for (const attempt of [1, 2]) {
      assert.throws(
        () => installAdapter(options),
        (error) => error.code === "ADAPTER_UNMANAGED_COLLISION",
        `${label} attempt ${attempt} must be refused`,
      );
      assert.equal(readFileSync(config, "utf8"), original, `${label} attempt ${attempt} leaves the file untouched`);
    }
    assert.equal(existsSync(join(root, "nuxt-home", "adapters", "codex", "manifest.json")), false);
  }
});

test("a force replacement keeps a leading BOM in the TOML configuration", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  mkdirSync(join(home, ".codex"), { recursive: true });
  const config = join(home, ".codex", "config.toml");
  const original = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from('[mcp_servers.nuxt-skills]\ncommand = "other"\n', "utf8"),
  ]);
  writeFileSync(config, original);
  const options = baseOptions(root, { host: "codex", force: true });
  installAdapter(options);
  const installed = readFileSync(config);
  assert.deepEqual([...installed.subarray(0, 3)], [0xef, 0xbb, 0xbf], "the BOM is kept");
  const installedText = installed.toString("utf8");
  assert.equal(installedText.split("[mcp_servers.nuxt-skills]").length - 1, 1);
  assert.match(installedText, /command = "nuxt-skills"/);
  uninstallAdapter(options);
  assert.deepEqual(readFileSync(config), original);
});


/* ------------------------------------------------------------------ */
/* Hardening regressions (ISS-H1-005, issue #107)                      */
/* ------------------------------------------------------------------ */

test("a JSONC insertion follows the document's dominant terminator", () => {
  const crlf = '{\r\n  "theme": "dark"\r\n}\r\n';
  const result = mergeJsonMcp(crlf, ["mcp", "nuxt-skills"], { command: "nuxt-skills" });
  assert.equal(result.changed, true);
  assert.ok(!/(^|[^\r])\n/.test(result.text), "no lone LF is introduced");
  assert.doesNotThrow(() => parseJsonc(result.text));
  const second = mergeJsonMcp(result.text, ["mcp", "nuxt-skills"], { command: "nuxt-skills" });
  assert.equal(second.changed, false);

  // Dominant, not first: one LF line in a CRLF document does not flip the style.
  const mixed = '{\r\n  "a": 1,\r\n  "b": 2\n}\r\n';
  const merged = mergeJsonMcp(mixed, ["mcp", "nuxt-skills"], { command: "x" });
  assert.ok(merged.text.includes(",\r\n"), "the inserted separator uses CRLF");
  assert.equal(merged.text.split("\n").length - 1, merged.text.split("\r\n").length - 1 + 1, "only the pre-existing LF remains");
});

test("an empty JSONC document keeps its terminator style", () => {
  const result = mergeJsonMcp("  \r\n", ["mcp", "nuxt-skills"], { command: "nuxt-skills" });
  assert.equal(result.changed, true);
  assert.ok(!/(^|[^\r])\n/.test(result.text), "the generated document uses CRLF");
  assert.doesNotThrow(() => parseJsonc(result.text));
});

test("a single-segment MCP key path inserts, replaces and is idempotent", () => {
  const first = mergeJsonMcp('{\n  "theme": "dark"\n}\n', ["mcp"], { command: "nuxt-skills" });
  assert.equal(first.changed, true);
  assert.deepEqual(parseJsonc(first.text).value, {
    theme: "dark",
    mcp: { command: "nuxt-skills" },
  });
  const second = mergeJsonMcp(first.text, ["mcp"], { command: "nuxt-skills" });
  assert.equal(second.changed, false);
  const conflict = mergeJsonMcp(first.text, ["mcp"], { command: "other" });
  assert.equal(conflict.changed, false);
  assert.ok(conflict.collisions.some((collision) => collision.kind === "mcp-entry" && collision.forceable));
  const forced = mergeJsonMcp(first.text, ["mcp"], { command: "other" }, { force: true });
  assert.equal(forced.changed, true);
  assert.deepEqual(parseJsonc(forced.text).value.mcp, { command: "other" });
});

test("repeated arrays of tables merge while a real TOML duplicate is refused", (t) => {
  const root = sandbox(t);
  const home = makeHome(root);
  mkdirSync(join(home, ".codex"), { recursive: true });
  const config = join(home, ".codex", "config.toml");
  const original = [
    'model = "gpt"',
    "",
    "[[profiles.work]]",
    'name = "first"',
    "",
    "[profiles.work.sub]",
    "depth = 1",
    "",
    "[[profiles.work]]",
    'name = "second"',
    "",
    "[profiles.work.sub]",
    "depth = 2",
    "",
    "[[profiles.work]]",
    'name = "third"',
    "",
  ].join("\n");
  writeFileSync(config, original);
  const options = baseOptions(root, { host: "codex" });
  installAdapter(options);
  const installed = readFileSync(config, "utf8");
  assert.ok(installed.startsWith(original), "the repeated elements are preserved");
  assert.equal(installed.split("[mcp_servers.nuxt-skills]").length - 1, 1);
  assert.equal(installAdapter(options).alreadyInstalled, true);
  uninstallAdapter(options);
  assert.equal(readFileSync(config, "utf8"), original);

  const duplicate =
    '[mcp_servers.nuxt-skills]\ncommand = "x"\n\n[profiles.work]\nname = "one"\nname = "two"\n';
  writeFileSync(config, duplicate);
  assert.throws(
    () => installAdapter(options),
    (error) => error.code === "ADAPTER_UNMANAGED_COLLISION",
  );
  assert.equal(readFileSync(config, "utf8"), duplicate, "the invalid document is left untouched");

  const tableAfterArray = '[[profiles.work]]\nname = "x"\n\n[profiles.work]\nname = "y"\n';
  writeFileSync(config, tableAfterArray);
  assert.throws(
    () => installAdapter(options),
    (error) => error.code === "ADAPTER_UNMANAGED_COLLISION",
  );
  assert.equal(readFileSync(config, "utf8"), tableAfterArray);
});

test("a directory fsync failure is reported, not swallowed", (t) => {
  const root = sandbox(t);
  const directory = join(root, "durable");
  mkdirSync(directory);
  assert.doesNotThrow(() => fsyncDirectory(directory));
  assert.throws(
    () => fsyncDirectory(join(root, "missing")),
    (error) => error.code === "ADAPTER_WRITE_FAILED",
  );
});

test("the README usage example imports only real exports", async () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const block = /```js\n([\s\S]*?)```/.exec(readme);
  assert.ok(block, "the README has a js example");
  const imports = [...block[1].matchAll(/import\s*\{([^}]+)\}\s*from\s*"@nuxt-skills\/adapters"/g)];
  assert.ok(imports.length > 0, "the example imports the package");
  const namespace = await import("../dist/index.js");
  for (const [, names] of imports) {
    for (const name of names.split(",").map((entry) => entry.trim()).filter(Boolean)) {
      assert.equal(name in namespace, true, name + " is a real export");
    }
  }
});

test("a failed forced install never deletes a pre-existing shared backup", (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("running as root: a read-only directory does not fail the write");
    return;
  }
  const root = sandbox(t);
  const home = makeHome(root);
  mkdirSync(join(home, ".config", "opencode"), { recursive: true });
  const instruction = join(home, ".config", "opencode", "AGENTS.md");
  const mcp = join(home, ".config", "opencode", "opencode.json");
  // Identical original bytes: both manifest entries share one backup.
  writeFileSync(instruction, "{}\n");
  writeFileSync(mcp, "{}\n");
  const options = baseOptions(root);
  installAdapter(options);
  const backupDirectory = join(root, "nuxt-home", "adapters", "opencode", "files");
  const backups = readdirSync(backupDirectory);
  assert.equal(backups.length, 1, "one content-addressed backup is shared");
  const shared = join(backupDirectory, backups[0]);
  const sharedBytes = readFileSync(shared);
  const installedInstruction = readFileSync(instruction, "utf8");
  // Drift back to exactly the original bytes: the refresh would reuse that backup.
  writeFileSync(instruction, "{}\n");
  chmodSync(join(home, ".config", "opencode"), 0o555);
  try {
    assert.throws(() => installAdapter({ ...options, force: true }));
  } finally {
    chmodSync(join(home, ".config", "opencode"), 0o755);
  }
  assert.deepEqual(readFileSync(shared), sharedBytes, "the shared backup survives the rollback");
  // Undo the drift the failed install could not rewrite, then uninstall.
  writeFileSync(instruction, installedInstruction);
  uninstallAdapter(options);
  assert.equal(readFileSync(instruction, "utf8"), "{}\n");
  assert.equal(readFileSync(mcp, "utf8"), "{}\n");
});

test("a failed uninstall restore is rolled back so the retry succeeds", (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("running as root: a write-only directory does not fail the fsync");
    return;
  }
  const root = sandbox(t);
  const home = makeHome(root);
  const directory = join(home, ".config", "opencode");
  mkdirSync(directory, { recursive: true });
  const instruction = join(directory, "AGENTS.md");
  writeFileSync(instruction, "# original\n");
  const options = baseOptions(root);
  installAdapter(options);
  // Write+execute: the rename still works but the directory fsync cannot open.
  chmodSync(directory, 0o300);
  try {
    assert.throws(() => uninstallAdapter(options));
  } finally {
    chmodSync(directory, 0o755);
  }
  uninstallAdapter(options);
  assert.equal(readFileSync(instruction, "utf8"), "# original\n");
});

