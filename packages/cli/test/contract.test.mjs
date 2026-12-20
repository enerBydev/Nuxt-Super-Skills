import test from "node:test";
import assert from "node:assert/strict";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CLI_VERSION,
  EXIT_CODES,
  MAX_ERROR_MESSAGE_LENGTH,
  SCHEMA_VERSION,
  boundErrorMessage,
  InternalError,
  IntegrityError,
  NotFoundError,
  ProtocolError,
  UnavailableError,
  UsageError,
  errorEnvelope,
  exitCodeFor,
  helpData,
  isExitCode,
  renderJson,
  successEnvelope,
  validateEnvelope,
  versionData,
} from "../dist/index.js";
import { buildSnapshot } from "@nuxt-skills/core";
import { cliRoot, parseJson, repoRoot, runBinary } from "../test-support/cli.mjs";
import { contractHash, unknownKeywords, validateSchema } from "../test-support/contract-schema.mjs";

const cliPackage = JSON.parse(readFileSync(path.join(cliRoot, "package.json"), "utf8"));
const srcRoot = path.join(cliRoot, "src");

function sourceFiles(root) {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.isFile() && entry.name.endsWith(".ts") ? [full] : [];
  });
}

// Lexical policy: it sees string-literal specifiers and rejects a module call
// whose first argument is not a literal, but it cannot evaluate an expression
// that is assembled before the call (for example `import("./" + name)`).
const IMPORT_PATTERNS = [
  /\bimport\s+(?:type\s+)?(?:[^"']*?\sfrom\s+)?["']([^"']+)["']/g,
  /\bexport\s+(?:type\s+)?[^"']*?\sfrom\s+["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
];
const MODULE_CALL = /\b(?:import|require)\s*\(/g;

function computedModuleCalls(source) {
  const calls = [];
  for (const match of source.matchAll(MODULE_CALL)) {
    const rest = source.slice((match.index ?? 0) + match[0].length).trimStart();
    if (!rest.startsWith('"') && !rest.startsWith("'")) calls.push(match[0]);
  }
  return calls;
}

function importSpecifiers(source) {
  const specifiers = [];
  for (const pattern of IMPORT_PATTERNS) {
    for (const match of source.matchAll(pattern)) specifiers.push(match[1]);
  }
  return specifiers;
}

// The CLI may consume the public core entry point; it may not reach into core
// internals, and it never implements retrieval itself.
const ALLOWED_EXTERNAL = new Set([
  "@nuxt-skills/core",
  "@nuxt-skills/mcp",
  "@nuxt-skills/adapters",
  "@nuxt-skills/content",
]);

function importPolicyViolations(files) {
  const violations = [];
  for (const file of files) {
    const relative = path.relative(cliRoot, file.path);
    for (const specifier of importSpecifiers(file.source)) {
      if (specifier.startsWith("node:")) continue;
      if (ALLOWED_EXTERNAL.has(specifier)) continue;
      if (specifier.startsWith("@nuxt-skills/core/")) {
        violations.push(`${relative}: the core must be imported from its public entry point: ${specifier}`);
        continue;
      }
      if (specifier.startsWith("./") || specifier.startsWith("../")) {
        const resolved = path.resolve(path.dirname(file.path), specifier);
        if (!resolved.startsWith(`${srcRoot}${path.sep}`)) {
          violations.push(`${relative}: import escapes the CLI source: ${specifier}`);
        }
        continue;
      }
      violations.push(`${relative}: external import is not allowed in the CLI skeleton: ${specifier}`);
    }
    for (const call of computedModuleCalls(file.source)) {
      violations.push(`${relative}: computed module specifier is not statically checkable: ${call}...)`);
    }
  }
  return violations;
}

test("the exit map is the complete, frozen API §2 table", () => {
  assert.deepEqual(Object.entries(EXIT_CODES), [
    ["OK", 0],
    ["INTERNAL", 1],
    ["USAGE", 2],
    ["NOT_FOUND", 3],
    ["INTEGRITY", 4],
    ["UNAVAILABLE", 5],
    ["PROTOCOL", 6],
  ]);
  assert.ok(Object.isFrozen(EXIT_CODES));
});

test("every error class maps to its contract exit code", () => {
  const cases = [
    [new UsageError("USAGE_TEST", "usage"), EXIT_CODES.USAGE],
    [new NotFoundError("NOT_FOUND_TEST", "missing"), EXIT_CODES.NOT_FOUND],
    [new IntegrityError("INTEGRITY_TEST", "tampered"), EXIT_CODES.INTEGRITY],
    [new UnavailableError("UNAVAILABLE_TEST", "absent"), EXIT_CODES.UNAVAILABLE],
    [new ProtocolError("PROTOCOL_TEST", "bad request"), EXIT_CODES.PROTOCOL],
    [new InternalError("INTERNAL_TEST", "boom"), EXIT_CODES.INTERNAL],
  ];
  for (const [error, expected] of cases) {
    assert.equal(exitCodeFor(error), expected, error.constructor.name);
    assert.equal(errorEnvelope("probe", error).error.exitCode, expected);
  }
});

test("an unknown exit-code name from a JS embedder falls back to INTERNAL", () => {
  const error = new UsageError("USAGE_TEST", "usage");
  error.exitCodeName = "NOT_A_REAL_CODE";
  assert.equal(exitCodeFor(error), EXIT_CODES.INTERNAL);
  assert.equal(errorEnvelope("probe", error).error.exitCode, EXIT_CODES.INTERNAL);
});

test("the exit mapping is total for any thrown value", () => {
  for (const value of [new Error("boom"), "boom", undefined, null, 42, { message: "x" }]) {
    assert.equal(exitCodeFor(value), EXIT_CODES.INTERNAL);
  }
});

test("isExitCode accepts exactly the mapped codes", () => {
  for (const code of [0, 1, 2, 3, 4, 5, 6]) assert.equal(isExitCode(code), true, String(code));
  for (const code of [-1, 7, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(isExitCode(code), false, String(code));
  }
});

test("a success envelope validates and keeps the contract field order", () => {
  const envelope = successEnvelope("version", versionData("0.0.0"));
  assert.deepEqual(validateEnvelope(envelope), []);
  assert.deepEqual(Object.keys(envelope), ["schemaVersion", "command", "ok", "data"]);
  const help = successEnvelope("help", helpData("0.0.0"));
  assert.deepEqual(validateEnvelope(help), []);
  const withSnapshot = successEnvelope("snapshot", {}, `sha256:${"a".repeat(64)}`);
  assert.deepEqual(validateEnvelope(withSnapshot), []);
  assert.deepEqual(Object.keys(withSnapshot), ["schemaVersion", "command", "ok", "snapshotId", "data"]);
});

test("an error envelope validates and keeps the contract field order", () => {
  const envelope = errorEnvelope("search", new UsageError("USAGE_TEST", "bad input"));
  assert.deepEqual(validateEnvelope(envelope), []);
  assert.deepEqual(Object.keys(envelope), ["schemaVersion", "command", "ok", "error"]);
  assert.deepEqual(Object.keys(envelope.error), ["code", "message", "exitCode"]);
  assert.equal(envelope.error.exitCode, EXIT_CODES.USAGE);
});

test("an unexpected error becomes a generic INTERNAL envelope without a stack", () => {
  const envelope = errorEnvelope("probe", new Error("secret /home/user/path"));
  assert.deepEqual(validateEnvelope(envelope), []);
  assert.equal(envelope.error.code, "INTERNAL_ERROR");
  assert.equal(envelope.error.exitCode, EXIT_CODES.INTERNAL);
  assert.ok(!envelope.error.message.includes("/home/user"));
  assert.ok(!("stack" in envelope.error));
});

test("error messages are sanitized and bounded whatever their origin", () => {
  const longPath = `sources/${"a".repeat(494)}`;
  const coreStyle = new IntegrityError(
    "LOCK_INVALID_FIELD",
    `LOCK_INVALID_FIELD at ${longPath}: content_sha256 does not match the locked file list`,
  );
  const envelope = errorEnvelope("get", coreStyle);
  assert.deepEqual(validateEnvelope(envelope), []);
  assert.ok(envelope.error.message.length <= MAX_ERROR_MESSAGE_LENGTH);
  assert.ok(envelope.error.message.endsWith("…"));
  assert.ok(envelope.error.message.startsWith("LOCK_INVALID_FIELD at sources/"));

  const hostile = errorEnvelope(
    "search",
    new UsageError("USAGE_TEST", `${"a".repeat(600)}\u001b[31m\u202e`),
  );
  assert.deepEqual(validateEnvelope(hostile), []);
  assert.ok(!hostile.error.message.includes("\u001b"));
  assert.ok(!hostile.error.message.includes("\u202e"));

  const astral = errorEnvelope("probe", new UsageError("USAGE_TEST", "😀".repeat(400)));
  assert.deepEqual(validateEnvelope(astral), []);
  assert.ok(astral.error.message.length <= MAX_ERROR_MESSAGE_LENGTH);

  assert.equal(boundErrorMessage("SNAPSHOT_ID_MISMATCH: short"), "SNAPSHOT_ID_MISMATCH: short");
});

test("the schema rejects contract drift", () => {
  const good = errorEnvelope("search", new UsageError("USAGE_TEST", "bad input"));
  const mutations = [
    [{ ...good, schemaVersion: "2" }, /schemaVersion/],
    [{ ...good, ok: true }, /data|error/],
    [{ ...good, data: {} }, /mutually exclusive/],
    [{ ...good, command: "" }, /command/],
    [{ ...good, extra: true }, /keys/],
    [{ ...good, error: { ...good.error, exitCode: 0 } }, /exitCode/],
    [{ ...good, error: { ...good.error, exitCode: 7 } }, /exitCode/],
    [{ ...good, error: { ...good.error, exitCode: "2" } }, /exitCode/],
    [{ ...good, error: { code: "lower", message: "x", exitCode: 2 } }, /code/],
    [{ ...good, error: { ...good.error, message: "" } }, /message/],
    [{ ...good, error: { ...good.error, message: "line\nbreak" } }, /message/],
    [{ ...good, error: { ...good.error, extra: true } }, /keys/],
    [successEnvelope("help", {}, "not-a-snapshot-id"), /snapshotId/],
    [[], /object/],
    [null, /object/],
  ];
  for (const [value, pattern] of mutations) {
    assert.ok(
      validateEnvelope(value).some((violation) => pattern.test(violation)),
      `expected ${pattern} for ${JSON.stringify(value)}`,
    );
  }
});

test("rendered JSON is one document with a trailing newline", () => {
  const text = renderJson(successEnvelope("version", versionData("0.0.0")));
  assert.equal(text.split("\n").length, 2);
  assert.ok(text.endsWith("\n"));
  assert.equal(JSON.parse(text).schemaVersion, SCHEMA_VERSION);
});

test("the CLI source imports only node builtins and its own modules", () => {
  const files = sourceFiles(srcRoot).map((file) => ({ path: file, source: readFileSync(file, "utf8") }));
  assert.ok(files.length >= 5);
  assert.deepEqual(importPolicyViolations(files), []);
});

test("the import policy allows the public core entry point", () => {
  const violations = importPolicyViolations([
    {
      path: path.join(srcRoot, "probe.ts"),
      source: 'import { resolveConfig } from "@nuxt-skills/core";',
    },
  ]);
  assert.deepEqual(violations, []);
});

test("the import policy rejects core internals, escapes and computed specifiers", () => {
  const violations = importPolicyViolations([
    {
      path: path.join(srcRoot, "probe.ts"),
      source: [
        'import { rank } from "@nuxt-skills/core/src/ranking.js";',
        'import { pack } from "../../core/src/pack.js";',
        'const query = await import("@nuxt-skills/core/src/query.js");',
        'const name = "./x.js"; await import(name);',
      ].join("\n"),
    },
  ]);
  assert.equal(violations.length, 4, violations.join("; "));
  assert.ok(violations.some((violation) => /public entry point/.test(violation)));
  assert.ok(violations.some((violation) => /escapes/.test(violation)));
  assert.ok(violations.some((violation) => /computed/.test(violation)));
});

test("init imports only configuration and session symbols from the core", () => {
  const source = readFileSync(path.join(srcRoot, "commands/init.ts"), "utf8");
  const block = /import\s*\{([^}]+)\}\s*from\s*"@nuxt-skills\/core"/.exec(source);
  assert.ok(block, "init must import from the public core entry point");
  const allowed = new Set([
    "CONFIG_LIMITS",
    "activateSession",
    "createSession",
    "isConfigError",
    "isSessionError",
    "isSnapshotError",
    "loadSession",
    "parseConfigToml",
    "resolveConfig",
    "sessionExitCode",
    "toPosixPath",
    "ConfigOverrides",
    "ConfigSource",
  ]);
  const names = (block[1] ?? "")
    .split(",")
    .map((entry) => entry.trim().replace(/^type\s+/, ""))
    .filter((entry) => entry.length > 0);
  assert.ok(names.length > 0);
  for (const name of names) assert.ok(allowed.has(name), `unexpected core import: ${name}`);
  for (const forbidden of ["search", "rank", "pack", "buildIndex", "tokenize", "resolveProvenance"]) {
    assert.ok(!names.includes(forbidden), forbidden);
  }
});

test("the CLI depends only on the workspace core, content, MCP and adapters packages and has exact dev pins", () => {
  assert.deepEqual(cliPackage.dependencies, {
    "@nuxt-skills/adapters": cliPackage.version,
    "@nuxt-skills/content": cliPackage.version,
    "@nuxt-skills/core": cliPackage.version,
    "@nuxt-skills/mcp": cliPackage.version,
  });
  for (const field of ["peerDependencies", "optionalDependencies", "bundledDependencies"]) {
    const value = cliPackage[field];
    assert.ok(value === undefined || Object.keys(value).length === 0, field);
  }
  for (const [name, version] of Object.entries(cliPackage.devDependencies ?? {})) {
    assert.match(version, /^\d+\.\d+\.\d+$/, name);
  }
});

test("the CLI package metadata matches the workspace contract", () => {
  assert.equal(cliPackage.name, "@nuxt-skills/cli");
  assert.notEqual(cliPackage.private, true, "the CLI package must be publishable");
  assert.equal(cliPackage.type, "module");
  assert.equal(cliPackage.engines?.node, ">=22");
  assert.deepEqual(cliPackage.bin, { "nuxt-skills": "./dist/main.js" });
  assert.match(cliPackage.exports?.["."]?.import ?? "", /^\.\/dist\//);
  assert.equal(cliPackage.scripts?.test, "npm run build && node --test");
});

test("the reported version matches package.json", () => {
  assert.equal(CLI_VERSION, cliPackage.version);
});
/* ------------------------------------------------------------------ */
/* Frozen CLI contract (ISS-M2-007)                                    */
/* ------------------------------------------------------------------ */

const CONTRACTS_ROOT = path.join(cliRoot, "contracts", "v1");
const CONTRACT_SCHEMA = JSON.parse(readFileSync(path.join(CONTRACTS_ROOT, "envelope.schema.json"), "utf8"));
const CONTRACT_ERRORS = JSON.parse(readFileSync(path.join(CONTRACTS_ROOT, "errors.json"), "utf8"));
const CONTRACT_INVENTORY = JSON.parse(readFileSync(path.join(CONTRACTS_ROOT, "inventory.json"), "utf8"));
const CONTRACT_COMMANDS = CONTRACT_SCHEMA["x-contract"].commands;
const CONTRACT_CORPUS = path.join(repoRoot, "packages/core/test/fixtures/corpus");
const CONTRACT_ENV = { NUXT_SKILLS_SNAPSHOT: "", NUXT_SKILLS_DEBUG: "", NUXT_SKILLS_CONTENT_DIR: "" };
const ZERO_SNAPSHOT = `sha256:${"0".repeat(64)}`;

function contractSandbox(t, prefix = "nuxt-skills-contract-") {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  mkdirSync(home);
  mkdirSync(project);
  return { root, home, project };
}

function contractEnv(home, extra = {}) {
  // Pin XDG_CONFIG_HOME: a CI runner that exports it would move OpenCode's
  // configuration out of the fixture home.
  return { HOME: home, NUXT_SKILLS_HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), ...CONTRACT_ENV, ...extra };
}

function contractRun(box, argv, extraEnv = {}) {
  return runBinary(argv, { cwd: box.project, env: contractEnv(box.home, extraEnv) });
}

function contractJson(box, argv, status = 0, extraEnv = {}) {
  const result = contractRun(box, ["--json", ...argv], extraEnv);
  assert.equal(result.status, status, `${argv.join(" ")}: ${result.stderr || result.stdout}`);
  assert.equal(result.stderr, "", `${argv.join(" ")}: JSON mode writes nothing to stderr`);
  return parseJson(result);
}

function buildContractStore(home, corpusRoot = CONTRACT_CORPUS) {
  return buildSnapshot({ corpusRoot, storeDir: path.join(home, "snapshots") }).id;
}

function contractVariantCorpus(root, label) {
  const corpus = path.join(root, `corpus-${label}`);
  cpSync(CONTRACT_CORPUS, corpus, { recursive: true });
  appendFileSync(
    path.join(corpus, "references", "nuxt-routing", "pages.md"),
    `\ncontract variant ${label}\n`,
  );
  return corpus;
}

function contractVariant(home, root, label) {
  return buildContractStore(home, contractVariantCorpus(root, label));
}

function contractBundle(root, label, corpusRoot = CONTRACT_CORPUS) {
  const store = path.join(root, `bundle-store-${label}`);
  const id = buildSnapshot({ corpusRoot, storeDir: store }).id;
  const bundle = path.join(root, `bundle-${label}`);
  cpSync(path.join(store, id.replace(/^sha256:/, "sha256-")), bundle, { recursive: true });
  return { id, bundle };
}

function contractSnapshotDirectory(home, id) {
  return path.join(home, "snapshots", id.replace(/^sha256:/, "sha256-"));
}

function initContractProject(box, id) {
  const result = contractRun(box, ["init", "--snapshot", id]);
  assert.equal(result.status, 0, result.stderr);
  return id;
}

function contractSessionPath(box) {
  return path.join(box.project, ".nuxt-skills", "session.json");
}

function contractConfigPath(box) {
  return path.join(box.project, "nuxt-skills.toml");
}

/** Flip one byte in place: the unit keeps its size but loses its hash. */
function corruptContractUnit(home, id) {
  const file = path.join(contractSnapshotDirectory(home, id), "content", "skills", "SKILL.md");
  const bytes = readFileSync(file);
  bytes[0] = bytes[0] === 0x2d ? 0x20 : 0x2d;
  writeFileSync(file, bytes);
}

function assertNoStack(text, label) {
  assert.doesNotMatch(text, /^\s+at\s/m, `${label}: a stack frame leaked`);
  assert.doesNotMatch(text, /^\s*(?:[A-Za-z_$][\w$]*)?Error:\s/m, `${label}: an Error: prefix leaked`);
}

/** Metadata policy: per command, and per action for the snapshot command. */
function declaredSnapshotIdPolicy(command, data) {
  const meta = CONTRACT_COMMANDS[command];
  if (meta === undefined) return null;
  if (
    meta.snapshotIdByAction !== undefined &&
    typeof data === "object" &&
    data !== null &&
    typeof data.action === "string"
  ) {
    return meta.snapshotIdByAction[data.action] ?? meta.snapshotId;
  }
  return meta.snapshotId;
}

function assertSuccessEnvelope(envelope, { command, snapshotId = "absent" }) {
  assert.deepEqual(
    validateSchema(envelope, CONTRACT_SCHEMA.$defs.successEnvelope, CONTRACT_SCHEMA),
    [],
    `${command}: envelope`,
  );
  assert.equal(envelope.command, command, "envelope command");
  const meta = CONTRACT_COMMANDS[command];
  assert.ok(meta, `command ${command} is declared in the contract`);
  const definition = CONTRACT_SCHEMA.$defs[meta.data.slice("#/$defs/".length)];
  assert.ok(definition, `data schema of ${command}`);
  assert.deepEqual(validateSchema(envelope.data, definition, CONTRACT_SCHEMA), [], `${command}: data`);
  const has = Object.hasOwn(envelope, "snapshotId");
  const policy = declaredSnapshotIdPolicy(command, envelope.data);
  if (policy === "required") assert.equal(has, true, `${command}: contract metadata requires snapshotId`);
  if (policy === "forbidden") assert.equal(has, false, `${command}: contract metadata forbids snapshotId`);
  assert.equal(has, snapshotId === "present", `${command}: snapshotId policy`);
  return envelope;
}

function assertErrorEnvelope(envelope, { command, code, exit }) {
  assert.deepEqual(
    validateSchema(envelope, CONTRACT_SCHEMA.$defs.errorEnvelope, CONTRACT_SCHEMA),
    [],
  );
  assert.equal(envelope.command, command);
  assert.equal(envelope.ok, false);
  assert.equal(envelope.error.code, code);
  assert.equal(envelope.error.exitCode, exit);
  assert.equal("data" in envelope, false);
}

/* ---------------------------- success shapes ---------------------- */

test("contract: help and version success envelopes", (t) => {
  const box = contractSandbox(t);
  const help = contractJson(box, ["--help"]);
  assertSuccessEnvelope(help, { command: "help" });
  assert.equal(help.data.name, "nuxt-skills");
  assert.deepEqual(help.data.commands, [
    "init",
    "list",
    "get",
    "search",
    "source",
    "snapshot",
    "update",
    "verify",
    "doctor",
    "adapter",
    "mcp",
  ]);
  assert.deepEqual(help.data.exitCodes.map((entry) => entry.code), [0, 1, 2, 3, 4, 5, 6]);

  const version = contractJson(box, ["--version"]);
  assertSuccessEnvelope(version, { command: "version" });
  assert.equal(version.data.name, "nuxt-skills");
});

test("contract: init success envelope", (t) => {
  const box = contractSandbox(t);
  const first = buildContractStore(box.home);
  const created = contractJson(box, ["init", "--snapshot", first]);
  assertSuccessEnvelope(created, { command: "init", snapshotId: "present" });
  assert.equal(created.data.configAction, "created");
  assert.equal(created.data.sessionAction, "created");
  assert.equal(created.data.snapshotId, first);
  assert.equal(created.data.configFile, contractConfigPath(box).split(path.sep).join("/"));
  assert.equal(created.data.sessionFile, contractSessionPath(box).split(path.sep).join("/"));

  const unchanged = contractJson(box, ["init", "--force"]);
  assertSuccessEnvelope(unchanged, { command: "init", snapshotId: "present" });
  assert.equal(unchanged.data.configAction, "unchanged");
  assert.equal(unchanged.data.sessionAction, "unchanged");

  writeFileSync(contractConfigPath(box), "# kept comment\n");
  const updated = contractJson(box, ["init", "--force", "--snapshot", first]);
  assert.equal(updated.data.configAction, "updated");
  assert.equal(updated.data.sessionAction, "unchanged");

  const second = contractVariant(box.home, box.root, "init");
  const replaced = contractJson(box, ["init", "--force", "--snapshot", second]);
  assert.equal(replaced.data.configAction, "updated");
  assert.equal(replaced.data.sessionAction, "replaced");
  assert.equal(replaced.data.snapshotId, second);
});

test("contract: list success envelopes for every kind", (t) => {
  const box = contractSandbox(t);
  const id = buildContractStore(box.home);
  initContractProject(box, id);

  for (const kind of ["skill", "source", "document", "snapshot"]) {
    const envelope = contractJson(box, ["list", "--kind", kind]);
    assertSuccessEnvelope(envelope, { command: "list", snapshotId: "present" });
    assert.equal(envelope.data.kind, kind);
    assert.ok(envelope.data.items.length > 0, kind);
    if (kind === "snapshot") {
      assert.equal(envelope.data.items.length, 1);
      assert.equal(envelope.data.items[0].id, id);
    }
  }
  const fallback = contractJson(box, ["list"]);
  assert.equal(fallback.data.kind, "skill");
});

test("contract: get success envelopes for a document and a chunk", (t) => {
  const box = contractSandbox(t);
  const id = buildContractStore(box.home);
  initContractProject(box, id);

  const document = contractJson(box, ["get", "skills/nuxt-routing/SKILL.md"]);
  assertSuccessEnvelope(document, { command: "get", snapshotId: "present" });
  assert.equal(document.data.chunkId, null);
  assert.equal(document.data.ordinal, null);
  assert.ok(document.data.citations.length > 0);
  assert.ok(document.data.content.length > 0);

  const chunk = contractJson(box, ["get", "skills/nuxt-routing/SKILL.md#0"]);
  assertSuccessEnvelope(chunk, { command: "get", snapshotId: "present" });
  assert.equal(chunk.data.chunkId, "skills/nuxt-routing/SKILL.md#0");
  assert.equal(chunk.data.ordinal, 0);
  assert.equal(chunk.data.content, document.data.content);
});

test("contract: search success envelopes with and without packing", (t) => {
  const box = contractSandbox(t);
  const id = buildContractStore(box.home);
  initContractProject(box, id);

  const basic = contractJson(box, ["search", "route"]);
  assertSuccessEnvelope(basic, { command: "search", snapshotId: "present" });
  assert.equal(basic.data.pack, null);
  assert.ok(basic.data.totalHits > 0);
  assert.equal(basic.data.limit, 10);

  const packed = contractJson(box, ["search", "route", "--max-tokens", "32000"]);
  assertSuccessEnvelope(packed, { command: "search", snapshotId: "present" });
  assert.notEqual(packed.data.pack, null);
  assert.equal(packed.data.pack.reason, "PACKED");
  assert.ok(packed.data.pack.packed.length > 0);

  const filtered = contractJson(box, [
    "search",
    "route",
    "--skill",
    "nuxt-routing",
    "--source",
    "nuxt-docs",
  ]);
  assertSuccessEnvelope(filtered, { command: "search", snapshotId: "present" });
  assert.deepEqual(filtered.data.filters, { skill: "nuxt-routing", source: "nuxt-docs" });
});

test("contract: source success envelope", (t) => {
  const box = contractSandbox(t);
  const id = buildContractStore(box.home);
  initContractProject(box, id);

  const envelope = contractJson(box, ["source", "nuxt-docs"]);
  assertSuccessEnvelope(envelope, { command: "source", snapshotId: "present" });
  assert.equal(envelope.data.provenance.id, "nuxt-docs");
  assert.match(envelope.data.citation, /^nuxt-skills-source-v1 \| id=nuxt-docs \|/);
  assert.ok(envelope.data.units.length > 0);
});

test("contract: snapshot success envelopes for every action", (t) => {
  const box = contractSandbox(t);
  const first = buildContractStore(box.home);
  initContractProject(box, first);

  const listOne = contractJson(box, ["snapshot", "list"]);
  assertSuccessEnvelope(listOne, { command: "snapshot" });
  assert.equal(listOne.data.action, "list");
  assert.equal(listOne.data.snapshots.length, 1);

  const show = contractJson(box, ["snapshot", "show", first]);
  assertSuccessEnvelope(show, { command: "snapshot", snapshotId: "present" });
  assert.equal(show.data.action, "show");

  const verifyOne = contractJson(box, ["snapshot", "verify", first]);
  assertSuccessEnvelope(verifyOne, { command: "snapshot", snapshotId: "present" });
  assert.equal(verifyOne.data.action, "verify");
  assert.equal(verifyOne.data.verified, 1);

  // Regression: API §4.6 says --all belongs to no single snapshot. With exactly
  // one stored snapshot the old code emitted one, so this case must assert the
  // absence explicitly; a two-snapshot store would not catch the revert.
  const verifyAllOne = contractJson(box, ["snapshot", "verify", "--all"]);
  assertSuccessEnvelope(verifyAllOne, { command: "snapshot" });
  assert.equal(verifyAllOne.data.verified, 1);
  assert.equal("snapshotId" in verifyAllOne, false);

  const second = contractVariant(box.home, box.root, "snapshot");
  const listTwo = contractJson(box, ["snapshot", "list"]);
  assert.equal(listTwo.data.snapshots.length, 2);

  const verifyAllTwo = contractJson(box, ["snapshot", "verify", "--all"]);
  assertSuccessEnvelope(verifyAllTwo, { command: "snapshot" });
  assert.equal(verifyAllTwo.data.verified, 2);
  assert.equal("snapshotId" in verifyAllTwo, false);

  const activate = contractJson(box, ["snapshot", "activate", second]);
  assertSuccessEnvelope(activate, { command: "snapshot", snapshotId: "present" });
  assert.equal(activate.data.action, "activate");
  assert.equal(activate.data.snapshotId, second);
  assert.equal(activate.data.previousSnapshotId, first);
});

test("contract: update success envelopes", (t) => {
  const box = contractSandbox(t);
  const current = buildContractStore(box.home);
  initContractProject(box, current);
  const { id: bundleId, bundle } = contractBundle(
    box.root,
    "update",
    contractVariantCorpus(box.root, "update-bundle"),
  );

  const created = contractJson(box, ["update", "--bundle", bundle]);
  assertSuccessEnvelope(created, { command: "update", snapshotId: "present" });
  assert.equal(created.data.snapshotId, bundleId);
  assert.equal(created.data.created, true);
  assert.equal(created.data.activated, false);
  assert.equal(created.data.previousSnapshotId, null);
  assert.equal(created.data.sessionFile, null);

  const reused = contractJson(box, ["update", "--bundle", bundle]);
  assert.equal(reused.data.created, false);

  const activated = contractJson(box, ["update", "--bundle", bundle, "--activate"]);
  assert.equal(activated.data.activated, true);
  assert.equal(activated.data.previousSnapshotId, current);
  assert.equal(activated.data.sessionFile, contractSessionPath(box).split(path.sep).join("/"));
});

test("contract: verify success envelopes", (t) => {
  const box = contractSandbox(t);
  const first = buildContractStore(box.home);
  initContractProject(box, first);

  const pinned = contractJson(box, ["verify"]);
  assertSuccessEnvelope(pinned, { command: "verify", snapshotId: "present" });
  assert.equal(pinned.data.action, "verify");

  // API §4.8: --all keeps snapshotId only when exactly one snapshot was verified.
  const allOne = contractJson(box, ["verify", "--all"]);
  assertSuccessEnvelope(allOne, { command: "verify", snapshotId: "present" });

  contractVariant(box.home, box.root, "verify");
  const allTwo = contractJson(box, ["verify", "--all"]);
  assertSuccessEnvelope(allTwo, { command: "verify" });
  assert.equal(allTwo.data.verified, 2);
});

test("contract: doctor success envelope with its diagnosis exit codes", (t) => {
  const box = contractSandbox(t);
  const id = buildContractStore(box.home);
  initContractProject(box, id);

  const healthy = contractJson(box, ["doctor"]);
  assertSuccessEnvelope(healthy, { command: "doctor" });
  assert.equal(healthy.ok, true);
  assert.equal(healthy.data.healthy, true);
  assert.deepEqual(healthy.data.docs.map((entry) => entry.name), ["public", "internal"]);
  assert.deepEqual(
    healthy.data.paths.map((entry) => entry.role),
    ["config", "session", "store", "sessionDirectory"],
  );

  corruptContractUnit(box.home, id);
  const broken = contractJson(box, ["doctor"], 4);
  assertSuccessEnvelope(broken, { command: "doctor" });
  assert.equal(broken.ok, true, "doctor reports through a success envelope");
  assert.ok(broken.data.problems.some((problem) => problem.id === "SNAPSHOT_INVALID"));

  const empty = contractSandbox(t);
  const missing = contractJson(empty, ["doctor"], 5);
  assertSuccessEnvelope(missing, { command: "doctor" });
  assert.equal(missing.ok, true);
  assert.ok(missing.data.problems.some((problem) => problem.id === "CONFIG_MISSING"));
});

test("contract: adapter detect, plan, install and uninstall success envelopes", (t) => {
  const box = contractSandbox(t);
  const detect = contractJson(box, ["adapter", "detect"]);
  assertSuccessEnvelope(detect, { command: "adapter" });
  assert.equal(detect.data.action, "detect");
  assert.equal(detect.data.hosts.length, 4);
  assert.deepEqual(detect.data.files, []);
  assert.equal(detect.data.host, null);

  const plan = contractJson(box, ["adapter", "plan", "opencode"]);
  assertSuccessEnvelope(plan, { command: "adapter" });
  assert.equal(plan.data.action, "plan");
  assert.equal(plan.data.host, "opencode");
  assert.equal(plan.data.operation, "install");
  assert.ok(plan.data.files.length > 0);
  assert.ok(plan.data.files.every((file) => file.path.startsWith("/")));

  const dryRun = contractJson(box, ["adapter", "install", "opencode", "--dry-run"]);
  assertSuccessEnvelope(dryRun, { command: "adapter" });
  assert.equal(dryRun.data.action, "install");
  assert.equal(dryRun.data.dryRun, true);
  assert.equal(dryRun.data.installed, false);
  assert.equal(dryRun.data.alreadyInstalled, false);

  const install = contractJson(box, ["adapter", "install", "opencode"]);
  assertSuccessEnvelope(install, { command: "adapter" });
  assert.equal(install.data.installed, true);
  assert.equal(install.data.alreadyInstalled, false);
  // The product's canonical pack is the default skills source in a checkout.
  assert.equal(
    existsSync(path.join(box.home, ".config", "opencode", "skills", "nuxt-super-skills", "SKILL.md")),
    true,
    "the router is installed from the default skills source",
  );

  const again = contractJson(box, ["adapter", "install", "opencode"]);
  assertSuccessEnvelope(again, { command: "adapter" });
  assert.equal(again.data.installed, false);
  assert.equal(again.data.alreadyInstalled, true);

  const dryRunAgain = contractJson(box, ["adapter", "install", "opencode", "--dry-run"]);
  assert.equal(dryRunAgain.data.installed, false);
  assert.equal(dryRunAgain.data.alreadyInstalled, true);

  const uninstall = contractJson(box, ["adapter", "uninstall", "opencode"]);
  assertSuccessEnvelope(uninstall, { command: "adapter" });
  assert.equal(uninstall.data.uninstalled, true);
  assert.equal(uninstall.data.operation, "uninstall");
});

test("contract: adapter install honours a host env override and the canonical skills pack", (t) => {
  const box = contractSandbox(t);
  const claudeDirectory = path.join(box.root, "claude-alt");
  const env = { CLAUDE_CONFIG_DIR: claudeDirectory };
  const install = contractJson(
    box,
    ["adapter", "install", "claude-code", "--skills-source", path.join(repoRoot, "skills")],
    0,
    env,
  );
  assert.equal(install.data.skills.status, "planned");
  assert.ok(install.data.skills.files > 0);
  const skillsDirectory = path.join(claudeDirectory, "skills");
  for (const name of [
    "nuxt-super-skills",
    "nuxt-content",
    "nuxt-data",
    "nuxt-deployment",
    "nuxt-modules",
    "nuxt-rendering",
    "nuxt-routing",
    "nuxt-server",
    "nuxt-testing",
  ]) {
    assert.ok(existsSync(path.join(skillsDirectory, name, "SKILL.md")), name + " is installed");
  }
  assert.match(
    readFileSync(path.join(claudeDirectory, "CLAUDE.md"), "utf8"),
    /Installed skills: nuxt-super-skills \(router\)/,
  );
  assert.equal(existsSync(path.join(box.home, ".claude")), false, "the default directory is untouched");
  assert.equal(existsSync(path.join(box.home, ".claude.json")), false);

  const uninstall = contractJson(box, ["adapter", "uninstall", "claude-code"], 0, env);
  assert.equal(uninstall.data.uninstalled, true);
  assert.equal(existsSync(skillsDirectory), false, "uninstall removes the installed pack");
});

test("contract: a relative --skills-source resolves from the invocation directory", (t) => {
  const box = contractSandbox(t);
  mkdirSync(path.join(box.project, "skills", "nuxt-routing"), { recursive: true });
  writeFileSync(path.join(box.project, "skills", "SKILL.md"), "# Router\n");
  writeFileSync(path.join(box.project, "skills", "nuxt-routing", "SKILL.md"), "# Routing\n");
  const installed = contractJson(box, ["adapter", "install", "opencode", "--skills-source", "skills"]);
  assert.equal(installed.data.skills.files, 2);
  const skillsDirectory = path.join(box.home, ".config", "opencode", "skills");
  assert.equal(readFileSync(path.join(skillsDirectory, "nuxt-super-skills", "SKILL.md"), "utf8"), "# Router\n");
  assert.equal(readFileSync(path.join(skillsDirectory, "nuxt-routing", "SKILL.md"), "utf8"), "# Routing\n");
  assert.match(
    readFileSync(path.join(box.home, ".config", "opencode", "AGENTS.md"), "utf8"),
    /Installed skills: nuxt-super-skills \(router\), nuxt-routing\./,
  );
  contractJson(box, ["adapter", "uninstall", "opencode"]);
  assert.equal(existsSync(skillsDirectory), false);
});

/* ---------------------------- error table ------------------------ */

const CONTRACT_ERROR_CASES = [
  // Global argument grammar.
  { section: "global", exit: 2, code: "USAGE_UNKNOWN_COMMAND", command: "frobnicate", argv: () => ["frobnicate"] },
  { section: "global", exit: 2, code: "USAGE_UNKNOWN_OPTION", command: "nuxt-skills", argv: () => ["--bogus"] },
  { section: "global", exit: 2, code: "USAGE_MISSING_VALUE", command: "nuxt-skills", argv: () => ["--home"] },
  {
    section: "global",
    exit: 2,
    code: "USAGE_DUPLICATE_OPTION",
    command: "nuxt-skills",
    argv: () => ["--snapshot", "a", "--snapshot", "b"],
  },
  { section: "global", exit: 2, code: "USAGE_COMMAND_REQUIRED", command: "nuxt-skills", argv: () => [] },
  {
    section: "global",
    exit: 2,
    code: "USAGE_INPUT_TOO_LONG",
    command: "nuxt-skills",
    argv: () => ["z".repeat(5000)],
  },
  {
    section: "global",
    exit: 2,
    code: "USAGE_OPTION_NOT_ALLOWED",
    command: "frobnicate",
    argv: () => ["frobnicate", "--force"],
  },
  // init
  { section: "init", exit: 2, code: "USAGE_SNAPSHOT_REQUIRED", command: "init", argv: () => ["init"] },
  {
    section: "init",
    exit: 2,
    code: "USAGE_INIT_ALREADY_CONFIGURED",
    command: "init",
    prepare: (box) => initContractProject(box, buildContractStore(box.home)),
    argv: () => ["init"],
  },
  {
    section: "init",
    exit: 2,
    code: "CONFIG_INVALID_VALUE",
    command: "init",
    argv: () => ["init", "--snapshot", "not-a-snapshot"],
  },
  {
    section: "init",
    exit: 2,
    code: "CONFIG_NOT_FOUND",
    command: "init",
    argv: () => ["init", "--config", "missing.toml", "--snapshot", ZERO_SNAPSHOT],
  },
  {
    section: "init",
    exit: 2,
    code: "USAGE_BUNDLE_INVALID",
    command: "init",
    prepare: (box) => writeFileSync(path.join(box.project, "bundle-file"), "x"),
    argv: () => ["init", "--bundle", "bundle-file"],
  },
  {
    section: "init",
    exit: 2,
    code: "USAGE_SNAPSHOT_CONFLICT",
    command: "init",
    prepare: (box) => contractBundle(box.root, "init-conflict"),
    argv: ({ bundle }) => ["init", "--bundle", bundle, "--snapshot", ZERO_SNAPSHOT],
  },
  {
    section: "init",
    exit: 3,
    code: "NOT_FOUND_BUNDLE",
    command: "init",
    argv: () => ["init", "--bundle", "absent-bundle"],
  },
  {
    section: "init",
    exit: 4,
    code: "SESSION_SNAPSHOT_INVALID",
    command: "init",
    prepare: (box) => {
      const id = buildContractStore(box.home);
      corruptContractUnit(box.home, id);
      return { id };
    },
    argv: ({ id }) => ["init", "--snapshot", id],
  },
  {
    section: "init",
    exit: 5,
    code: "SESSION_SNAPSHOT_UNAVAILABLE",
    command: "init",
    argv: () => ["init", "--snapshot", ZERO_SNAPSHOT],
  },
  // list
  {
    section: "list",
    exit: 2,
    code: "USAGE_INVALID_KIND",
    command: "list",
    prepare: (box) => initContractProject(box, buildContractStore(box.home)),
    argv: () => ["list", "--kind", "bogus"],
  },
  {
    section: "list",
    exit: 2,
    code: "USAGE_UNEXPECTED_ARGUMENT",
    command: "list",
    prepare: (box) => initContractProject(box, buildContractStore(box.home)),
    argv: () => ["list", "extra"],
  },
  {
    section: "list",
    exit: 4,
    code: "SESSION_SNAPSHOT_MISMATCH",
    command: "list",
    prepare: (box) => {
      const first = buildContractStore(box.home);
      const second = contractVariant(box.home, box.root, "list");
      initContractProject(box, first);
      return { second };
    },
    argv: ({ second }) => ["list", "--snapshot", second],
  },
  {
    section: "list",
    exit: 4,
    code: "SESSION_MALFORMED",
    command: "list",
    prepare: (box) => {
      initContractProject(box, buildContractStore(box.home));
      writeFileSync(contractSessionPath(box), "not json\n");
    },
    argv: () => ["list"],
  },
  {
    section: "list",
    exit: 5,
    code: "SESSION_NOT_FOUND",
    command: "list",
    prepare: (box) => buildContractStore(box.home),
    argv: () => ["list"],
  },
  {
    section: "list",
    exit: 5,
    code: "SESSION_SNAPSHOT_UNAVAILABLE",
    command: "list",
    prepare: (box) => {
      const id = buildContractStore(box.home);
      initContractProject(box, id);
      rmSync(path.join(box.home, "snapshots"), { recursive: true, force: true });
    },
    argv: () => ["list"],
  },
  // get
  {
    section: "get",
    exit: 2,
    code: "USAGE_GET_ID_INVALID",
    command: "get",
    prepare: (box) => initContractProject(box, buildContractStore(box.home)),
    argv: () => ["get", "#"],
  },
  {
    section: "get",
    exit: 2,
    code: "USAGE_GET_ID_REQUIRED",
    command: "get",
    prepare: (box) => initContractProject(box, buildContractStore(box.home)),
    argv: () => ["get"],
  },
  {
    section: "get",
    exit: 2,
    code: "USAGE_UNEXPECTED_ARGUMENT",
    command: "get",
    prepare: (box) => initContractProject(box, buildContractStore(box.home)),
    argv: () => ["get", "a", "b"],
  },
  {
    section: "get",
    exit: 3,
    code: "NOT_FOUND_DOCUMENT",
    command: "get",
    prepare: (box) => initContractProject(box, buildContractStore(box.home)),
    argv: () => ["get", "skills/nope/SKILL.md"],
  },
  {
    section: "get",
    exit: 3,
    code: "NOT_FOUND_CHUNK",
    command: "get",
    prepare: (box) => initContractProject(box, buildContractStore(box.home)),
    argv: () => ["get", "skills/SKILL.md#1"],
  },
  {
    section: "get",
    exit: 4,
    code: "SESSION_SNAPSHOT_MISMATCH",
    command: "get",
    prepare: (box) => {
      const first = buildContractStore(box.home);
      const second = contractVariant(box.home, box.root, "get");
      initContractProject(box, first);
      return { second };
    },
    argv: ({ second }) => ["get", "skills/SKILL.md", "--snapshot", second],
  },
  {
    section: "get",
    exit: 5,
    code: "SESSION_NOT_FOUND",
    command: "get",
    prepare: (box) => buildContractStore(box.home),
    argv: () => ["get", "skills/SKILL.md"],
  },
  // search
  {
    section: "search",
    exit: 2,
    code: "USAGE_QUERY_REQUIRED",
    command: "search",
    prepare: (box) => initContractProject(box, buildContractStore(box.home)),
    argv: () => ["search"],
  },
  {
    section: "search",
    exit: 2,
    code: "USAGE_INVALID_LIMIT",
    command: "search",
    prepare: (box) => initContractProject(box, buildContractStore(box.home)),
    argv: () => ["search", "route", "--limit", "0"],
  },
  {
    section: "search",
    exit: 2,
    code: "USAGE_INVALID_MAX_TOKENS",
    command: "search",
    prepare: (box) => initContractProject(box, buildContractStore(box.home)),
    argv: () => ["search", "route", "--max-tokens", "1"],
  },
  {
    section: "search",
    exit: 2,
    code: "USAGE_INVALID_FILTER",
    command: "search",
    prepare: (box) => initContractProject(box, buildContractStore(box.home)),
    argv: () => ["search", "route", "--skill", "   "],
  },
  {
    section: "search",
    exit: 2,
    code: "QUERY_UNKNOWN_FIELD",
    command: "search",
    prepare: (box) => initContractProject(box, buildContractStore(box.home)),
    argv: () => ["search", "foo:bar"],
  },
  {
    section: "search",
    exit: 2,
    code: "QUERY_UNSUPPORTED_OPERATOR",
    command: "search",
    prepare: (box) => initContractProject(box, buildContractStore(box.home)),
    argv: () => ["search", '"route"'],
  },
  {
    section: "search",
    exit: 2,
    code: "QUERY_TOO_LONG",
    command: "search",
    prepare: (box) => initContractProject(box, buildContractStore(box.home)),
    argv: () => ["search", "a".repeat(513)],
  },
  {
    section: "search",
    exit: 4,
    code: "SESSION_SNAPSHOT_MISMATCH",
    command: "search",
    prepare: (box) => {
      const first = buildContractStore(box.home);
      const second = contractVariant(box.home, box.root, "search");
      initContractProject(box, first);
      return { second };
    },
    argv: ({ second }) => ["search", "route", "--snapshot", second],
  },
  {
    section: "search",
    exit: 5,
    code: "SESSION_NOT_FOUND",
    command: "search",
    prepare: (box) => buildContractStore(box.home),
    argv: () => ["search", "route"],
  },
  // source
  {
    section: "source",
    exit: 2,
    code: "USAGE_SOURCE_ID_INVALID",
    command: "source",
    prepare: (box) => initContractProject(box, buildContractStore(box.home)),
    argv: () => ["source", "BAD"],
  },
  {
    section: "source",
    exit: 2,
    code: "USAGE_SOURCE_ID_REQUIRED",
    command: "source",
    prepare: (box) => initContractProject(box, buildContractStore(box.home)),
    argv: () => ["source"],
  },
  {
    section: "source",
    exit: 2,
    code: "USAGE_UNEXPECTED_ARGUMENT",
    command: "source",
    prepare: (box) => initContractProject(box, buildContractStore(box.home)),
    argv: () => ["source", "a", "b"],
  },
  {
    section: "source",
    exit: 3,
    code: "NOT_FOUND_SOURCE",
    command: "source",
    prepare: (box) => initContractProject(box, buildContractStore(box.home)),
    argv: () => ["source", "unknown-source"],
  },
  {
    section: "source",
    exit: 4,
    code: "SNAPSHOT_UNIT_HASH_MISMATCH",
    command: "source",
    prepare: (box) => {
      const id = buildContractStore(box.home);
      initContractProject(box, id);
      corruptContractUnit(box.home, id);
    },
    argv: () => ["source", "nuxt-docs"],
  },
  {
    section: "source",
    exit: 5,
    code: "SESSION_NOT_FOUND",
    command: "source",
    prepare: (box) => buildContractStore(box.home),
    argv: () => ["source", "nuxt-docs"],
  },
  // snapshot
  {
    section: "snapshot",
    exit: 2,
    code: "USAGE_SNAPSHOT_SUBCOMMAND_REQUIRED",
    command: "snapshot",
    prepare: (box) => initContractProject(box, buildContractStore(box.home)),
    argv: () => ["snapshot"],
  },
  {
    section: "snapshot",
    exit: 2,
    code: "USAGE_UNKNOWN_SUBCOMMAND",
    command: "snapshot",
    prepare: (box) => initContractProject(box, buildContractStore(box.home)),
    argv: () => ["snapshot", "bogus"],
  },
  {
    section: "snapshot",
    exit: 2,
    code: "USAGE_SNAPSHOT_ID_INVALID",
    command: "snapshot",
    prepare: (box) => initContractProject(box, buildContractStore(box.home)),
    argv: () => ["snapshot", "show", "nope"],
  },
  {
    section: "snapshot",
    exit: 2,
    code: "USAGE_SNAPSHOT_ID_REQUIRED",
    command: "snapshot",
    prepare: (box) => initContractProject(box, buildContractStore(box.home)),
    argv: () => ["snapshot", "show"],
  },
  {
    section: "snapshot",
    exit: 2,
    code: "USAGE_UNEXPECTED_ARGUMENT",
    command: "snapshot",
    prepare: (box) => initContractProject(box, buildContractStore(box.home)),
    argv: () => ["snapshot", "list", "extra"],
  },
  {
    section: "snapshot",
    exit: 2,
    code: "USAGE_OPTION_NOT_ALLOWED",
    command: "snapshot",
    prepare: (box) => initContractProject(box, buildContractStore(box.home)),
    argv: () => ["snapshot", "list", "--all"],
  },
  {
    section: "snapshot",
    exit: 2,
    code: "USAGE_SNAPSHOT_CONFLICT",
    command: "snapshot",
    prepare: (box) => initContractProject(box, (() => { const id = buildContractStore(box.home); return id; })()),
    argv: () => ["snapshot", "activate", ZERO_SNAPSHOT, "--snapshot", `sha256:${"1".repeat(64)}`],
  },
  {
    section: "snapshot",
    exit: 3,
    code: "NOT_FOUND_SNAPSHOT",
    command: "snapshot",
    prepare: (box) => initContractProject(box, buildContractStore(box.home)),
    argv: () => ["snapshot", "show", ZERO_SNAPSHOT],
  },
  {
    section: "snapshot",
    exit: 4,
    code: "SNAPSHOT_ID_MISMATCH",
    command: "snapshot",
    prepare: (box) => {
      const id = buildContractStore(box.home);
      const fake = `sha256:${"1".repeat(64)}`;
      const target = contractSnapshotDirectory(box.home, fake);
      mkdirSync(path.dirname(target), { recursive: true });
      cpSync(contractSnapshotDirectory(box.home, id), target, { recursive: true });
      initContractProject(box, id);
      return { fake };
    },
    argv: ({ fake }) => ["snapshot", "show", fake],
  },
  {
    section: "snapshot",
    exit: 4,
    code: "SNAPSHOT_UNIT_HASH_MISMATCH",
    command: "snapshot",
    prepare: (box) => {
      const id = buildContractStore(box.home);
      initContractProject(box, id);
      corruptContractUnit(box.home, id);
      return { id };
    },
    argv: ({ id }) => ["snapshot", "verify", id],
  },
  {
    section: "snapshot",
    exit: 5,
    code: "SESSION_NOT_FOUND",
    command: "snapshot",
    prepare: (box) => buildContractStore(box.home),
    argv: () => ["snapshot", "verify"],
  },
  {
    section: "snapshot",
    exit: 5,
    code: "SESSION_SNAPSHOT_UNAVAILABLE",
    command: "snapshot",
    prepare: (box) => {
      const id = buildContractStore(box.home);
      initContractProject(box, id);
      rmSync(path.join(box.home, "snapshots"), { recursive: true, force: true });
    },
    argv: () => ["snapshot", "verify"],
  },
  // update
  { section: "update", exit: 2, code: "USAGE_BUNDLE_REQUIRED", command: "update", argv: () => ["update"] },
  {
    section: "update",
    exit: 2,
    code: "USAGE_BUNDLE_INVALID",
    command: "update",
    prepare: (box) => writeFileSync(path.join(box.project, "bundle-file"), "x"),
    argv: () => ["update", "--bundle", "bundle-file"],
  },
  {
    section: "update",
    exit: 2,
    code: "USAGE_SNAPSHOT_CONFLICT",
    command: "update",
    prepare: (box) => contractBundle(box.root, "conflict"),
    argv: ({ bundle }) => ["update", "--bundle", bundle, "--snapshot", ZERO_SNAPSHOT],
  },
  {
    section: "update",
    exit: 2,
    code: "USAGE_UNEXPECTED_ARGUMENT",
    command: "update",
    prepare: (box) => contractBundle(box.root, "unexpected"),
    argv: ({ bundle }) => ["update", "extra", "--bundle", bundle],
  },
  {
    section: "update",
    exit: 3,
    code: "NOT_FOUND_BUNDLE",
    command: "update",
    argv: () => ["update", "--bundle", "missing-dir"],
  },
  {
    section: "update",
    exit: 4,
    code: "SNAPSHOT_UNIT_HASH_MISMATCH",
    command: "update",
    prepare: (box) => {
      const bundle = contractBundle(box.root, "corrupt");
      const file = path.join(bundle.bundle, "content", "skills", "SKILL.md");
      const bytes = readFileSync(file);
      bytes[0] = bytes[0] === 0x2d ? 0x20 : 0x2d;
      writeFileSync(file, bytes);
      return bundle;
    },
    argv: ({ bundle }) => ["update", "--bundle", bundle],
  },
  {
    section: "update",
    exit: 5,
    code: "SNAPSHOT_STORE_INVALID",
    command: "update",
    prepare: (box) => {
      writeFileSync(path.join(box.home, "snapshots"), "not a directory");
      return contractBundle(box.root, "unavailable");
    },
    argv: ({ bundle }) => ["update", "--bundle", bundle],
  },
  // verify
  {
    section: "verify",
    exit: 2,
    code: "USAGE_UNEXPECTED_ARGUMENT",
    command: "verify",
    prepare: (box) => initContractProject(box, buildContractStore(box.home)),
    argv: () => ["verify", "extra"],
  },
  {
    section: "verify",
    exit: 2,
    code: "USAGE_OPTION_NOT_ALLOWED",
    command: "verify",
    prepare: (box) => initContractProject(box, buildContractStore(box.home)),
    argv: () => ["verify", "--bundle", "x"],
  },
  {
    section: "verify",
    exit: 4,
    code: "SNAPSHOT_UNIT_HASH_MISMATCH",
    command: "verify",
    prepare: (box) => {
      const id = buildContractStore(box.home);
      initContractProject(box, id);
      corruptContractUnit(box.home, id);
    },
    argv: () => ["verify"],
  },
  {
    section: "verify",
    exit: 4,
    code: "SESSION_SNAPSHOT_MISMATCH",
    command: "verify",
    prepare: (box) => {
      const first = buildContractStore(box.home);
      const second = contractVariant(box.home, box.root, "verify");
      initContractProject(box, first);
      return { second };
    },
    argv: ({ second }) => ["verify", "--snapshot", second],
  },
  {
    section: "verify",
    exit: 5,
    code: "SESSION_NOT_FOUND",
    command: "verify",
    prepare: (box) => buildContractStore(box.home),
    argv: () => ["verify"],
  },
  { section: "verify", exit: 5, code: "VERIFY_NO_SNAPSHOTS", command: "verify", argv: () => ["verify", "--all"] },
  {
    section: "verify",
    exit: 5,
    code: "SNAPSHOT_STORE_INVALID",
    command: "verify",
    prepare: (box) => writeFileSync(path.join(box.home, "snapshots"), "not a directory"),
    argv: () => ["verify", "--all"],
  },
  // doctor: 4 and 5 still emit the success envelope; the problem ID is the diagnosis.
  { section: "doctor", exit: 2, code: "USAGE_UNEXPECTED_ARGUMENT", command: "doctor", argv: () => ["doctor", "extra"] },
  {
    section: "doctor",
    exit: 4,
    problemId: "SNAPSHOT_INVALID",
    command: "doctor",
    prepare: (box) => {
      const id = buildContractStore(box.home);
      initContractProject(box, id);
      corruptContractUnit(box.home, id);
    },
    argv: () => ["doctor"],
  },
  { section: "doctor", exit: 5, problemId: "CONFIG_MISSING", command: "doctor", argv: () => ["doctor"] },
  // adapter
  { section: "adapter", exit: 2, code: "USAGE_ADAPTER_HOST_REQUIRED", command: "adapter", argv: () => ["adapter", "plan"] },
  { section: "adapter", exit: 2, code: "USAGE_ADAPTER_UNKNOWN_HOST", command: "adapter", argv: () => ["adapter", "plan", "not-a-host"] },
  {
    section: "adapter",
    exit: 2,
    code: "USAGE_OPTION_NOT_ALLOWED",
    command: "adapter",
    argv: () => ["adapter", "plan", "opencode", "--force"],
  },
  {
    section: "adapter",
    exit: 2,
    code: "USAGE_OPTION_NOT_ALLOWED",
    command: "adapter",
    argv: () => ["adapter", "detect", "--skills-source", "skills"],
  },
  {
    section: "adapter",
    exit: 2,
    code: "ADAPTER_UNMANAGED_COLLISION",
    command: "adapter",
    prepare: (box) => {
      mkdirSync(path.join(box.home, ".config", "opencode"), { recursive: true });
      writeFileSync(
        path.join(box.home, ".config", "opencode", "opencode.json"),
        "{\n  \"mcp\": {\n    \"nuxt-skills\": { \"command\": \"other\" }\n  }\n}\n",
      );
    },
    argv: () => ["adapter", "install", "opencode"],
  },
  { section: "adapter", exit: 3, code: "ADAPTER_NOT_INSTALLED", command: "adapter", argv: () => ["adapter", "uninstall", "opencode"] },
  {
    section: "adapter",
    exit: 4,
    code: "ADAPTER_SYMLINK_NOT_ALLOWED",
    command: "adapter",
    prepare: (box) => {
      mkdirSync(path.join(box.home, ".config", "opencode"), { recursive: true });
      writeFileSync(path.join(box.root, "outside.md"), "outside\n");
      symlinkSync(path.join(box.root, "outside.md"), path.join(box.home, ".config", "opencode", "AGENTS.md"));
    },
    argv: () => ["adapter", "install", "opencode"],
  },
  {
    section: "adapter",
    exit: 4,
    code: "ADAPTER_INSTALL_DRIFTED",
    command: "adapter",
    prepare: (box) => {
      const installed = contractRun(box, ["adapter", "install", "opencode"]);
      assert.equal(installed.status, 0, installed.stderr);
      const instruction = path.join(box.home, ".config", "opencode", "AGENTS.md");
      writeFileSync(instruction, readFileSync(instruction, "utf8") + "user edit\n");
    },
    argv: () => ["adapter", "install", "opencode"],
  },
  {
    section: "adapter",
    exit: 4,
    code: "ADAPTER_UNINSTALL_DRIFTED",
    command: "adapter",
    prepare: (box) => {
      const installed = contractRun(box, ["adapter", "install", "opencode"]);
      assert.equal(installed.status, 0, installed.stderr);
      const instruction = path.join(box.home, ".config", "opencode", "AGENTS.md");
      writeFileSync(instruction, readFileSync(instruction, "utf8") + "user edit\n");
    },
    argv: () => ["adapter", "uninstall", "opencode"],
  },
];

test("contract: every documented error class has its exact exit code and code", (t) => {
  const executed = new Set();
  for (const entry of CONTRACT_ERROR_CASES) {
    const box = contractSandbox(t);
    const context = entry.prepare === undefined ? {} : (entry.prepare(box) ?? {});
    const argv = entry.argv(context);
    const label = `${entry.section}: ${argv.join(" ")}`;

    const json = contractRun(box, ["--json", ...argv]);
    assert.equal(json.status, entry.exit, `${label}: exit code`);
    assert.equal(json.stderr, "", `${label}: JSON mode leaves stderr empty`);
    assertNoStack(json.stdout + json.stderr, `${label}: JSON`);
    const envelope = parseJson(json);
    if (entry.problemId !== undefined) {
      assertSuccessEnvelope(envelope, { command: entry.command });
      assert.equal(envelope.ok, true, `${label}: diagnosis uses a success envelope`);
      assert.ok(
        envelope.data.problems.some((problem) => problem.id === entry.problemId),
        `${label}: ${entry.problemId} is reported`,
      );
    } else {
      assertErrorEnvelope(envelope, { command: entry.command, code: entry.code, exit: entry.exit });
    }

    const human = contractRun(box, argv);
    assert.equal(human.status, entry.exit, `${label}: human exit code`);
    assertNoStack(human.stdout + human.stderr, `${label}: human`);
    if (entry.problemId !== undefined) {
      assert.notEqual(human.stdout, "", `${label}: the doctor report goes to stdout`);
    } else {
      assert.equal(human.stdout, "", `${label}: human errors go to stderr`);
      assert.ok(human.stderr.includes(entry.code), `${label}: human output names ${entry.code}`);
      if (entry.exit === 2) assert.match(human.stderr, /Usage: nuxt-skills/);
    }

    executed.add(
      `${entry.section}\u0000${entry.exit}\u0000${entry.code ?? entry.problemId}`,
    );
  }

  assert.deepEqual(
    Object.keys(CONTRACT_ERRORS.commands).sort(),
    Object.keys(CONTRACT_COMMANDS).sort(),
    "every contract command has an error-table section",
  );
  const declared = [
    ...CONTRACT_ERRORS.global.map((entry) => ["global", entry]),
    ...Object.entries(CONTRACT_ERRORS.commands).flatMap(([section, entries]) =>
      entries.map((entry) => [section, entry]),
    ),
  ];
  for (const [section, entry] of declared) {
    const key = `${section}\u0000${entry.exit}\u0000${entry.code ?? entry.problemId}`;
    assert.ok(executed.has(key), `no executed case for ${section} ${entry.exit} ${entry.code ?? entry.problemId}`);
  }
  for (const section of ["global", ...Object.keys(CONTRACT_ERRORS.commands)]) {
    for (const exit of [2, 3, 4, 5, 6]) {
      const run = [...executed].some((key) => key.startsWith(`${section}\u0000${exit}\u0000`));
      const documented = Object.hasOwn(CONTRACT_ERRORS.unreachable, `${section}:${exit}`);
      assert.ok(
        run || documented,
        `${section} exit ${exit} is neither executed nor documented as unreachable`,
      );
    }
  }
});

/* ---------------------------- determinism ----------------------- */

function assertIdentical(first, second, label) {
  assert.equal(first.status, second.status, `${label}: exit code`);
  assert.equal(first.stdout, second.stdout, `${label}: stdout bytes`);
  assert.equal(first.stderr, second.stderr, `${label}: stderr bytes`);
}

test("contract: two executions of each representative invocation are byte-identical", (t) => {
  const box = contractSandbox(t);
  const first = buildContractStore(box.home);
  initContractProject(box, first);
  contractVariant(box.home, box.root, "determinism");
  const { bundle } = contractBundle(box.root, "determinism");
  const emptyHome = path.join(box.root, "empty-home");
  mkdirSync(emptyHome);

  // Prime the state-changing invocations; the measured runs are idempotent.
  assert.equal(contractRun(box, ["update", "--bundle", bundle]).status, 0);
  assert.equal(contractRun(box, ["init", "--force"]).status, 0);
  assert.equal(contractRun(box, ["snapshot", "activate", first]).status, 0);

  const invocations = [
    ["--help"],
    ["--version"],
    ["--json", "--help"],
    ["--json", "--version"],
    ["list"],
    ["list", "--json"],
    ["list", "--kind", "source", "--json"],
    ["list", "--kind", "document", "--json"],
    ["list", "--kind", "snapshot", "--json"],
    ["get", "skills/nuxt-routing/SKILL.md"],
    ["get", "skills/nuxt-routing/SKILL.md#0", "--json"],
    ["search", "route"],
    ["search", "route", "--max-tokens", "32000", "--json"],
    ["source", "nuxt-docs"],
    ["source", "nuxt-docs", "--json"],
    ["snapshot", "list"],
    ["snapshot", "list", "--json"],
    ["snapshot", "show", first],
    ["snapshot", "show", first, "--json"],
    ["snapshot", "verify", first],
    ["snapshot", "verify", first, "--json"],
    ["snapshot", "verify", "--all"],
    ["snapshot", "verify", "--all", "--json"],
    ["snapshot", "activate", first],
    ["snapshot", "activate", first, "--json"],
    ["verify"],
    ["verify", "--json"],
    ["verify", "--all"],
    ["verify", "--all", "--json"],
    ["update", "--bundle", bundle],
    ["update", "--bundle", bundle, "--json"],
    ["init", "--force"],
    ["init", "--force", "--json"],
    ["doctor"],
    ["doctor", "--json"],
    ["frobnicate"],
    ["--json", "frobnicate"],
    ["--home", emptyHome, "list"],
    ["--home", emptyHome, "--json", "list"],
  ];
  for (const argv of invocations) {
    const firstRun = contractRun(box, argv);
    const secondRun = contractRun(box, argv);
    assertIdentical(firstRun, secondRun, argv.join(" "));
  }
});

/* ---------------------------- change guard ---------------------- */

test("contract: the schema rejects field removal, rename, addition, reorder and code drift", () => {
  const envelope = {
    schemaVersion: "1",
    command: "list",
    ok: true,
    snapshotId: ZERO_SNAPSHOT,
    data: {
      kind: "skill",
      items: [
        { id: "skills/SKILL.md", name: "router", role: "router", sourceIds: ["nuxt-docs"], licence: "MIT" },
      ],
    },
  };
  assert.deepEqual(validateSchema(envelope, CONTRACT_SCHEMA.$defs.successEnvelope, CONTRACT_SCHEMA), []);
  assert.deepEqual(validateSchema(envelope.data, CONTRACT_SCHEMA.$defs.list, CONTRACT_SCHEMA), []);

  const dataMutations = [
    ["removed field", (data) => { delete data.kind; }],
    ["renamed field", (data) => { data.entries = data.items; delete data.items; }],
    ["undocumented field", (data) => { data.extra = true; }],
    ["reordered field", (data) => ({ items: data.items, kind: data.kind })],
    ["wrong type", (data) => { data.items = {}; }],
  ];
  for (const [label, mutate] of dataMutations) {
    const copy = structuredClone(envelope.data);
    const mutated = mutate(copy) ?? copy;
    assert.notDeepEqual(
      validateSchema(mutated, CONTRACT_SCHEMA.$defs.list, CONTRACT_SCHEMA),
      [],
      label,
    );
  }

  const envelopeMutations = [
    ["removed data", (value) => { delete value.data; }],
    ["renamed data", (value) => { value.payload = value.data; delete value.data; }],
    ["undocumented envelope field", (value) => { value.extra = true; }],
    ["reordered envelope field", (value) => ({ command: value.command, schemaVersion: value.schemaVersion, ok: value.ok, data: value.data })],
    ["malformed snapshot ID", (value) => { value.snapshotId = "sha256:not-hex"; }],
  ];
  for (const [label, mutate] of envelopeMutations) {
    const copy = structuredClone(envelope);
    const mutated = mutate(copy) ?? copy;
    assert.notDeepEqual(
      validateSchema(mutated, CONTRACT_SCHEMA.$defs.successEnvelope, CONTRACT_SCHEMA),
      [],
      label,
    );
  }

  const error = {
    schemaVersion: "1",
    command: "probe",
    ok: false,
    error: { code: "USAGE_TEST", message: "bad input", exitCode: 2 },
  };
  assert.deepEqual(validateSchema(error, CONTRACT_SCHEMA.$defs.errorEnvelope, CONTRACT_SCHEMA), []);
  for (const [label, mutate] of [
    ["removed message", (value) => { delete value.error.message; }],
    ["lowercase code", (value) => { value.error.code = "lower"; }],
    ["success exit code", (value) => { value.error.exitCode = 0; }],
    ["undeclared exit code", (value) => { value.error.exitCode = 7; }],
    ["extra error field", (value) => { value.error.extra = true; }],
    ["line break in message", (value) => { value.error.message = "line\nbreak"; }],
    ["bidirectional override in message", (value) => { value.error.message = "x\u202ey"; }],
  ]) {
    const copy = structuredClone(error);
    mutate(copy);
    assert.notDeepEqual(
      validateSchema(copy, CONTRACT_SCHEMA.$defs.errorEnvelope, CONTRACT_SCHEMA),
      [],
      label,
    );
  }

  assert.deepEqual(
    unknownKeywords({ ...CONTRACT_SCHEMA, "x-typo": [] }),
    ["x-typo"],
    "an unknown x- extension is a typo, not a free annotation",
  );

  // The error table, not the schema pattern, freezes the exact code per case.
  assert.throws(() =>
    assertErrorEnvelope(
      { ...error, error: { ...error.error, code: "USAGE_OTHER" } },
      { command: "probe", code: "USAGE_TEST", exit: 2 },
    ),
  );
  assert.throws(() =>
    assertErrorEnvelope(
      { ...error, error: { ...error.error, exitCode: 3 } },
      { command: "probe", code: "USAGE_TEST", exit: 2 },
    ),
  );

  // The stack and determinism assertions are guards too.
  assert.throws(() => assertNoStack("nuxt-skills: X: y\n    at run (main.js:1:2)", "mutant"));
  assert.throws(() => assertNoStack("Error: boom", "mutant"));
  assert.throws(() =>
    assertIdentical({ status: 0, stdout: "a", stderr: "" }, { status: 0, stdout: "b", stderr: "" }, "mutant"),
  );
});

test("contract: the frozen inventory hash matches the schema and error table", () => {
  const changelog = readFileSync(path.join(cliRoot, "CONTRACT-CHANGELOG.md"), "utf8");
  const versions = [...changelog.matchAll(/^### (\d+\.\d+\.\d+)/gm)].map((match) => match[1]);
  assert.ok(
    versions.includes(CONTRACT_INVENTORY.apiVersion),
    `CONTRACT-CHANGELOG.md has a section for ${CONTRACT_INVENTORY.apiVersion}`,
  );
  assert.equal(CONTRACT_INVENTORY.schema, "envelope.schema.json");
  assert.equal(CONTRACT_INVENTORY.errors, "errors.json");
  assert.equal(CONTRACT_INVENTORY.schemaVersion, CONTRACT_SCHEMA["x-contract"].schemaVersion);
  assert.deepEqual(unknownKeywords(CONTRACT_SCHEMA), [], "every schema keyword is supported");

  const update = process.env.UPDATE_CLI_CONTRACT === "1";
  const accept = process.env.ACCEPT_CLI_CONTRACT === "1";
  assert.ok(!(accept && !update), "ACCEPT_CLI_CONTRACT=1 requires UPDATE_CLI_CONTRACT=1");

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
    writeFileSync(path.join(reviewDirectory, "cli-contract-v1.diff"), `${diff.join("\n")}\n`);
    writeFileSync(
      path.join(reviewDirectory, "cli-contract-v1.proposed.json"),
      `${JSON.stringify(proposed, null, 2)}\n`,
    );
    if (!accept) {
      assert.fail(
        "contract changed: review reports/contract-review/cli-contract-v1.diff, then rerun with UPDATE_CLI_CONTRACT=1 ACCEPT_CLI_CONTRACT=1",
      );
    }
    writeFileSync(path.join(CONTRACTS_ROOT, "inventory.json"), `${JSON.stringify(proposed, null, 2)}\n`);
    CONTRACT_INVENTORY.sha256 = hash;
  }
  assert.equal(CONTRACT_INVENTORY.sha256, hash, "inventory hash");
});
