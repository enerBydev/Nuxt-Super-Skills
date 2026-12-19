import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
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
import { pathToFileURL } from "node:url";
import { buildSnapshot } from "@nuxt-skills/core";
import { runBinary, parseJson, repoRoot } from "../test-support/cli.mjs";
import { validateEnvelope } from "../dist/index.js";

const USAGE = /Usage: nuxt-skills \[global options\] <command> \[command options\]/;
const cliVersion = JSON.parse(
  readFileSync(path.join(repoRoot, "packages", "cli", "package.json"), "utf8"),
).version;

test("mcp validates its invocation before starting the server and never writes an envelope to stdout", () => {
  const json = runBinary(["mcp", "--json"]);
  assert.equal(json.status, 2);
  assert.equal(json.stdout, "");
  assert.match(json.stderr, /USAGE_OPTION_NOT_ALLOWED/);

  const extra = runBinary(["mcp", "extra"]);
  assert.equal(extra.status, 2);
  assert.equal(extra.stdout, "");
  assert.match(extra.stderr, /USAGE_UNEXPECTED_ARGUMENT/);
});

test("mcp keeps stdout protocol-clean when a later argument fails to parse", () => {
  const result = runBinary(["--json", "mcp", "--bogus"]);
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /USAGE_UNKNOWN_OPTION/);
});

test("an unknown command exits 2 and prints usage to stderr", () => {
  const result = runBinary(["frobnicate"]);
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /USAGE_UNKNOWN_COMMAND: unknown command: frobnicate/);
  assert.match(result.stderr, USAGE);
  assert.match(result.stderr, /--help/);
});

test("an unknown option exits 2 and prints usage to stderr", () => {
  const result = runBinary(["--bogus"]);
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /USAGE_UNKNOWN_OPTION: unknown option: --bogus/);
  assert.match(result.stderr, USAGE);
});

test("a missing option value exits 2", () => {
  for (const argv of [["--home"], ["--config"], ["--snapshot"], ["--home", "--json"]]) {
    const result = runBinary(argv);
    assert.equal(result.status, 2, argv.join(" "));
    assert.match(result.stderr, /USAGE_MISSING_VALUE/);
    assert.match(result.stderr, USAGE);
  }
});

test("an empty or duplicated option value exits 2", () => {
  const empty = runBinary(["--home", ""]);
  assert.equal(empty.status, 2);
  assert.match(empty.stderr, /USAGE_EMPTY_VALUE/);
  const duplicate = runBinary(["--snapshot", "a", "--snapshot", "b"]);
  assert.equal(duplicate.status, 2);
  assert.match(duplicate.stderr, /USAGE_DUPLICATE_OPTION/);
});

test("no command at all exits 2", () => {
  const result = runBinary([]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /USAGE_COMMAND_REQUIRED/);
  assert.match(result.stderr, USAGE);
});

test("an oversized argument exits 2 without echoing the value", () => {
  const oversized = "z".repeat(5000);
  const result = runBinary([oversized]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /USAGE_INPUT_TOO_LONG/);
  assert.ok(!result.stderr.includes(oversized));
});

test("prototype-looking tokens are handled as plain strings", () => {
  const result = runBinary(["__proto__"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unknown command: __proto__/);
  const option = runBinary(["--constructor"]);
  assert.equal(option.status, 2);
  assert.match(option.stderr, /unknown option: --constructor/);
});

test("'--' makes a later --help a command token", () => {
  const result = runBinary(["--", "--help"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unknown command: --help/);
});

test("an empty command token is treated as no command and the envelope validates", () => {
  for (const argv of [["--json", ""], ["--json", "--", ""], ["", "--json"]]) {
    const result = runBinary(argv);
    assert.equal(result.status, 2, JSON.stringify(argv));
    assert.equal(result.stderr, "", JSON.stringify(argv));
    const envelope = parseJson(result);
    assert.deepEqual(validateEnvelope(envelope), [], JSON.stringify(argv));
    assert.equal(envelope.command, "nuxt-skills");
    assert.equal(envelope.error.code, "USAGE_COMMAND_REQUIRED");
  }
});

test("unsafe command tokens are sanitized in both renderers", () => {
  const hostile = "\u202eevil\u009b\u001b";
  const human = runBinary([hostile]);
  assert.equal(human.status, 2);
  assert.match(human.stderr, /unknown command: \?evil\?\?/);
  for (const unsafe of ["\u202e", "\u009b", "\u001b"]) {
    assert.ok(!human.stderr.includes(unsafe), JSON.stringify(unsafe));
  }
  const json = runBinary(["--json", hostile]);
  assert.equal(json.status, 2);
  const envelope = parseJson(json);
  assert.deepEqual(validateEnvelope(envelope), []);
  assert.equal(envelope.command, "?evil??");
  assert.ok(!json.stdout.includes("\u202e"));
  assert.ok(!json.stdout.includes("\u009b"));
});

test("argument errors win over --help but --help wins over dispatch", () => {
  const error = runBinary(["--bogus", "--help"]);
  assert.equal(error.status, 2);
  assert.match(error.stderr, /USAGE_UNKNOWN_OPTION/);

  const help = runBinary(["--help", "bogus"]);
  assert.equal(help.status, 0);
  assert.equal(help.stderr, "");
  assert.match(help.stdout, USAGE);
});

test("--help wins over --version", () => {
  const result = runBinary(["--version", "--help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Global options:/);
  assert.doesNotMatch(result.stdout, /^nuxt-skills \d+\.\d+\.\d+\n$/);
});

test("a JSON error envelope goes to stdout, not stderr", () => {
  const result = runBinary(["--json", "frobnicate"]);
  assert.equal(result.status, 2);
  assert.equal(result.stderr, "");
  const envelope = parseJson(result);
  assert.equal(envelope.schemaVersion, "1");
  assert.equal(envelope.command, "frobnicate");
  assert.equal(envelope.ok, false);
  assert.equal(envelope.error.code, "USAGE_UNKNOWN_COMMAND");
  assert.equal(envelope.error.exitCode, 2);
  assert.equal(envelope.data, undefined);
});

test("--json after the failing token still selects the envelope", () => {
  const result = runBinary(["--bogus", "--json"]);
  assert.equal(result.status, 2);
  assert.equal(result.stderr, "");
  assert.equal(parseJson(result).error.code, "USAGE_UNKNOWN_OPTION");
});

test("--json used as an option value is not a JSON request", () => {
  const result = runBinary(["--home", "--json"]);
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /USAGE_MISSING_VALUE/);
});

test("--json after '--' is positional", () => {
  const result = runBinary(["--", "--json"]);
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /unknown command: --json/);
});

test("--quiet does not suppress help or errors", () => {
  const help = runBinary(["--quiet", "--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, USAGE);

  const error = runBinary(["--quiet", "--bogus"]);
  assert.equal(error.status, 2);
  assert.match(error.stderr, USAGE);
});

test("--no-color and default output contain no ANSI escape", () => {
  for (const argv of [["--help"], ["--no-color", "--help"], ["--no-color", "--bogus"], ["--bogus"]]) {
    const result = runBinary(argv);
    assert.ok(!result.stdout.includes("\u001b"), argv.join(" "));
    assert.ok(!result.stderr.includes("\u001b"), argv.join(" "));
  }
});

test("control characters in an unknown token never reach the terminal raw", () => {
  const result = runBinary(["--\u001b[31mred\u001b[0m"]);
  assert.equal(result.status, 2);
  assert.ok(!result.stderr.includes("\u001b"));
  assert.match(result.stderr, /unknown option: --\?\[31mred\?\[0m/);
});
/* ------------------------------------------------------------------ */
/* init                                                                */
/* ------------------------------------------------------------------ */

const CORPUS_ROOT = path.join(repoRoot, "packages/core/test/fixtures/corpus");

function sandbox(t, prefix = "nuxt-skills-init-") {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  mkdirSync(home);
  mkdirSync(project);
  return { root, home, project };
}

function isolatedEnv(home, extra = {}) {
  return {
    HOME: home,
    NUXT_SKILLS_HOME: home,
    NUXT_SKILLS_SNAPSHOT: "",
    NUXT_SKILLS_CONTENT_DIR: "",
    ...extra,
  };
}

function runCliIn(project, home, argv, env = {}) {
  return runBinary(argv, { cwd: project, env: isolatedEnv(home, env) });
}

function buildStore(home, corpusRoot = CORPUS_ROOT) {
  return buildSnapshot({ corpusRoot, storeDir: path.join(home, "snapshots") }).id;
}

function buildVariant(home, root, label) {
  const corpus = path.join(root, `corpus-${label}`);
  cpSync(CORPUS_ROOT, corpus, { recursive: true });
  appendFileSync(
    path.join(corpus, "references", "nuxt-routing", "pages.md"),
    `\nAdditional verified line for variant ${label}.\n`,
  );
  return buildStore(home, corpus);
}

function configPath(project) {
  return path.join(project, "nuxt-skills.toml");
}

function sessionPath(project) {
  return path.join(project, ".nuxt-skills", "session.json");
}

function snapshotDirectory(home, id) {
  return path.join(home, "snapshots", id.replace(/^sha256:/, "sha256-"));
}

function fileState(path) {
  const stats = statSync(path, { bigint: true });
  return { bytes: readFileSync(path), mtimeNs: stats.mtimeNs, size: stats.size };
}

function assertUnchanged(path, before) {
  const after = fileState(path);
  assert.deepEqual(after.bytes, before.bytes, `${path} bytes changed`);
  assert.equal(after.mtimeNs, before.mtimeNs, `${path} mtime changed`);
  assert.equal(after.size, before.size, `${path} size changed`);
}

function readSession(project) {
  return JSON.parse(readFileSync(sessionPath(project), "utf8"));
}

test("init creates the configuration and the session pin offline", (t) => {
  const { home, project } = sandbox(t);
  const id = buildStore(home);
  const result = runCliIn(project, home, ["init", "--snapshot", id]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /initialized Nuxt Skills project/);
  assert.ok(result.stdout.includes(id));

  const expectedConfig = [
    "# Nuxt Skills project configuration, created by `nuxt-skills init`.",
    "# The `snapshot` assignment is managed; other keys and comments are preserved.",
    `snapshot = "${id}"`,
    "",
  ].join("\n");
  assert.equal(readFileSync(configPath(project), "utf8"), expectedConfig);

  const rawSession = readFileSync(sessionPath(project), "utf8");
  assert.ok(!rawSession.endsWith("\n"), "the session is canonical JSON without a trailing newline");
  const session = JSON.parse(rawSession);
  assert.deepEqual(Object.keys(session), [
    "configHash",
    "createdAt",
    "schemaVersion",
    "snapshotId",
    "toolVersion",
  ]);
  assert.equal(session.schemaVersion, 1);
  assert.equal(session.snapshotId, id);
  assert.equal(session.toolVersion, cliVersion);
  assert.match(session.configHash, /^[0-9a-f]{64}$/);
  assert.match(session.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

  // Nothing outside the project config, the project session and the store.
  assert.deepEqual(readdirSync(project).sort(), [".nuxt-skills", "nuxt-skills.toml"]);
  assert.deepEqual(readdirSync(path.join(project, ".nuxt-skills")), ["session.json"]);
  assert.deepEqual(readdirSync(home), ["snapshots"]);
  assert.equal(existsSync(path.join(home, "config.toml")), false, "init must not write a user config");
});

test("init pins the configured snapshot when --snapshot is absent", (t) => {
  const { home, project } = sandbox(t);
  const id = buildStore(home);
  writeFileSync(path.join(home, "config.toml"), `snapshot = "${id}"\n`);
  const result = runCliIn(project, home, ["init"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readSession(project).snapshotId, id);
  assert.match(readFileSync(configPath(project), "utf8"), new RegExp(`snapshot = "${id}"`));
});

test("init requires a snapshot when nothing pins one and no content is bundled", (t) => {
  const { home, project } = sandbox(t);
  const result = runCliIn(project, home, ["init"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /USAGE_SNAPSHOT_REQUIRED/);
  assert.equal(existsSync(configPath(project)), false);
  assert.equal(existsSync(sessionPath(project)), false);
});

test("init installs and pins the bundled content when nothing pins one", (t) => {
  const { root, home, project } = sandbox(t);
  const bundleStore = path.join(root, "bundle-store");
  const id = buildSnapshot({ corpusRoot: CORPUS_ROOT, storeDir: bundleStore }).id;
  const bundle = path.join(bundleStore, id.replace(/^sha256:/, "sha256-"));
  const result = runCliIn(project, home, ["--json", "init"], { NUXT_SKILLS_CONTENT_DIR: bundle });
  assert.equal(result.status, 0, result.stderr);
  const envelope = JSON.parse(result.stdout);
  assert.equal(envelope.snapshotId, id);
  assert.equal(envelope.data.snapshotId, id);
  assert.equal(envelope.data.configAction, "created");
  assert.equal(envelope.data.sessionAction, "created");
  assert.equal(readSession(project).snapshotId, id);
  assert.match(readFileSync(configPath(project), "utf8"), new RegExp(`snapshot = "${id}"`));
  assert.ok(existsSync(path.join(home, "snapshots", id.replace(/^sha256:/, "sha256-"))), "the bundle is installed");
});

test("init --bundle installs an explicit bundle before pinning it", (t) => {
  const { root, home, project } = sandbox(t);
  const bundleStore = path.join(root, "bundle-store");
  const id = buildSnapshot({ corpusRoot: CORPUS_ROOT, storeDir: bundleStore }).id;
  const bundle = path.join(bundleStore, id.replace(/^sha256:/, "sha256-"));
  const result = runCliIn(project, home, ["--json", "init", "--bundle", bundle]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).snapshotId, id);
  assert.equal(readSession(project).snapshotId, id);
});

test("init --bundle classifies a missing path, a non-directory and a conflicting --snapshot", (t) => {
  const { root, home, project } = sandbox(t);
  const bundleStore = path.join(root, "bundle-store");
  const id = buildSnapshot({ corpusRoot: CORPUS_ROOT, storeDir: bundleStore }).id;
  const bundle = path.join(bundleStore, id.replace(/^sha256:/, "sha256-"));
  const missing = runCliIn(project, home, ["init", "--bundle", path.join(root, "absent")]);
  assert.equal(missing.status, 3);
  assert.match(missing.stderr, /NOT_FOUND_BUNDLE/);
  const plain = path.join(root, "plain.txt");
  writeFileSync(plain, "x");
  const notDirectory = runCliIn(project, home, ["init", "--bundle", plain]);
  assert.equal(notDirectory.status, 2);
  assert.match(notDirectory.stderr, /USAGE_BUNDLE_INVALID/);
  const conflict = runCliIn(project, home, ["init", "--bundle", bundle, "--snapshot", `sha256:${"0".repeat(64)}`]);
  assert.equal(conflict.status, 2);
  assert.match(conflict.stderr, /USAGE_SNAPSHOT_CONFLICT/);
  assert.equal(existsSync(configPath(project)), false, "a rejected init writes nothing");
  assert.equal(existsSync(path.join(home, "snapshots", id.replace(/^sha256:/, "sha256-"))), false, "a conflict writes no snapshot");
});

test("init rejects an existing configuration with exit 2 and writes nothing", (t) => {
  const { home, project } = sandbox(t);
  const id = buildStore(home);
  writeFileSync(configPath(project), `# keep\nsnapshot = "${id}"\n`);
  const beforeConfig = fileState(configPath(project));
  const result = runCliIn(project, home, ["--snapshot", id, "init"]);
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /USAGE_INIT_ALREADY_CONFIGURED/);
  assertUnchanged(configPath(project), beforeConfig);
  assert.equal(existsSync(sessionPath(project)), false, "no session may be written");
});

test("init rejects an existing session with exit 2 and writes nothing", (t) => {
  const { home, project } = sandbox(t);
  const id = buildStore(home);
  assert.equal(runCliIn(project, home, ["init", "--snapshot", id]).status, 0);
  const beforeSession = fileState(sessionPath(project));
  rmSync(configPath(project));
  const result = runCliIn(project, home, ["init", "--snapshot", id]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /USAGE_INIT_ALREADY_CONFIGURED/);
  assert.equal(existsSync(configPath(project)), false, "no config may be written");
  assertUnchanged(sessionPath(project), beforeSession);
});

test("init --force rewrites only the managed snapshot line", (t) => {
  const { root, home, project } = sandbox(t);
  const oldId = buildStore(home);
  const newId = buildVariant(home, root, "force");
  assert.notEqual(oldId, newId);
  const original = [
    "# keep this comment",
    'store = "snapshots"',
    "",
    `snapshot = "${oldId}" # old pin`,
    "# tail comment",
    "",
  ].join("\n");
  writeFileSync(configPath(project), original);

  const result = runCliIn(project, home, ["init", "--force", "--snapshot", newId]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    readFileSync(configPath(project), "utf8"),
    [
      "# keep this comment",
      'store = "snapshots"',
      "",
      `snapshot = "${newId}" # old pin`,
      "# tail comment",
      "",
    ].join("\n"),
  );
  assert.equal(readSession(project).snapshotId, newId);
});

test("init --force appends the managed line and keeps CRLF and a BOM", (t) => {
  const { home, project } = sandbox(t);
  const id = buildStore(home);
  const original = `\uFEFF# keep\r\nstore = "snapshots"\r\n`;
  writeFileSync(configPath(project), original);
  const result = runCliIn(project, home, ["init", "--force", "--snapshot", id]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    readFileSync(configPath(project), "utf8"),
    `\uFEFF# keep\r\nstore = "snapshots"\r\nsnapshot = "${id}"\r\n`,
  );
});

test("init --force never rewrites a configuration it cannot validate", (t) => {
  const { home, project } = sandbox(t);
  const id = buildStore(home);
  for (const text of [
    'unknownKey = "value"\n',
    `snapshot = "sha256:${"a".repeat(64)}"\nsnapshot = "${id}"\n`,
    "snapshot = [\n",
  ]) {
    writeFileSync(configPath(project), text);
    const before = fileState(configPath(project));
    const result = runCliIn(project, home, ["init", "--force", "--snapshot", id]);
    assert.equal(result.status, 2, text);
    assertUnchanged(configPath(project), before);
    assert.equal(existsSync(sessionPath(project)), false, text);
  }
});

test("init --json returns the resolved paths and the pin in a valid envelope", (t) => {
  const { home, project } = sandbox(t);
  const id = buildStore(home);
  const result = runCliIn(project, home, ["init", "--snapshot", id, "--json"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const envelope = parseJson(result);
  assert.deepEqual(validateEnvelope(envelope), []);
  assert.equal(envelope.command, "init");
  assert.equal(envelope.ok, true);
  assert.equal(envelope.snapshotId, id);
  assert.deepEqual(Object.keys(envelope.data), [
    "configFile",
    "sessionFile",
    "home",
    "snapshotStore",
    "snapshotId",
    "configAction",
    "sessionAction",
  ]);
  assert.equal(envelope.data.configFile, configPath(project));
  assert.equal(envelope.data.sessionFile, sessionPath(project));
  assert.equal(envelope.data.home, home);
  assert.equal(envelope.data.snapshotStore, path.join(home, "snapshots"));
  assert.equal(envelope.data.snapshotId, id);
  assert.equal(envelope.data.configAction, "created");
  assert.equal(envelope.data.sessionAction, "created");
});

test("init --quiet suppresses the human summary but not JSON", (t) => {
  const { home, project } = sandbox(t);
  const id = buildStore(home);
  const quiet = runCliIn(project, home, ["init", "--snapshot", id, "--quiet"]);
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.equal(quiet.stdout, "");
  const json = runCliIn(project, home, ["init", "--force", "--json", "--quiet"]);
  assert.equal(json.status, 0, json.stderr);
  assert.equal(validateEnvelope(parseJson(json)).length, 0);
});

test("init fails with exit 5 when the snapshot is not installed and writes nothing", (t) => {
  const { home, project } = sandbox(t);
  const missing = `sha256:${"0".repeat(64)}`;
  const result = runCliIn(project, home, ["init", "--snapshot", missing]);
  assert.equal(result.status, 5);
  assert.match(result.stderr, /SESSION_SNAPSHOT_UNAVAILABLE/);
  assert.equal(existsSync(configPath(project)), false, "no partial config");
  assert.equal(existsSync(sessionPath(project)), false, "no session");

  const json = runCliIn(project, home, ["init", "--snapshot", missing, "--json"]);
  assert.equal(json.status, 5);
  const envelope = parseJson(json);
  assert.deepEqual(validateEnvelope(envelope), []);
  assert.equal(envelope.error.exitCode, 5);
});

test("init fails with exit 4 when the snapshot is corrupt and writes nothing", (t) => {
  const { home, project } = sandbox(t);
  const id = buildStore(home);
  appendFileSync(path.join(snapshotDirectory(home, id), "content", "skills", "SKILL.md"), "\n");
  const result = runCliIn(project, home, ["init", "--snapshot", id]);
  assert.equal(result.status, 4);
  assert.match(result.stderr, /SESSION_SNAPSHOT_INVALID/);
  assert.equal(existsSync(configPath(project)), false, "no partial config");
  assert.equal(existsSync(sessionPath(project)), false, "no session");
});

test("init rejects an invalid --config path with exit 2", (t) => {
  const { home, project } = sandbox(t);
  const id = buildStore(home);
  const missing = runCliIn(project, home, [
    "init",
    "--config",
    path.join(project, "missing.toml"),
    "--snapshot",
    id,
  ]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /CONFIG_NOT_FOUND/);
  assert.equal(existsSync(path.join(project, "missing.toml")), false);

  const directory = runCliIn(project, home, ["init", "--config", project, "--snapshot", id]);
  assert.equal(directory.status, 2);
  assert.match(directory.stderr, /CONFIG_NOT_REGULAR_FILE/);
  assert.equal(existsSync(configPath(project)), false);
});

test("init rejects an invalid snapshot ID with exit 2 before writing", (t) => {
  const { home, project } = sandbox(t);
  const result = runCliIn(project, home, ["init", "--snapshot", "not-a-snapshot"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /CONFIG_INVALID_VALUE/);
  assert.equal(existsSync(configPath(project)), false);
});

test("init --force is only accepted by init", (t) => {
  const { home, project } = sandbox(t);
  const result = runCliIn(project, home, ["frobnicate", "--force"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /USAGE_OPTION_NOT_ALLOWED/);
});

test("init rejects extra positional arguments", (t) => {
  const { home, project } = sandbox(t);
  const id = buildStore(home);
  const result = runCliIn(project, home, ["init", "extra", "--snapshot", id]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /USAGE_UNEXPECTED_ARGUMENT/);
  assert.equal(existsSync(configPath(project)), false);
});

test("init rolls the configuration back when the session cannot be written", (t) => {
  const { home, project } = sandbox(t);
  const id = buildStore(home);
  writeFileSync(path.join(project, ".nuxt-skills"), "not a directory\n");
  const fresh = runCliIn(project, home, ["init", "--snapshot", id]);
  assert.equal(fresh.status, 4);
  assert.match(fresh.stderr, /SESSION_UNSAFE_PATH/);
  assert.equal(existsSync(configPath(project)), false, "a created config must be removed");

  writeFileSync(configPath(project), "# keep\n");
  const before = fileState(configPath(project));
  const forced = runCliIn(project, home, ["init", "--force", "--snapshot", id]);
  assert.equal(forced.status, 4);
  // Rollback restores the bytes; the rewrite cannot preserve the mtime.
  assert.deepEqual(fileState(configPath(project)).bytes, before.bytes);
});

test("init is idempotent: a second run without --force writes nothing", (t) => {
  const { home, project } = sandbox(t);
  const id = buildStore(home);
  assert.equal(runCliIn(project, home, ["init", "--snapshot", id]).status, 0);
  const beforeConfig = fileState(configPath(project));
  const beforeSession = fileState(sessionPath(project));
  const second = runCliIn(project, home, ["init", "--snapshot", id]);
  assert.equal(second.status, 2);
  assertUnchanged(configPath(project), beforeConfig);
  assertUnchanged(sessionPath(project), beforeSession);
});

test("init --force with the same pin leaves both files byte-identical", (t) => {
  const { home, project } = sandbox(t);
  const id = buildStore(home);
  assert.equal(runCliIn(project, home, ["init", "--snapshot", id]).status, 0);
  const beforeConfig = fileState(configPath(project));
  const beforeSession = fileState(sessionPath(project));
  const result = runCliIn(project, home, ["init", "--force", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const data = parseJson(result).data;
  assert.equal(data.configAction, "unchanged");
  assert.equal(data.sessionAction, "unchanged");
  assertUnchanged(configPath(project), beforeConfig);
  assertUnchanged(sessionPath(project), beforeSession);
});

test("init --force replaces a session that pins another snapshot", (t) => {
  const { root, home, project } = sandbox(t);
  const first = buildStore(home);
  const second = buildVariant(home, root, "session");
  assert.equal(runCliIn(project, home, ["init", "--snapshot", first]).status, 0);
  const result = runCliIn(project, home, ["init", "--force", "--snapshot", second, "--json"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(parseJson(result).data.sessionAction, "replaced");
  assert.equal(readSession(project).snapshotId, second);
});

test("init --home isolates the store from the default home", (t) => {
  const { home, project } = sandbox(t);
  const id = buildStore(home);
  const result = runCliIn(project, home, ["init", "--home", home, "--snapshot", id]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readSession(project).snapshotId, id);
  assert.deepEqual(readdirSync(home).sort(), ["snapshots"]);
});

const NETWORK_REFERENCE =
  /\b(?:import|require|from)\s*\(?\s*["'](?:node:)?(?:http2?|https|dns|tls|dgram)["']|(?<![\w.$])fetch\s*\(/;

function cliSourceFiles(root) {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) return cliSourceFiles(full);
    return entry.isFile() && entry.name.endsWith(".ts") ? [full] : [];
  });
}

test("the CLI init path contains no network import or fetch", () => {
  const files = cliSourceFiles(path.join(repoRoot, "packages/cli/src"));
  assert.ok(files.length >= 6);
  for (const file of files) {
    assert.doesNotMatch(readFileSync(file, "utf8"), NETWORK_REFERENCE, file);
  }
});

const NETWORK_GUARD = `const fail = (what) => {
  throw new Error(\`network access attempted: \${what}\`);
};
globalThis.fetch = () => fail("fetch");
const net = await import("node:net");
net.Socket.prototype.connect = function () {
  fail("net.connect");
};
`;

test("init succeeds under a guard that aborts any network access", (t) => {
  const { root, home, project } = sandbox(t);
  const id = buildStore(home);
  const guard = path.join(root, "no-network.mjs");
  writeFileSync(guard, NETWORK_GUARD);
  const nodeOptions = `--import ${pathToFileURL(guard).href}`;

  // The guard is real: a fetch under the same NODE_OPTIONS fails.
  const probe = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", "await fetch('http://127.0.0.1:9/');"],
    { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: nodeOptions } },
  );
  assert.notEqual(probe.status, 0, "the guard must abort network access");
  assert.match(probe.stderr, /network access attempted: fetch/);

  const result = runCliIn(project, home, ["init", "--snapshot", id], { NODE_OPTIONS: nodeOptions });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readSession(project).snapshotId, id);
});