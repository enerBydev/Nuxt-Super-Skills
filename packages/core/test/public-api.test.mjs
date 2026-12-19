/**
 * Public API contract, versioning and packaging tests for @nuxt-skills/core.
 *
 * The test treats the built entry point (dist/index.js plus dist/index.d.ts)
 * as the source of truth and compares it with the checked-in contract
 * (api/public-api.json):
 *
 * - the exact export list, both directions, with the offending names;
 * - each export kind (value, type or both), group and signature fingerprint;
 * - the version history replayed from empty and the API-CHANGELOG.md note;
 * - no internal module or test-support helper reachable through the package;
 * - the real npm pack tarball: only intended files, imported by a temporary
 *   consumer outside the repository, with the full documented pipeline and a
 *   TypeScript import of every declared type.
 *
 * Regenerate the contract only through the documented process:
 * UPDATE_PUBLIC_API=1 PUBLIC_API_VERSION=<next> npm test -w @nuxt-skills/core
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

import * as built from "../dist/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = resolve(HERE, "..");
const REPO_ROOT = resolve(PACKAGE_DIR, "..", "..");
const DIST_INDEX = join(PACKAGE_DIR, "dist", "index.js");
const DIST_TYPES = join(PACKAGE_DIR, "dist", "index.d.ts");
const SOURCE_INDEX = join(PACKAGE_DIR, "src", "index.ts");
const CONTRACT_PATH = join(PACKAGE_DIR, "api", "public-api.json");
const CHANGELOG_PATH = join(PACKAGE_DIR, "API-CHANGELOG.md");
const CONSUMER_SUPPORT = join(PACKAGE_DIR, "test-support", "public-api-consumer.mjs");
const FIXTURE_CORPUS = join(PACKAGE_DIR, "test", "fixtures", "corpus");

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** Modules the public entry point may re-export from. */
const DOCUMENTED_MODULES = new Set([
  "./types.js",
  "./errors.js",
  "./content.js",
  "./hash.js",
  "./registry.js",
  "./json.js",
  "./fs-safe.js",
  "./snapshot.js",
  "./config.js",
  "./session.js",
  "./tokenizer.js",
  "./index-builder.js",
  "./query.js",
  "./ranking.js",
  "./pack.js",
  "./provenance.js",
  "./snapshot-context.js",
  "./retrieval.js",
  "./observability.js",
]);

/** Group order in src/index.ts and in the contract documentation. */
const DOCUMENTED_GROUP_ORDER = Object.freeze([
  "schema",
  "content-types",
  "content-errors",
  "content",
  "hash",
  "registry",
  "json",
  "fs-safe",
  "snapshot",
  "config",
  "session",
  "tokenizer",
  "index",
  "query",
  "ranking",
  "pack",
  "provenance",
  "snapshot-context",
  "retrieval",
  "observability",
]);

function compareStrings(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function parseSemver(version) {
  return typeof version === "string" ? SEMVER.exec(version) : null;
}

function compareSemver(left, right) {
  const a = parseSemver(left);
  const b = parseSemver(right);
  assert.ok(a, "invalid SemVer: " + left);
  assert.ok(b, "invalid SemVer: " + right);
  for (let index = 1; index <= 3; index += 1) {
    const difference = Number(a[index]) - Number(b[index]);
    if (difference !== 0) return difference < 0 ? -1 : 1;
  }
  return 0;
}

/** Canonical JSON-like encoding with sorted object keys. */
function stableValue(value) {
  if (value === null) return "null";
  const type = typeof value;
  if (type === "string") return JSON.stringify(value);
  if (type === "number") {
    assert.ok(Number.isFinite(value), "a fingerprint cannot contain a non-finite number");
    return Object.is(value, -0) ? "0" : String(value);
  }
  if (type === "boolean") return value ? "true" : "false";
  if (value instanceof RegExp) {
    return JSON.stringify({ regex: value.source, flags: value.flags });
  }
  if (Array.isArray(value)) {
    return "[" + value.map(stableValue).join(",") + "]";
  }
  if (type === "object") {
    const record = value;
    return (
      "{" +
      Object.keys(record)
        .sort(compareStrings)
        .map((key) => JSON.stringify(key) + ":" + stableValue(record[key]))
        .join(",") +
      "}"
    );
  }
  throw new TypeError("unsupported fingerprint value: " + type);
}

function describeProperty(target, key) {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  if (!descriptor) return "missing";
  if (key === "prototype") return "prototype";
  if (typeof descriptor.value === "function") {
    return ["function", descriptor.value.length];
  }
  if (descriptor.get || descriptor.set) {
    return ["accessor", Boolean(descriptor.get), Boolean(descriptor.set)];
  }
  return [typeof descriptor.value, stableValue(descriptor.value)];
}

/** Runtime fingerprint: never the implementation text, only shape and data. */
function runtimeFingerprint(value) {
  if (typeof value === "function") {
    const statics = Object.getOwnPropertyNames(value)
      .sort(compareStrings)
      .map((key) => [key, describeProperty(value, key)]);
    const prototype =
      value.prototype && typeof value.prototype === "object"
        ? Object.getOwnPropertyNames(value.prototype)
            .sort(compareStrings)
            .map((key) => [key, describeProperty(value.prototype, key)])
        : [];
    return sha256Hex(
      stableValue({
        kind: "function",
        name: value.name,
        length: value.length,
        statics,
        prototype,
      }),
    );
  }
  return sha256Hex(stableValue({ kind: typeof value, value }));
}

let exportsCache;
/** Exports of dist/index.d.ts with kind and declaration text. */
function collectExports() {
  if (exportsCache) return exportsCache;
  const program = ts.createProgram([DIST_TYPES], {
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    target: ts.ScriptTarget.ES2023,
    skipLibCheck: true,
    noEmit: true,
  });
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(DIST_TYPES);
  assert.ok(source, "missing " + DIST_TYPES + "; run npm run build first");
  const moduleSymbol = checker.getSymbolAtLocation(source);
  assert.ok(moduleSymbol, "dist/index.d.ts is not a module");
  const entries = [];
  for (const symbol of checker.getExportsOfModule(moduleSymbol)) {
    const target =
      symbol.flags & ts.SymbolFlags.Alias
        ? checker.getAliasedSymbol(symbol)
        : symbol;
    const hasValue = (target.flags & ts.SymbolFlags.Value) !== 0;
    const hasType = (target.flags & ts.SymbolFlags.Type) !== 0;
    assert.ok(
      hasValue || hasType,
      symbol.getName() + " has neither a value nor a type meaning",
    );
    const declarations = (target.declarations ?? [])
      .map((declaration) => declaration.getText(declaration.getSourceFile()))
      .sort(compareStrings)
      .join("\n");
    assert.ok(
      declarations.length > 0,
      symbol.getName() + " has no declaration text",
    );
    entries.push({
      name: symbol.getName(),
      kind:
        hasValue && hasType ? "value+type" : hasValue ? "value" : "type",
      declarations,
    });
  }
  entries.sort((left, right) => compareStrings(left.name, right.name));
  exportsCache = entries;
  return entries;
}

let groupsCache;
/**
 * Parse src/index.ts with the TypeScript AST: no export-star, only documented
 * modules, and every exported name inside a @public-api-group marker.
 */
function sourceGroups() {
  if (groupsCache) return groupsCache;
  const text = readFileSync(SOURCE_INDEX, "utf8");
  const sourceFile = ts.createSourceFile(
    SOURCE_INDEX,
    text,
    ts.ScriptTarget.ES2023,
    true,
    ts.ScriptKind.TS,
  );
  const groups = new Map();
  const order = [];
  let current = null;
  const add = (name) => {
    assert.ok(current, "export " + name + " has no @public-api-group marker");
    assert.ok(
      !groups.has(name),
      "duplicate export " + name + " in src/index.ts",
    );
    groups.set(name, current);
  };
  for (const statement of sourceFile.statements) {
    const ranges = ts.getLeadingCommentRanges(text, statement.getFullStart()) ?? [];
    for (const range of ranges) {
      const comment = text.slice(range.pos, range.end);
      for (const match of comment.matchAll(/@public-api-group ([a-z0-9-]+)/g)) {
        current = match[1];
        if (!order.includes(current)) order.push(current);
      }
    }
    if (ts.isExportDeclaration(statement)) {
      assert.ok(
        statement.exportClause && ts.isNamedExports(statement.exportClause),
        "export * is forbidden in src/index.ts",
      );
      assert.ok(
        statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier),
        "an export declaration must name a module",
      );
      const specifier = statement.moduleSpecifier.text;
      assert.ok(
        DOCUMENTED_MODULES.has(specifier),
        "unexpected internal module re-export: " + specifier,
      );
      for (const element of statement.exportClause.elements) {
        add(element.name.text);
      }
      continue;
    }
    const modifiers = ts.canHaveModifiers(statement)
      ? ts.getModifiers(statement)
      : undefined;
    if (
      !modifiers ||
      !modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
    ) {
      continue;
    }
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        assert.ok(
          ts.isIdentifier(declaration.name),
          "only identifier exports are public",
        );
        add(declaration.name.text);
      }
      continue;
    }
    assert.ok(
      statement.name && ts.isIdentifier(statement.name),
      "only named declarations are public",
    );
    add(statement.name.text);
  }
  assert.deepEqual(
    order,
    DOCUMENTED_GROUP_ORDER,
    "the @public-api-group blocks changed; update the documentation",
  );
  groupsCache = groups;
  return groups;
}

let surfaceCache;
/** Map name -> { kind, group, declaration, value } for the built package. */
async function surface() {
  if (surfaceCache) return surfaceCache;
  const groups = sourceGroups();
  const namespace = built;
  const result = new Map();
  for (const entry of collectExports()) {
    const group = groups.get(entry.name);
    assert.ok(
      group,
      "export " + entry.name + " is missing from src/index.ts",
    );
    const isValue = entry.kind !== "type";
    const present = Object.hasOwn(namespace, entry.name);
    assert.equal(
      present,
      isValue,
      entry.name +
        (isValue
          ? " is declared as a value but is missing at runtime"
          : " is type-only but leaked into the runtime namespace"),
    );
    result.set(entry.name, {
      kind: entry.kind,
      group,
      declaration: "sha256:" + sha256Hex(entry.declarations),
      value: isValue ? "sha256:" + runtimeFingerprint(namespace[entry.name]) : null,
    });
  }
  for (const name of groups.keys()) {
    assert.ok(
      result.has(name),
      "src/index.ts exports " + name + " but the built package does not",
    );
  }
  surfaceCache = result;
  return result;
}

function readContract() {
  assert.ok(
    existsSync(CONTRACT_PATH),
    "missing " + CONTRACT_PATH + "; generate it with UPDATE_PUBLIC_API=1",
  );
  return JSON.parse(readFileSync(CONTRACT_PATH, "utf8"));
}

function changelogSections() {
  const text = readFileSync(CHANGELOG_PATH, "utf8");
  const matches = [...text.matchAll(/^## (\d+\.\d+\.\d+)[^\n]*$/gm)];
  const sections = new Map();
  for (let index = 0; index < matches.length; index += 1) {
    const version = matches[index][1];
    const start = matches[index].index + matches[index][0].length;
    const end =
      index + 1 < matches.length ? matches[index + 1].index : text.length;
    assert.ok(
      !sections.has(version),
      "duplicate API-CHANGELOG.md section " + version,
    );
    sections.set(version, text.slice(start, end));
  }
  return sections;
}

function writeContract(actual, previous, version) {
  const exports = {};
  for (const name of [...actual.keys()].sort(compareStrings)) {
    const record = actual.get(name);
    exports[name] = {
      kind: record.kind,
      group: record.group,
      declaration: record.declaration,
      value: record.value,
    };
  }
  const previousExports = previous ? previous.exports : {};
  const names = Object.keys(exports);
  const added = names
    .filter((name) => !(name in previousExports))
    .sort(compareStrings);
  const removed = Object.keys(previousExports)
    .filter((name) => !(name in exports))
    .sort(compareStrings);
  const changed = names
    .filter(
      (name) =>
        name in previousExports &&
        JSON.stringify(exports[name]) !== JSON.stringify(previousExports[name]),
    )
    .sort(compareStrings);
  const history = previous ? [...previous.history] : [];
  history.push({
    apiVersion: version,
    change: previous ? "update" : "initial",
    added,
    removed,
    changed,
  });
  const contract = {
    package: "@nuxt-skills/core",
    apiVersion: version,
    schemaVersion: 1,
    entryPoint: ".",
    stability: "stable",
    exports,
    history,
  };
  mkdirSync(dirname(CONTRACT_PATH), { recursive: true });
  writeFileSync(CONTRACT_PATH, JSON.stringify(contract, null, 2) + "\n");
}

/** A TypeScript file that imports every declared value and type. */
function typeConsumerSource(actual) {
  const names = [...actual.keys()].sort(compareStrings);
  const values = names.filter((name) => actual.get(name).kind !== "type");
  const types = names.filter((name) => actual.get(name).kind === "type");
  return (
    [
      'import {',
      ...values.map((name) => "  " + name + ","),
      '} from "@nuxt-skills/core";',
      "import type {",
      ...types.map((name) => "  " + name + ","),
      '} from "@nuxt-skills/core";',
      "",
      "export const publicValues = [",
      ...values.map((name) => "  " + name + ","),
      "] as const;",
      "",
      "export type PublicTypes = [",
      ...types.map((name) => "  " + name + ","),
      "];",
      "",
    ].join("\n")
  );
}

test("the source entry point uses explicit export lists with documented groups", () => {
  const groups = sourceGroups();
  assert.ok(groups.size > 0);
  const names = [...groups.keys()];
  assert.equal(new Set(names).size, names.length);
});

test("the built package exports exactly the frozen contract", async () => {
  const actual = await surface();
  if (process.env.UPDATE_PUBLIC_API === "1") {
    const requested = process.env.PUBLIC_API_VERSION ?? "";
    assert.match(
      requested,
      SEMVER,
      "PUBLIC_API_VERSION must be a SemVer version, received: " + requested,
    );
    const previous = existsSync(CONTRACT_PATH) ? readContract() : null;
    if (previous) {
      assert.ok(
        compareSemver(requested, previous.apiVersion) > 0,
        "PUBLIC_API_VERSION " +
          requested +
          " must be greater than the current " +
          previous.apiVersion,
      );
    }
    writeContract(actual, previous, requested);
    assert.fail(
      "UPDATE_PUBLIC_API wrote " +
        CONTRACT_PATH +
        "; add a '## " +
        requested +
        "' section to API-CHANGELOG.md and rerun without UPDATE_PUBLIC_API",
    );
  }

  const contract = readContract();
  const expected = new Map(Object.entries(contract.exports));
  const missing = [...expected.keys()].filter((name) => !actual.has(name));
  const extra = [...actual.keys()].filter((name) => !expected.has(name));
  assert.deepEqual(
    { missing, extra },
    { missing: [], extra: [] },
    "the export list changed without updating the contract; missing: " +
      missing.join(", ") +
      "; undeclared: " +
      extra.join(", "),
  );

  const changed = [];
  for (const [name, record] of actual) {
    const frozen = expected.get(name);
    if (
      record.kind !== frozen.kind ||
      record.group !== frozen.group ||
      record.declaration !== frozen.declaration ||
      record.value !== frozen.value
    ) {
      changed.push(name);
    }
  }
  assert.deepEqual(
    changed,
    [],
    "the signature, value, kind or group changed for: " +
      changed.join(", ") +
      "; bump the API version and regenerate the contract",
  );
});

test("no internal module or test-support helper is exported", async () => {
  const packageJson = JSON.parse(
    readFileSync(join(PACKAGE_DIR, "package.json"), "utf8"),
  );
  assert.deepEqual(
    Object.keys(packageJson.exports).sort(compareStrings),
    [".", "./public-api.json"],
    "the exports map must expose the entry point and the contract only",
  );
  for (const [subpath, target] of Object.entries(packageJson.exports)) {
    const value =
      typeof target === "string" ? target : target.import ?? target.default ?? "";
    if (subpath === ".") {
      assert.equal(value, "./dist/index.js");
      continue;
    }
    assert.ok(
      !/\.(?:js|mjs|cjs|ts)$/.test(value),
      "subpath " + subpath + " must not expose an internal module",
    );
  }

  const contract = readContract();
  const names = new Set(Object.keys(contract.exports));
  for (const name of ["formatMessage", "assertSchemaVersionNumber"]) {
    assert.ok(
      !names.has(name),
      name + " is file-private and must not be exported",
    );
  }
  for (const name of names) {
    assert.ok(
      !/^_|^internal/i.test(name),
      "internal-looking export " + name,
    );
  }

  const supportDir = join(PACKAGE_DIR, "test-support");
  const supportNames = new Set();
  for (const file of readdirSync(supportDir)) {
    if (!file.endsWith(".mjs")) continue;
    const text = readFileSync(join(supportDir, file), "utf8");
    for (const match of text.matchAll(
      /export (?:async )?(?:function|const|class|let|var) ([A-Za-z0-9_$]+)/g,
    )) {
      supportNames.add(match[1]);
    }
    for (const match of text.matchAll(/export \{([^}]*)\}/g)) {
      for (const part of match[1].split(",")) {
        const name = part.trim().split(/\s+as\s+/).pop();
        if (name) supportNames.add(name);
      }
    }
  }
  assert.ok(
    supportNames.size > 0,
    "no test-support exports found; the leak check would be vacuous",
  );
  const leaked = [...supportNames].filter((name) => names.has(name));
  assert.deepEqual(
    leaked,
    [],
    "test-support helpers leaked into the public API: " + leaked.join(", "),
  );

  const compiled = readFileSync(DIST_INDEX, "utf8");
  assert.ok(
    !/export\s+\*\s+from\s+["']/.test(compiled),
    "dist/index.js contains an export * re-export",
  );
});

test("the API version history and the changelog agree", () => {
  const contract = readContract();
  assert.equal(contract.package, "@nuxt-skills/core");
  assert.equal(contract.schemaVersion, 1);
  assert.equal(contract.entryPoint, ".");
  assert.equal(contract.stability, "stable");
  assert.match(contract.apiVersion, SEMVER);
  assert.ok(Array.isArray(contract.history) && contract.history.length > 0);

  const versions = new Set();
  const state = new Set();
  for (let index = 0; index < contract.history.length; index += 1) {
    const entry = contract.history[index];
    assert.match(entry.apiVersion, SEMVER);
    assert.ok(
      !versions.has(entry.apiVersion),
      "duplicate history version " + entry.apiVersion,
    );
    versions.add(entry.apiVersion);
    if (index > 0) {
      assert.ok(
        compareSemver(contract.history[index - 1].apiVersion, entry.apiVersion) < 0,
        "history versions must strictly increase",
      );
    }
    for (const name of entry.removed) {
      assert.ok(
        state.has(name),
        entry.apiVersion + " removes an export that did not exist: " + name,
      );
      state.delete(name);
    }
    for (const name of entry.added) {
      assert.ok(
        !state.has(name),
        entry.apiVersion + " adds an export that already existed: " + name,
      );
      state.add(name);
    }
    for (const name of entry.changed) {
      assert.ok(
        state.has(name),
        entry.apiVersion + " changes an export that did not exist: " + name,
      );
    }
  }
  assert.equal(
    contract.history.at(-1).apiVersion,
    contract.apiVersion,
    "apiVersion must equal the last history entry",
  );
  assert.deepEqual(
    [...state].sort(compareStrings),
    Object.keys(contract.exports).sort(compareStrings),
    "replaying the history does not reproduce the frozen export list",
  );

  const sections = changelogSections();
  for (const version of sections.keys()) {
    assert.ok(
      versions.has(version),
      "API-CHANGELOG.md documents " + version + " but the history does not",
    );
  }
  for (let index = 0; index < contract.history.length; index += 1) {
    const entry = contract.history[index];
    assert.ok(
      sections.has(entry.apiVersion),
      "API-CHANGELOG.md is missing a '## " + entry.apiVersion + "' section",
    );
    if (index === 0) continue;
    const section = sections.get(entry.apiVersion);
    for (const name of [...entry.added, ...entry.removed, ...entry.changed]) {
      assert.ok(
        section.includes(name),
        "API-CHANGELOG.md " +
          entry.apiVersion +
          " does not mention the changed export " +
          name,
      );
    }
  }
});

test("the packed artifact is clean, self-contained and consumable", { timeout: 240000 }, async (t) => {
  const packDir = mkdtempSync(join(tmpdir(), "nuxt-core-pack-"));
  t.after(() => rmSync(packDir, { recursive: true, force: true }));

  const npmOutput = execFileSync(
    "npm",
    ["pack", "--pack-destination", packDir],
    { cwd: PACKAGE_DIR, encoding: "utf8" },
  );
  const tarballName = npmOutput.trim().split("\n").filter(Boolean).at(-1);
  const tarball = join(packDir, tarballName);
  assert.ok(existsSync(tarball), "npm pack produced no tarball: " + npmOutput);

  const entries = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" })
    .trim()
    .split("\n")
    .map((entry) => entry.replace(/^package\//, ""))
    .filter((entry) => entry.length > 0 && !entry.endsWith("/"))
    .sort(compareStrings);

  await t.test("contains only the intended files", () => {
    const distFiles = readdirSync(join(PACKAGE_DIR, "dist"))
      .filter((file) => file.endsWith(".js") || file.endsWith(".d.ts"))
      .map((file) => "dist/" + file);
    const expected = [
      "LICENSE",
      "README.md",
      "api/public-api.json",
      "package.json",
      ...distFiles,
    ].sort(compareStrings);
    assert.deepEqual(
      entries,
      expected,
      "the tarball contents changed; update the files field and documentation",
    );
    const forbidden = entries.filter(
      (entry) =>
        /^(test|test-support|src|docs|scripts)\//.test(entry) ||
        entry.endsWith(".mjs") ||
        entry.endsWith(".map") ||
        (entry.endsWith(".ts") && !entry.endsWith(".d.ts")) ||
        entry.includes("fixtures"),
    );
    assert.deepEqual(
      forbidden,
      [],
      "the tarball ships internal files: " + forbidden.join(", "),
    );
  });

  await t.test("a temporary consumer imports every export and runs the pipeline", async () => {
    const consumerDir = join(packDir, "consumer");
    const installed = join(consumerDir, "node_modules", "@nuxt-skills", "core");
    mkdirSync(installed, { recursive: true });
    execFileSync("tar", ["-xzf", tarball, "-C", installed, "--strip-components=1"]);
    writeFileSync(
      join(consumerDir, "package.json"),
      JSON.stringify(
        { name: "core-public-api-consumer", private: true, type: "module" },
        null,
        2,
      ) + "\n",
    );
    cpSync(FIXTURE_CORPUS, join(consumerDir, "corpus"), { recursive: true });
    const contract = readContract();
    writeFileSync(
      join(consumerDir, "contract.json"),
      JSON.stringify(contract, null, 2) + "\n",
    );
    writeFileSync(
      join(consumerDir, "consumer.mjs"),
      readFileSync(CONSUMER_SUPPORT, "utf8"),
    );
    writeFileSync(
      join(consumerDir, "consumer-types.ts"),
      typeConsumerSource(await surface()),
    );

    const env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      LANG: "C",
      LC_ALL: "C",
      TZ: "UTC",
      REPO_ROOT,
    };
    const first = execFileSync(process.execPath, ["consumer.mjs"], {
      cwd: consumerDir,
      env,
      encoding: "utf8",
    });
    const second = execFileSync(process.execPath, ["consumer.mjs"], {
      cwd: consumerDir,
      env,
      encoding: "utf8",
    });
    assert.equal(
      second,
      first,
      "the packed consumer pipeline is not byte-deterministic",
    );
    const result = JSON.parse(first);
    assert.match(result.snapshotId, /^sha256:[0-9a-f]{64}$/);
    assert.match(result.indexId, /^sha256:[0-9a-f]{64}$/);
    assert.ok(result.queryHits > 0, "the consumer query returned no hits");
    assert.ok(result.packedChunks > 0, "the consumer packed no chunk");
    assert.ok(
      result.resolved.startsWith(pathToFileURL(consumerDir).href),
      "the consumer did not resolve its own installed copy: " + result.resolved,
    );
    assert.ok(
      !result.resolved.includes(REPO_ROOT),
      "the consumer resolved the workspace source: " + result.resolved,
    );

    const tsc = join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
    execFileSync(
      process.execPath,
      [
        tsc,
        "--noEmit",
        "--strict",
        "--skipLibCheck",
        "--target",
        "ES2023",
        "--module",
        "NodeNext",
        "--moduleResolution",
        "NodeNext",
        "--forceConsistentCasingInFileNames",
        "consumer-types.ts",
      ],
      { cwd: consumerDir, env, encoding: "utf8" },
    );
  });
});
