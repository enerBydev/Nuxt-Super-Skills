import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CONFIG_ERROR_CODES,
  CONFIG_EXIT_CODE,
  CONFIG_LIMITS,
  ConfigError,
  SESSION_ERROR_CODES,
  SESSION_ERROR_EXIT_CODES,
  SESSION_EXIT_CODES,
  SessionError,
  activateSession,
  assertPosixRelativePath,
  buildSnapshot,
  configHash,
  createSession,
  isConfigError,
  isSessionError,
  loadSession,
  parseConfigToml,
  resolveConfig,
  serializeConfig,
  serializeSession,
  sessionExitCode,
  snapshotDirectoryName,
  toPosixPath,
} from "../dist/index.js";

const CORPUS_ROOT = fileURLToPath(new URL("./fixtures/corpus/", import.meta.url));
const DIST_ENTRY = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const DIST_URL = pathToFileURL(DIST_ENTRY).href;
const FIXED_TIME = "2026-12-15T00:00:00.000Z";

let sharedRoot;
let home;
let store;
let snapshotA;
let snapshotB;

before(() => {
  sharedRoot = mkdtempSync(join(tmpdir(), "nuxt-skills-session-"));
  home = join(sharedRoot, "home");
  mkdirSync(home);
  store = join(home, "snapshots");
  snapshotA = buildSnapshot({
    corpusRoot: CORPUS_ROOT,
    storeDir: store,
    meta: { createdAt: FIXED_TIME, toolVersion: "0.0.0" },
  });
  const corpusB = join(sharedRoot, "corpus-b");
  cpSync(CORPUS_ROOT, corpusB, { recursive: true });
  appendFileSync(
    join(corpusB, "references", "nuxt-routing", "pages.md"),
    "\nAdditional verified line so snapshot B has a distinct ID.\n",
  );
  snapshotB = buildSnapshot({
    corpusRoot: corpusB,
    storeDir: store,
    meta: { createdAt: FIXED_TIME, toolVersion: "0.0.0" },
  });
  assert.notEqual(snapshotA.id, snapshotB.id);
});

after(() => {
  if (sharedRoot !== undefined) rmSync(sharedRoot, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function tempDir(t, prefix = "nuxt-skills-session-case-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function newProject(t) {
  const project = join(tempDir(t), "project");
  mkdirSync(project, { recursive: true });
  return project;
}

function configFor(project, overrides = {}, env = {}) {
  return resolveConfig({
    overrides: { home, ...overrides },
    env,
    cwd: project,
    homeDirectory: join(sharedRoot, "fake-home"),
  });
}

function activateFor(project, snapshotId, extra = {}) {
  const config = configFor(project, { snapshot: snapshotId });
  const result = activateSession({
    config,
    createdAt: FIXED_TIME,
    toolVersion: "0.0.0",
    ...extra,
  });
  return { config, result };
}

function sessionPath(project) {
  return join(project, ".nuxt-skills", "session.json");
}

function writeSession(project, text) {
  mkdirSync(join(project, ".nuxt-skills"), { recursive: true });
  writeFileSync(sessionPath(project), text);
}

function writeConfig(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function readSession(project) {
  return JSON.parse(readFileSync(sessionPath(project), "utf8"));
}

function copyStore(t) {
  const copyHome = join(tempDir(t), "home");
  mkdirSync(copyHome);
  cpSync(store, join(copyHome, "snapshots"), { recursive: true });
  return copyHome;
}

function tamperSnapshot(directory) {
  const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
  const unit = manifest.units.find((entry) => entry.kind === "skill") ?? manifest.units[0];
  assert.ok(unit, "the snapshot has a unit to tamper with");
  appendFileSync(join(directory, unit.path), "\ntampered\n");
}

function expectConfigError(fn, code, check = () => {}) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof ConfigError, `expected ConfigError, got ${String(error)}`);
    assert.ok(isConfigError(error));
    assert.equal(error.code, code);
    check(error);
    return error;
  }
  return assert.fail(`expected ${code} to be thrown`);
}

function expectSessionError(fn, code, check = () => {}) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof SessionError, `expected SessionError, got ${String(error)}`);
    assert.ok(isSessionError(error));
    assert.equal(error.code, code);
    check(error);
    return error;
  }
  return assert.fail(`expected ${code} to be thrown`);
}

function validSessionObject(config) {
  return {
    schemaVersion: 1,
    snapshotId: snapshotA.id,
    createdAt: FIXED_TIME,
    toolVersion: "0.0.0",
    configHash: config.configHash,
  };
}

/* ------------------------------------------------------------------ */
/* Configuration resolution                                            */
/* ------------------------------------------------------------------ */

test("config defaults resolve the documented paths", (t) => {
  const project = newProject(t);
  const fakeHome = join(sharedRoot, "fake-home-defaults");
  const config = resolveConfig({ env: {}, cwd: project, homeDirectory: fakeHome });
  assert.equal(config.schemaVersion, 1);
  assert.equal(config.home, join(fakeHome, ".nuxt-skills"));
  assert.equal(config.projectRoot, project);
  assert.equal(config.userConfigPath, join(fakeHome, ".nuxt-skills", "config.toml"));
  assert.equal(config.projectConfigPath, join(project, "nuxt-skills.toml"));
  assert.equal(config.sessionFile, join(project, ".nuxt-skills", "session.json"));
  assert.equal(config.snapshotStore, join(fakeHome, ".nuxt-skills", "snapshots"));
  assert.equal(config.configPath, null);
  assert.equal(config.snapshotId, null);
  assert.deepEqual(config.origins, {
    home: "default",
    config: "none",
    snapshot: "none",
    store: "default",
  });
  assert.ok(Object.isFrozen(config));
  assert.ok(Object.isFrozen(config.origins));
});

test("explicit overrides beat environment, project, user and defaults", (t) => {
  const project = newProject(t);
  const userConfig = join(home, "config.toml");
  writeConfig(userConfig, `snapshot = "${snapshotA.id}"\nstore = "user-store"\n`);
  t.after(() => rmSync(userConfig, { force: true }));
  writeConfig(join(project, "nuxt-skills.toml"), `snapshot = "${snapshotB.id}"\nstore = "project-store"\n`);
  const flagHome = join(sharedRoot, "flag-home");
  const flagSnapshot = `sha256:${"d".repeat(64)}`;
  const config = configFor(project, { home: flagHome, snapshot: flagSnapshot }, {
    NUXT_SKILLS_HOME: join(sharedRoot, "env-home"),
    NUXT_SKILLS_SNAPSHOT: `sha256:${"c".repeat(64)}`,
  });
  assert.equal(config.home, flagHome);
  assert.equal(config.snapshotId, flagSnapshot);
  assert.equal(config.snapshotStore, join(flagHome, "project-store"));
  assert.deepEqual(config.origins, {
    home: "flag",
    config: "project",
    snapshot: "flag",
    store: "project",
  });
});

test("environment beats both config files and defaults", (t) => {
  const project = newProject(t);
  const userConfig = join(home, "config.toml");
  writeConfig(userConfig, `snapshot = "${snapshotA.id}"\n`);
  t.after(() => rmSync(userConfig, { force: true }));
  writeConfig(join(project, "nuxt-skills.toml"), `snapshot = "${snapshotB.id}"\n`);
  const envSnapshot = `sha256:${"e".repeat(64)}`;
  const config = configFor(project, {}, { NUXT_SKILLS_SNAPSHOT: envSnapshot });
  assert.equal(config.snapshotId, envSnapshot);
  assert.equal(config.origins.snapshot, "environment");
});

test("project config beats user config", (t) => {
  const project = newProject(t);
  writeConfig(join(project, "nuxt-skills.toml"), `snapshot = "${snapshotB.id}"\n`);
  const userConfig = join(home, "config.toml");
  writeConfig(userConfig, `snapshot = "${snapshotA.id}"\n`);
  t.after(() => rmSync(userConfig, { force: true }));
  const config = configFor(project, {}, {});
  assert.equal(config.snapshotId, snapshotB.id);
  assert.equal(config.origins.snapshot, "project");
  assert.equal(config.configPath, join(project, "nuxt-skills.toml"));
  assert.equal(config.origins.config, "project");
});

test("user config applies when the project config is absent", (t) => {
  const project = newProject(t);
  const userConfig = join(home, "config.toml");
  writeConfig(userConfig, `snapshot = "${snapshotA.id}"\nstore = "user-store"\n`);
  t.after(() => rmSync(userConfig, { force: true }));
  const config = configFor(project, {}, {});
  assert.equal(config.snapshotId, snapshotA.id);
  assert.equal(config.origins.snapshot, "user");
  assert.equal(config.snapshotStore, join(home, "user-store"));
  assert.equal(config.origins.store, "user");
  assert.equal(config.configPath, userConfig);
  assert.equal(config.origins.config, "user");
});

test("an explicit config file replaces project and user files", (t) => {
  const project = newProject(t);
  writeConfig(join(project, "nuxt-skills.toml"), `snapshot = "${snapshotA.id}"\n`);
  const userConfig = join(home, "config.toml");
  writeConfig(userConfig, `snapshot = "${snapshotA.id}"\n`);
  t.after(() => rmSync(userConfig, { force: true }));
  const explicit = join(tempDir(t), "explicit.toml");
  writeConfig(explicit, `snapshot = "${snapshotB.id}"\nstore = "explicit-store"\n`);
  const config = configFor(project, { config: explicit }, {});
  assert.equal(config.snapshotId, snapshotB.id);
  assert.equal(config.origins.snapshot, "explicit-config");
  assert.equal(config.snapshotStore, join(home, "explicit-store"));
  assert.equal(config.origins.store, "explicit-config");
  assert.equal(config.configPath, explicit);
  assert.equal(config.origins.config, "flag");
});

test("default config files are optional but an explicit one must exist", (t) => {
  const project = newProject(t);
  assert.doesNotThrow(() => configFor(project, {}, {}));
  expectConfigError(
    () => configFor(project, { config: join(project, "missing.toml") }, {}),
    "CONFIG_NOT_FOUND",
    (error) => assert.equal(error.source, "flag"),
  );
});

test("environment input is isolated from process.env and never mutated", (t) => {
  const project = newProject(t);
  const previousHome = process.env["NUXT_SKILLS_HOME"];
  const previousSnapshot = process.env["NUXT_SKILLS_SNAPSHOT"];
  process.env["NUXT_SKILLS_HOME"] = join(sharedRoot, "leaked-home");
  process.env["NUXT_SKILLS_SNAPSHOT"] = snapshotA.id;
  try {
    const env = Object.freeze({});
    const fakeHome = join(sharedRoot, "fake-home-isolation");
    const config = resolveConfig({ env, cwd: project, homeDirectory: fakeHome });
    assert.equal(config.home, join(fakeHome, ".nuxt-skills"));
    assert.equal(config.snapshotId, null);
    assert.deepEqual(env, {});
    assert.deepEqual(Object.keys(env), []);
  } finally {
    if (previousHome === undefined) delete process.env["NUXT_SKILLS_HOME"];
    else process.env["NUXT_SKILLS_HOME"] = previousHome;
    if (previousSnapshot === undefined) delete process.env["NUXT_SKILLS_SNAPSHOT"];
    else process.env["NUXT_SKILLS_SNAPSHOT"] = previousSnapshot;
  }
});

test("empty environment variables are treated as unset", (t) => {
  const project = newProject(t);
  const fakeHome = join(sharedRoot, "fake-home-empty-env");
  const config = resolveConfig({
    env: { NUXT_SKILLS_HOME: "", NUXT_SKILLS_SNAPSHOT: "" },
    cwd: project,
    homeDirectory: fakeHome,
  });
  assert.equal(config.home, join(fakeHome, ".nuxt-skills"));
  assert.equal(config.snapshotId, null);
  assert.equal(config.origins.home, "default");
});

test("path overrides reject NUL and control characters", (t) => {
  const project = newProject(t);
  expectConfigError(
    () => configFor(project, { home: "bad\0home" }, {}),
    "CONFIG_INVALID_VALUE",
  );
  expectConfigError(
    () => configFor(project, { home: "bad\nhome" }, {}),
    "CONFIG_INVALID_VALUE",
  );
  expectConfigError(
    () => configFor(project, { snapshot: "not-a-snapshot" }, {}),
    "CONFIG_INVALID_VALUE",
  );
  expectConfigError(
    () => configFor(project, {}, { NUXT_SKILLS_SNAPSHOT: "sha256:xyz" }),
    "CONFIG_INVALID_VALUE",
  );
});

test("resolveConfig rejects malformed option records", () => {
  expectConfigError(() => resolveConfig(null), "CONFIG_INVALID_VALUE");
  expectConfigError(() => resolveConfig({ env: 42 }), "CONFIG_INVALID_VALUE");
  expectConfigError(() => resolveConfig({ overrides: null }), "CONFIG_INVALID_VALUE");
});

test("serialized config is deterministic and uses POSIX separators", (t) => {
  const project = newProject(t);
  const options = {
    overrides: { home, snapshot: snapshotA.id },
    env: {},
    cwd: project,
    homeDirectory: join(sharedRoot, "fake-home-serialization"),
  };
  const first = resolveConfig(options);
  const second = resolveConfig(options);
  const text = serializeConfig(first);
  assert.equal(text, serializeConfig(second));
  assert.ok(!text.includes("\\"), "serialized paths never contain a backslash");
  assert.ok(text.startsWith('{"configHash":'), "canonical JSON sorts keys");
  const parsed = JSON.parse(text);
  assert.equal(parsed.snapshotId, snapshotA.id);
  assert.equal(parsed.sessionFile, first.sessionFile);
  assert.deepEqual(parsed.origins, first.origins);
  assert.equal(toPosixPath("C:\\Users\\dev\\file.json"), "C:/Users/dev/file.json");
  assert.equal(toPosixPath("/already/posix"), "/already/posix");
});

test("configHash is deterministic and covers the storage identity", (t) => {
  const project = newProject(t);
  const sessionFile = join(project, ".nuxt-skills", "session.json");
  const input = { home, snapshotStore: join(home, "snapshots"), sessionFile };
  assert.equal(configHash(input), configHash({ ...input }));
  assert.notEqual(configHash(input), configHash({ ...input, home: join(sharedRoot, "other-home") }));
  assert.notEqual(configHash(input), configHash({ ...input, snapshotStore: join(home, "other") }));
  assert.notEqual(
    configHash(input),
    configHash({ ...input, sessionFile: join(sharedRoot, "other", "session.json") }),
  );
  assert.throws(
    () => configHash({ ...input, home: "relative" }),
    (error) => error instanceof ConfigError && error.code === "CONFIG_INVALID_VALUE",
  );
  const configA = configFor(project, { snapshot: snapshotA.id });
  const configB = configFor(project, { snapshot: snapshotB.id });
  assert.equal(configA.configHash, configB.configHash, "the pin is not part of the storage identity");
  const other = resolveConfig({
    overrides: { home: join(sharedRoot, "other-home") },
    env: {},
    cwd: project,
    homeDirectory: join(sharedRoot, "fake-home-hash"),
  });
  assert.notEqual(configA.configHash, other.configHash);
});

/* ------------------------------------------------------------------ */
/* Config file subset                                                  */
/* ------------------------------------------------------------------ */

test("the documented TOML subset parses comments, CRLF, BOM and hidden stores", () => {
  const text = `\uFEFF# full-line comment\r\nsnapshot = "${snapshotA.id}" # trailing\r\nstore = ".snapshots"\r\n`;
  const values = parseConfigToml(text);
  assert.equal(values.snapshot, snapshotA.id);
  assert.equal(values.store, ".snapshots");
  assert.ok(Object.isFrozen(values));
  assert.deepEqual(parseConfigToml(""), { snapshot: null, store: null });
  assert.deepEqual(parseConfigToml("# only a comment\n\n"), { snapshot: null, store: null });
});

test("malformed config syntax is rejected", () => {
  const cases = [
    ["snapshot\n", "CONFIG_MALFORMED"],
    ['= "x"\n', "CONFIG_MALFORMED"],
    ['snapshot = "unterminated\n', "CONFIG_MALFORMED"],
    ['snapshot = "a" "b"\n', "CONFIG_MALFORMED"],
    ['snapshot\t= "x"\n', "CONFIG_MALFORMED"],
    ['1bad = "x"\n', "CONFIG_MALFORMED"],
    ['snapshot = "a\0b"\n', "CONFIG_INVALID_ENCODING"],
  ];
  for (const [text, code] of cases) {
    expectConfigError(() => parseConfigToml(text), code);
  }
});

test("unsupported TOML constructs are rejected, not ignored", () => {
  const cases = [
    "[section]\n",
    'snapshot = ["a"]\n',
    "snapshot = true\n",
    "snapshot = 1\n",
    "snapshot = 'literal'\n",
    'snapshot = """multi"""\n',
    'a.b = "x"\n',
    'snapshot = { a = "b" }\n',
    'snapshot = "escaped\\nvalue"\n',
  ];
  for (const text of cases) {
    expectConfigError(() => parseConfigToml(text), "CONFIG_UNSUPPORTED_SYNTAX");
  }
});

test("duplicate, unknown and prototype keys are rejected", () => {
  expectConfigError(
    () => parseConfigToml(`snapshot = "${snapshotA.id}"\nsnapshot = "${snapshotA.id}"\n`),
    "CONFIG_DUPLICATE_KEY",
    (error) => {
      assert.equal(error.line, 2);
      assert.equal(error.field, "snapshot");
    },
  );
  expectConfigError(() => parseConfigToml('home = "/tmp"\n'), "CONFIG_UNKNOWN_FIELD");
  for (const key of ["__proto__", "constructor", "prototype"]) {
    expectConfigError(() => parseConfigToml(`${key} = "x"\n`), "CONFIG_FORBIDDEN_KEY");
  }
});

test("invalid field values are rejected", () => {
  for (const value of ["sha256:xyz", "abc", "", "sha256:" + "A".repeat(64)]) {
    expectConfigError(
      () => parseConfigToml(`snapshot = "${value}"\n`),
      "CONFIG_INVALID_VALUE",
    );
  }
  expectConfigError(() => parseConfigToml("store = 1\n"), "CONFIG_UNSUPPORTED_SYNTAX");
});

test("unsafe store paths are rejected with the file line", () => {
  const cases = [
    "../escape",
    "/absolute",
    "a/../b",
    "a//b",
    "a/./b",
    "a b",
    "",
    ".",
    "..",
    "a/",
  ];
  for (const value of cases) {
    expectConfigError(
      () => parseConfigToml(`store = "${value}"\n`),
      "CONFIG_UNSAFE_PATH",
      (error) => {
        assert.equal(error.line, 1);
        assert.equal(error.field, "store");
      },
    );
  }
});

test("config documents are bounded", () => {
  expectConfigError(
    () => parseConfigToml("#".repeat(CONFIG_LIMITS.maxConfigBytes + 1)),
    "CONFIG_TOO_LARGE",
  );
  expectConfigError(
    () => parseConfigToml("snapshot = \"" + "a".repeat(CONFIG_LIMITS.maxStringLength + 1) + "\"\n"),
    "CONFIG_INVALID_VALUE",
  );
});

test("config files reject symlinks, directories and invalid UTF-8", (t) => {
  const project = newProject(t);
  const target = join(tempDir(t), "target.toml");
  writeConfig(target, `snapshot = "${snapshotA.id}"\n`);
  symlinkSync(target, join(project, "nuxt-skills.toml"));
  expectConfigError(() => configFor(project, {}, {}), "CONFIG_SYMLINK_NOT_ALLOWED");

  rmSync(join(project, "nuxt-skills.toml"));
  mkdirSync(join(project, "nuxt-skills.toml"));
  expectConfigError(() => configFor(project, {}, {}), "CONFIG_NOT_REGULAR_FILE");

  rmSync(join(project, "nuxt-skills.toml"), { recursive: true });
  writeFileSync(join(project, "nuxt-skills.toml"), Buffer.from([0x73, 0xff, 0x0a]));
  expectConfigError(() => configFor(project, {}, {}), "CONFIG_INVALID_ENCODING");
});

test("a symlinked user config is rejected too", (t) => {
  const project = newProject(t);
  const fakeHome = join(sharedRoot, "fake-home-user-symlink");
  const userConfig = join(fakeHome, ".nuxt-skills", "config.toml");
  mkdirSync(dirname(userConfig), { recursive: true });
  const target = join(tempDir(t), "target.toml");
  writeConfig(target, `snapshot = "${snapshotA.id}"\n`);
  symlinkSync(target, userConfig);
  expectConfigError(
    () => resolveConfig({ env: {}, cwd: project, homeDirectory: fakeHome }),
    "CONFIG_SYMLINK_NOT_ALLOWED",
    (error) => assert.equal(error.source, "user"),
  );
});

/* ------------------------------------------------------------------ */
/* Session document                                                    */
/* ------------------------------------------------------------------ */

test("createSession pins the requested snapshot without writing", (t) => {
  const project = newProject(t);
  const config = configFor(project, { snapshot: snapshotA.id });
  const session = createSession({ config, createdAt: FIXED_TIME, toolVersion: "0.0.0" });
  assert.equal(session.snapshotId, snapshotA.id);
  assert.equal(session.schemaVersion, 1);
  assert.equal(session.createdAt, FIXED_TIME);
  assert.equal(session.toolVersion, "0.0.0");
  assert.equal(session.configHash, config.configHash);
  assert.ok(Object.isFrozen(session));
  assert.deepEqual(readdirSync(project), []);
});

test("createSession prefers an explicit snapshot over the configured pin", (t) => {
  const project = newProject(t);
  const config = configFor(project, { snapshot: snapshotA.id });
  const session = createSession({
    config,
    snapshotId: snapshotB.id,
    createdAt: FIXED_TIME,
    toolVersion: "0.0.0",
  });
  assert.equal(session.snapshotId, snapshotB.id);
});

test("createSession requires a snapshot and validates its inputs", (t) => {
  const project = newProject(t);
  const config = configFor(project, {}, {});
  expectSessionError(
    () => createSession({ config, createdAt: FIXED_TIME, toolVersion: "0.0.0" }),
    "SESSION_INPUT_INVALID",
  );
  expectSessionError(
    () => createSession({ config, snapshotId: "sha256:xyz", createdAt: FIXED_TIME }),
    "SESSION_INPUT_INVALID",
  );
  expectSessionError(
    () => createSession({ config: null }),
    "SESSION_INPUT_INVALID",
  );
  const pinned = configFor(project, { snapshot: snapshotA.id });
  expectSessionError(
    () => createSession({ config: pinned, createdAt: "2026-02-30T00:00:00.000Z" }),
    "SESSION_INPUT_INVALID",
  );
  expectSessionError(
    () => createSession({ config: pinned, toolVersion: "x".repeat(65) }),
    "SESSION_INPUT_INVALID",
  );
});

test("createSession reports a missing snapshot as unavailable", (t) => {
  const project = newProject(t);
  const config = configFor(project, { snapshot: `sha256:${"f".repeat(64)}` });
  expectSessionError(
    () => createSession({ config, createdAt: FIXED_TIME }),
    "SESSION_SNAPSHOT_UNAVAILABLE",
    (error) => assert.equal(sessionExitCode(error), 5),
  );
});

test("createSession rejects a tampered snapshot with exit 4", (t) => {
  const project = newProject(t);
  const copyHome = copyStore(t);
  tamperSnapshot(join(copyHome, "snapshots", snapshotDirectoryName(snapshotA.id)));
  const config = configFor(project, { home: copyHome, snapshot: snapshotA.id });
  expectSessionError(
    () => createSession({ config, createdAt: FIXED_TIME }),
    "SESSION_SNAPSHOT_INVALID",
    (error) => {
      assert.equal(sessionExitCode(error), 4);
      assert.ok(error.details.snapshotCode, "the underlying snapshot code is kept");
    },
  );
});

test("activateSession publishes a canonical exclusive session file", (t) => {
  const project = newProject(t);
  const { config, result } = activateFor(project, snapshotA.id);
  const path = sessionPath(project);
  assert.deepEqual(readdirSync(join(project, ".nuxt-skills")), ["session.json"]);
  assert.equal(readFileSync(path, "utf8"), serializeSession(result.session));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(result.sessionFile, path);
  assert.equal(result.previousSnapshotId, null);
  assert.ok(Object.isFrozen(result));
  const parsed = readSession(project);
  assert.deepEqual(Object.keys(parsed).sort(), [
    "configHash",
    "createdAt",
    "schemaVersion",
    "snapshotId",
    "toolVersion",
  ]);
  assert.equal(parsed.configHash, config.configHash);
});

test("activation replaces the file atomically instead of writing in place", (t) => {
  const project = newProject(t);
  activateFor(project, snapshotA.id);
  const before = statSync(sessionPath(project));
  activateFor(project, snapshotB.id);
  const after = statSync(sessionPath(project));
  assert.notEqual(after.ino, before.ino, "a rename publishes a new inode");
  assert.equal(readSession(project).snapshotId, snapshotB.id);
  assert.deepEqual(readdirSync(join(project, ".nuxt-skills")), ["session.json"]);
});

test("loaded sessions are frozen and activation never mutates them", (t) => {
  const project = newProject(t);
  activateFor(project, snapshotA.id);
  const loaded = loadSession(configFor(project, {}, {}));
  assert.ok(Object.isFrozen(loaded));
  assert.throws(() => {
    loaded.snapshotId = snapshotB.id;
  }, TypeError);
  activateFor(project, snapshotB.id);
  assert.equal(loaded.snapshotId, snapshotA.id);
  assert.equal(loadSession(configFor(project, {}, {})).snapshotId, snapshotB.id);
});

test("rollback re-activates a previous snapshot", (t) => {
  const project = newProject(t);
  assert.equal(activateFor(project, snapshotA.id).result.previousSnapshotId, null);
  assert.equal(activateFor(project, snapshotB.id).result.previousSnapshotId, snapshotA.id);
  const rollback = activateFor(project, snapshotA.id);
  assert.equal(rollback.result.previousSnapshotId, snapshotB.id);
  assert.equal(readSession(project).snapshotId, snapshotA.id);
  assert.equal(loadSession(configFor(project, {}, {})).snapshotId, snapshotA.id);
});

test("activation verifies first and preserves the old session on failure", (t) => {
  const project = newProject(t);
  const copyHome = copyStore(t);
  const configA = configFor(project, { home: copyHome, snapshot: snapshotA.id });
  activateSession({ config: configA, createdAt: FIXED_TIME, toolVersion: "0.0.0" });
  const before = readFileSync(sessionPath(project));
  tamperSnapshot(join(copyHome, "snapshots", snapshotDirectoryName(snapshotB.id)));
  const configB = configFor(project, { home: copyHome, snapshot: snapshotB.id });
  expectSessionError(
    () => activateSession({ config: configB, createdAt: FIXED_TIME, toolVersion: "0.0.0" }),
    "SESSION_SNAPSHOT_INVALID",
  );
  assert.deepEqual(readFileSync(sessionPath(project)), before);
  assert.equal(readSession(project).snapshotId, snapshotA.id);
});

test("a missing session is unavailable (exit 5)", (t) => {
  const project = newProject(t);
  expectSessionError(
    () => loadSession(configFor(project, {}, {})),
    "SESSION_NOT_FOUND",
    (error) => assert.equal(sessionExitCode(error), 5),
  );
});

test("a corrupt session fails closed with exit 4 and never falls back", (t) => {
  const project = newProject(t);
  writeSession(project, '{"schemaVersion":1,');
  expectSessionError(
    () => loadSession(configFor(project, { snapshot: snapshotB.id }, {})),
    "SESSION_MALFORMED",
    (error) => assert.equal(sessionExitCode(error), 4),
  );
});

test("a missing pinned snapshot is unavailable and never falls back", (t) => {
  const project = newProject(t);
  const copyHome = copyStore(t);
  const config = configFor(project, { home: copyHome, snapshot: snapshotA.id });
  activateSession({ config, createdAt: FIXED_TIME, toolVersion: "0.0.0" });
  rmSync(join(copyHome, "snapshots", snapshotDirectoryName(snapshotA.id)), {
    recursive: true,
    force: true,
  });
  assert.ok(statSync(join(copyHome, "snapshots", snapshotDirectoryName(snapshotB.id))).isDirectory());
  expectSessionError(
    () => loadSession(configFor(project, { home: copyHome }, {})),
    "SESSION_SNAPSHOT_UNAVAILABLE",
    (error) => assert.equal(sessionExitCode(error), 5),
  );
});

test("malformed, unknown, duplicate, prototype and invalid session documents are rejected", (t) => {
  const project = newProject(t);
  const config = configFor(project, {}, {});
  const valid = validSessionObject(config);
  const validText = serializeSession(valid);
  const cases = [
    ["not JSON", "{", "SESSION_MALFORMED"],
    ["array", "[]", "SESSION_MALFORMED"],
    ["null", "null", "SESSION_MALFORMED"],
    ["missing field", JSON.stringify({ ...valid, configHash: undefined }), "SESSION_MISSING_FIELD"],
    ["unknown field", JSON.stringify({ ...valid, extra: true }), "SESSION_UNKNOWN_FIELD"],
    ["unsupported version", JSON.stringify({ ...valid, schemaVersion: 2 }), "SESSION_UNSUPPORTED_VERSION"],
    ["bad snapshotId", JSON.stringify({ ...valid, snapshotId: "sha256:xyz" }), "SESSION_INVALID_FIELD"],
    ["bad createdAt", JSON.stringify({ ...valid, createdAt: "2026-02-30T00:00:00.000Z" }), "SESSION_INVALID_FIELD"],
    ["bad toolVersion", JSON.stringify({ ...valid, toolVersion: " bad " }), "SESSION_INVALID_FIELD"],
    ["bad configHash", JSON.stringify({ ...valid, configHash: "nope" }), "SESSION_INVALID_FIELD"],
    [
      "duplicate key",
      validText.replace('"schemaVersion":1', '"schemaVersion":1,"schemaVersion":1'),
      "SESSION_DUPLICATE_KEY",
    ],
    [
      "prototype key",
      validText.replace('{"configHash"', '{"__proto__":{"polluted":true},"configHash"'),
      "SESSION_UNSAFE_KEY",
    ],
  ];
  for (const [label, text, code] of cases) {
    writeSession(project, text);
    expectSessionError(() => loadSession(config), code, (error) => {
      assert.equal(sessionExitCode(error), 4, label);
    });
  }
});

test("session encoding is strict", (t) => {
  const project = newProject(t);
  const config = configFor(project, {}, {});
  writeSession(project, Buffer.from([0x7b, 0xff, 0x7d]));
  expectSessionError(() => loadSession(config), "SESSION_INVALID_ENCODING");
  writeSession(project, JSON.stringify(validSessionObject(config)) + "\0");
  expectSessionError(() => loadSession(config), "SESSION_INVALID_ENCODING");
});

test("a configHash mismatch is rejected with exit 4", (t) => {
  const first = newProject(t);
  const second = newProject(t);
  activateFor(first, snapshotA.id);
  const configSecond = configFor(second, {}, {});
  expectSessionError(
    () => loadSession(configSecond),
    "SESSION_NOT_FOUND",
  );
  mkdirSync(join(second, ".nuxt-skills"), { recursive: true });
  writeFileSync(sessionPath(second), readFileSync(sessionPath(first)));
  expectSessionError(
    () => loadSession(configSecond),
    "SESSION_CONFIG_MISMATCH",
    (error) => assert.equal(sessionExitCode(error), 4),
  );
});

test("an explicit snapshot override must agree with the pin", (t) => {
  const project = newProject(t);
  activateFor(project, snapshotA.id);
  expectSessionError(
    () => loadSession(configFor(project, { snapshot: snapshotB.id }, {})),
    "SESSION_SNAPSHOT_MISMATCH",
    (error) => assert.equal(sessionExitCode(error), 4),
  );
  assert.equal(loadSession(configFor(project, { snapshot: snapshotA.id }, {})).snapshotId, snapshotA.id);
});

test("symlinked session entries are rejected", (t) => {
  const project = newProject(t);
  const outside = tempDir(t);
  mkdirSync(join(outside, "session"), { recursive: true });
  symlinkSync(join(outside, "session"), join(project, ".nuxt-skills"));
  expectSessionError(
    () => loadSession(configFor(project, {}, {})),
    "SESSION_SYMLINK_NOT_ALLOWED",
  );

  const second = newProject(t);
  mkdirSync(join(second, ".nuxt-skills"), { recursive: true });
  const target = join(outside, "session.json");
  writeFileSync(target, serializeSession(validSessionObject(configFor(second, {}, {}))));
  symlinkSync(target, sessionPath(second));
  expectSessionError(
    () => loadSession(configFor(second, {}, {})),
    "SESSION_SYMLINK_NOT_ALLOWED",
  );
});

test("a session path that is not a regular file is rejected", (t) => {
  const project = newProject(t);
  mkdirSync(sessionPath(project), { recursive: true });
  expectSessionError(
    () => loadSession(configFor(project, {}, {})),
    "SESSION_NOT_REGULAR",
  );
});

test("a symlinked snapshot store is rejected", (t) => {
  const project = newProject(t);
  const fakeHome = join(tempDir(t), "home");
  mkdirSync(fakeHome);
  symlinkSync(store, join(fakeHome, "snapshots"));
  const config = resolveConfig({
    overrides: { home: fakeHome, snapshot: snapshotA.id },
    env: {},
    cwd: project,
    homeDirectory: join(sharedRoot, "fake-home"),
  });
  expectSessionError(
    () => createSession({ config, createdAt: FIXED_TIME }),
    "SESSION_SYMLINK_NOT_ALLOWED",
  );
});

test("forged config paths outside their roots are rejected", (t) => {
  const project = newProject(t);
  activateFor(project, snapshotA.id);
  const config = configFor(project, {}, {});
  const forgedSession = { ...config, sessionFile: join(sharedRoot, "elsewhere", "session.json") };
  expectSessionError(() => loadSession(forgedSession), "SESSION_UNSAFE_PATH");
  const forgedStore = { ...config, snapshotStore: join(sharedRoot, "outside-store") };
  expectSessionError(() => loadSession(forgedStore), "SESSION_UNSAFE_PATH");
});

/* ------------------------------------------------------------------ */
/* Isolation and concurrency                                           */
/* ------------------------------------------------------------------ */

test("a symlinked project root is resolved without escaping it", (t) => {
  const root = tempDir(t);
  const realProject = join(root, "real-project");
  mkdirSync(realProject);
  const linkedProject = join(root, "linked-project");
  symlinkSync(realProject, linkedProject);
  const config = resolveConfig({
    overrides: { home, snapshot: snapshotA.id },
    env: {},
    cwd: linkedProject,
    homeDirectory: join(sharedRoot, "fake-home"),
  });
  assert.equal(config.projectRoot, linkedProject, "the configured path is kept lexically");
  const result = activateSession({ config, createdAt: FIXED_TIME, toolVersion: "0.0.0" });
  assert.ok(existsSync(join(realProject, ".nuxt-skills", "session.json")));
  assert.equal(result.sessionFile, join(realProject, ".nuxt-skills", "session.json"));
  assert.equal(loadSession(config).snapshotId, snapshotA.id);
});

test("hidden path segments are opt-in and never weaken the traversal rules", () => {
  assert.equal(
    assertPosixRelativePath(".nuxt-skills/session.json", { allowHiddenSegments: true }),
    ".nuxt-skills/session.json",
  );
  assert.throws(
    () => assertPosixRelativePath(".nuxt-skills/session.json"),
    (error) => error.code === "UNSAFE_PATH",
  );
  for (const bad of ["../x", ".", "..", "a/../b", "a//b", "/abs", "a\\b"]) {
    assert.throws(
      () => assertPosixRelativePath(bad, { allowHiddenSegments: true }),
      (error) => error.code === "UNSAFE_PATH",
      bad,
    );
  }
});

test("interleaved sessions with different snapshots share no state", (t) => {
  const first = newProject(t);
  const second = newProject(t);
  activateFor(first, snapshotA.id);
  activateFor(second, snapshotB.id);
  const configFirst = configFor(first, {}, {});
  const configSecond = configFor(second, {}, {});
  for (let index = 0; index < 25; index += 1) {
    const left = loadSession(configFirst);
    const right = loadSession(configSecond);
    assert.equal(left.snapshotId, snapshotA.id);
    assert.equal(right.snapshotId, snapshotB.id);
    assert.notEqual(left.configHash, right.configHash);
  }
  const createdA = createSession({
    config: configFor(first, { snapshot: snapshotA.id }, {}),
    createdAt: FIXED_TIME,
    toolVersion: "0.0.0",
  });
  const createdB = createSession({
    config: configFor(second, { snapshot: snapshotB.id }, {}),
    createdAt: FIXED_TIME,
    toolVersion: "0.0.0",
  });
  assert.equal(createdA.snapshotId, snapshotA.id);
  assert.equal(createdB.snapshotId, snapshotB.id);
});

const ACTIVATION_SCRIPT = String.raw`
import { resolveConfig, activateSession } from "__DIST__";
const [home, project, snapshot] = process.argv.slice(1);
const config = resolveConfig({ overrides: { home, snapshot }, env: {}, cwd: project });
activateSession({ config, createdAt: "${FIXED_TIME}", toolVersion: "0.0.0" });
`;

const WATCHER_SCRIPT = String.raw`
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const [file, stopFile, reportFile] = process.argv.slice(1);
const started = Date.now();
let reads = 0;
let invalid = 0;
while (!existsSync(stopFile) && Date.now() - started < 20000) {
  try {
    const text = readFileSync(file, "utf8");
    reads += 1;
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      invalid += 1;
      continue;
    }
    const keys =
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.keys(value).sort().join(",")
        : "";
    if (
      keys !== "configHash,createdAt,schemaVersion,snapshotId,toolVersion" ||
      value.schemaVersion !== 1 ||
      typeof value.snapshotId !== "string" ||
      !/^sha256:[0-9a-f]{64}$/.test(value.snapshotId) ||
      typeof value.createdAt !== "string" ||
      typeof value.toolVersion !== "string" ||
      !/^[0-9a-f]{64}$/.test(value.configHash)
    ) {
      invalid += 1;
    }
  } catch (error) {
    if (error.code !== "ENOENT") invalid += 1;
  }
}
writeFileSync(reportFile, JSON.stringify({ reads, invalid }));
`;

function waitForExit(child) {
  return new Promise((resolve) => {
    let stderr = "";
    if (child.stderr) child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("exit", (code, signal) => resolve({ code, signal, stderr }));
  });
}

function runActivation(homeDirectory, project, snapshotId) {
  return spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      ACTIVATION_SCRIPT.replace("__DIST__", DIST_URL),
      homeDirectory,
      project,
      snapshotId,
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
}

function startWatcher(file, stopFile, reportFile) {
  return spawn(
    process.execPath,
    ["--input-type=module", "-e", WATCHER_SCRIPT, file, stopFile, reportFile],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
}

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

test("concurrent activations of distinct session files both succeed", async (t) => {
  const root = tempDir(t);
  const first = join(root, "first");
  const second = join(root, "second");
  mkdirSync(first);
  mkdirSync(second);
  const results = await Promise.all([
    waitForExit(runActivation(home, first, snapshotA.id)),
    waitForExit(runActivation(home, second, snapshotB.id)),
  ]);
  for (const result of results) assert.equal(result.code, 0, result.stderr);
  assert.equal(readSession(first).snapshotId, snapshotA.id);
  assert.equal(readSession(second).snapshotId, snapshotB.id);
});

test("concurrent activations of one file converge on one complete session", async (t) => {
  const project = newProject(t);
  activateFor(project, snapshotA.id);
  const working = tempDir(t);
  const stopFile = join(working, "stop");
  const reportFile = join(working, "report.json");
  const watcher = startWatcher(sessionPath(project), stopFile, reportFile);
  await delay(100);
  const children = [
    runActivation(home, project, snapshotA.id),
    runActivation(home, project, snapshotB.id),
    runActivation(home, project, snapshotA.id),
    runActivation(home, project, snapshotB.id),
  ];
  const results = await Promise.all(children.map((child) => waitForExit(child)));
  for (const result of results) assert.equal(result.code, 0, result.stderr);
  writeFileSync(stopFile, "");
  const watcherResult = await waitForExit(watcher);
  assert.equal(watcherResult.code, 0, watcherResult.stderr);
  const report = JSON.parse(readFileSync(reportFile, "utf8"));
  assert.ok(report.reads > 0, "the watcher observed the session");
  assert.equal(report.invalid, 0, "every observed state was a complete session");
  const final = readSession(project);
  assert.ok([snapshotA.id, snapshotB.id].includes(final.snapshotId));
  assert.deepEqual(readdirSync(join(project, ".nuxt-skills")), ["session.json"]);
});

/* ------------------------------------------------------------------ */
/* Exit codes                                                          */
/* ------------------------------------------------------------------ */

const EXIT_SCRIPT = String.raw`
import { resolveConfig, loadSession, sessionExitCode } from "__DIST__";
const [home, project] = process.argv.slice(1);
try {
  const config = resolveConfig({ overrides: { home }, env: {}, cwd: project });
  loadSession(config);
  process.exit(0);
} catch (error) {
  process.exit(sessionExitCode(error));
}
`;

function runExitScript(homeDirectory, project) {
  return spawnSync(
    process.execPath,
    ["--input-type=module", "-e", EXIT_SCRIPT.replace("__DIST__", DIST_URL), homeDirectory, project],
    { encoding: "utf8" },
  );
}

test("the error-to-exit-code mapping is stable and matches API section 2", () => {
  assert.deepEqual(SESSION_EXIT_CODES, {
    OK: 0,
    INTERNAL: 1,
    USAGE: 2,
    INTEGRITY: 4,
    UNAVAILABLE: 5,
  });
  assert.equal(CONFIG_EXIT_CODE, 2);
  assert.equal(Object.keys(SESSION_ERROR_EXIT_CODES).length, SESSION_ERROR_CODES.length);
  for (const code of SESSION_ERROR_CODES) {
    assert.ok([1, 2, 4, 5].includes(SESSION_ERROR_EXIT_CODES[code]), code);
  }
  assert.equal(SESSION_ERROR_EXIT_CODES.SESSION_INPUT_INVALID, 2);
  assert.equal(SESSION_ERROR_EXIT_CODES.SESSION_NOT_FOUND, 5);
  assert.equal(SESSION_ERROR_EXIT_CODES.SESSION_SNAPSHOT_UNAVAILABLE, 5);
  assert.equal(SESSION_ERROR_EXIT_CODES.SESSION_MALFORMED, 4);
  assert.equal(SESSION_ERROR_EXIT_CODES.SESSION_CONFIG_MISMATCH, 4);
  assert.equal(SESSION_ERROR_EXIT_CODES.SESSION_SNAPSHOT_INVALID, 4);
  assert.equal(SESSION_ERROR_EXIT_CODES.SESSION_WRITE_FAILED, 1);
  assert.equal(sessionExitCode(new SessionError("SESSION_NOT_FOUND", "missing")), 5);
  assert.equal(sessionExitCode(new ConfigError("CONFIG_MALFORMED", "bad")), 2);
  assert.equal(sessionExitCode(new Error("unexpected")), 1);
  assert.ok(Object.isFrozen(SESSION_ERROR_EXIT_CODES));
  assert.equal(new Set(SESSION_ERROR_CODES).size, SESSION_ERROR_CODES.length);
  assert.equal(new Set(CONFIG_ERROR_CODES).size, CONFIG_ERROR_CODES.length);
  assert.ok(Object.isFrozen(SESSION_ERROR_CODES));
  assert.ok(Object.isFrozen(CONFIG_ERROR_CODES));
});

test("real process exit codes are 5, 4 and 2", (t) => {
  const root = tempDir(t);
  const homeDirectory = join(root, "home");
  mkdirSync(homeDirectory);

  const empty = join(root, "empty");
  mkdirSync(empty);
  assert.equal(runExitScript(homeDirectory, empty).status, 5);

  const corrupt = join(root, "corrupt");
  mkdirSync(join(corrupt, ".nuxt-skills"), { recursive: true });
  writeFileSync(join(corrupt, ".nuxt-skills", "session.json"), "{");
  assert.equal(runExitScript(homeDirectory, corrupt).status, 4);

  const badConfig = join(root, "bad-config");
  mkdirSync(badConfig);
  writeFileSync(join(badConfig, "nuxt-skills.toml"), "[table]\n");
  assert.equal(runExitScript(homeDirectory, badConfig).status, 2);
});