import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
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
import { cliRoot } from "../test-support/cli.mjs";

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
const ALLOWED_EXTERNAL = new Set(["@nuxt-skills/core"]);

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

test("the CLI depends only on the workspace core and has exact dev pins", () => {
  assert.deepEqual(cliPackage.dependencies, { "@nuxt-skills/core": "0.0.0" });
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
  assert.equal(cliPackage.private, true);
  assert.equal(cliPackage.type, "module");
  assert.equal(cliPackage.engines?.node, ">=22");
  assert.deepEqual(cliPackage.bin, { "nuxt-skills": "./dist/main.js" });
  assert.match(cliPackage.exports?.["."]?.import ?? "", /^\.\/dist\//);
  assert.equal(cliPackage.scripts?.test, "npm run build && node --test");
});

test("the reported version matches package.json", () => {
  assert.equal(CLI_VERSION, cliPackage.version);
});