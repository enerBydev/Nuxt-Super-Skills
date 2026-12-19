#!/usr/bin/env node
/**
 * Offline licence policy for every dependency in the lockfile.
 *
 * The workspace ships with zero runtime dependencies (ADR-0009); this check
 * covers the whole locked tree, development dependencies included, because a
 * dev dependency is still installed and executed on maintainer machines and in
 * CI. Every entry must declare an SPDX licence that the allowlist below
 * permits. An unknown, missing or disallowed licence is a blocking violation:
 * the process exits 1, never a warning.
 *
 * It never touches the network: licence metadata comes from package-lock.json
 * and, only when the lockfile omits it, from the installed package.json under
 * node_modules (or the workspace directory).
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * SPDX identifiers this project may distribute or run, with the reason.
 * Adding one is a reviewed change: it needs justification in the dependency
 * policy (CONTRIBUTING.md) and, for a runtime dependency, an ADR.
 */
export const ALLOWED_LICENSES = Object.freeze({
  MIT: "permissive",
  ISC: "permissive",
  "BSD-2-Clause": "permissive",
  "BSD-3-Clause": "permissive",
  "Apache-2.0": "permissive; preserve NOTICE",
  "CC0-1.0": "public-domain dedication (documentation)",
  "CC-BY-4.0": "attribution (documentation)",
  "BlueOak-1.0.0": "permissive, OSI-approved; transitive dev dependency of ESLint (minimatch)",
});

const TOKEN = /\s*(?:\(|\)|AND\b|OR\b|WITH\b|[A-Za-z0-9][A-Za-z0-9.+:-]*)/y;

/** Split an SPDX licence expression into identifiers, operators and parentheses. */
export function tokenizeExpression(expression) {
  if (typeof expression !== "string" || expression.trim() === "") {
    throw new Error("licence expression is empty");
  }
  const tokens = [];
  TOKEN.lastIndex = 0;
  let consumed = 0;
  while (consumed < expression.length) {
    TOKEN.lastIndex = consumed;
    const match = TOKEN.exec(expression);
    if (!match || match[0].trim() === "") break;
    consumed = TOKEN.lastIndex;
    const value = match[0].trim();
    if (value === "(" || value === ")") tokens.push({ type: value });
    else if (value === "AND" || value === "OR" || value === "WITH") tokens.push({ type: value.toLowerCase() });
    else tokens.push({ type: "id", value });
  }
  if (expression.slice(consumed).trim() !== "") {
    throw new Error(`unsupported licence expression: ${JSON.stringify(expression)}`);
  }
  return tokens;
}

/**
 * Evaluate an SPDX expression against the allowlist.
 * OR is satisfied by one allowed branch, AND requires every branch, and WITH
 * is blocked unless the base licence is allowed and the exception is known
 * (there is no allowed exception today).
 * @returns {{ allowed: boolean, reason: string }}
 */
export function evaluateLicense(expression, allowed = ALLOWED_LICENSES) {
  const tokens = tokenizeExpression(expression);
  let index = 0;
  const peek = () => tokens[index];
  const next = () => tokens[index++];

  function parsePrimary() {
    const token = next();
    if (!token) throw new Error("licence expression ended unexpectedly");
    if (token.type === "(") {
      const node = parseOr();
      const close = next();
      if (!close || close.type !== ")") throw new Error("licence expression has an unclosed parenthesis");
      return node;
    }
    if (token.type === "id") return { type: "id", value: token.value };
    throw new Error(`unexpected token ${JSON.stringify(token.type)} in licence expression`);
  }

  function parseWith() {
    let node = parsePrimary();
    while (peek()?.type === "with") {
      next();
      const exception = parsePrimary();
      node = { type: "with", base: node, exception };
    }
    return node;
  }

  function parseAnd() {
    let node = parseWith();
    while (peek()?.type === "and") {
      next();
      node = { type: "and", left: node, right: parseWith() };
    }
    return node;
  }

  function parseOr() {
    let node = parseAnd();
    while (peek()?.type === "or") {
      next();
      node = { type: "or", left: node, right: parseAnd() };
    }
    return node;
  }

  function evaluate(node) {
    if (node.type === "id") {
      return Object.hasOwn(allowed, node.value)
        ? { allowed: true, reason: `${node.value}: ${allowed[node.value]}` }
        : { allowed: false, reason: `${node.value} is not in the licence allowlist` };
    }
    if (node.type === "with") {
      const base = evaluate(node.base);
      return base.allowed
        ? { allowed: false, reason: `exception ${node.exception.value ?? "?"} is not allowlisted` }
        : base;
    }
    const left = evaluate(node.left);
    const right = evaluate(node.right);
    if (node.type === "or") {
      return left.allowed ? left : right.allowed ? right : { allowed: false, reason: `neither ${describe(node.left)} nor ${describe(node.right)} is allowed` };
    }
    return left.allowed && right.allowed
      ? { allowed: true, reason: `${left.reason}; ${right.reason}` }
      : { allowed: false, reason: left.allowed ? right.reason : left.reason };
  }

  function describe(node) {
    if (node.type === "id") return node.value;
    if (node.type === "with") return `${describe(node.base)} WITH ${describe(node.exception)}`;
    return `(${describe(node.left)} ${node.type.toUpperCase()} ${describe(node.right)})`;
  }

  const tree = parseOr();
  if (index !== tokens.length) throw new Error("licence expression has trailing tokens");
  return evaluate(tree);
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

/**
 * Every blocking licence violation in a package-lock v3 tree.
 *
 * Workspace symlink entries (`link: true`) are skipped: they resolve to the
 * `packages/*` entries, which are checked like any other. A missing licence is
 * looked up in the installed package metadata and otherwise reported.
 * @returns {Array<{ path: string, name: string, license: string|null, message: string }>}
 */
export function lockfileViolations({ lockfile, root, readInstalled = defaultInstalledLicense }) {
  const packages = lockfile?.packages;
  if (!packages || typeof packages !== "object") {
    throw new Error("lockfile has no package entries (expected package-lock v3)");
  }
  const violations = [];
  for (const [entryPath, entry] of Object.entries(packages).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    // The root entry describes this project, not a dependency; the workspace
    // symlinks resolve to the packages/* entries that are checked below.
    if (entryPath === "" || entry?.link === true) continue;
    const name = entry?.name ?? (entryPath === "" ? "(root)" : entryPath.replace(/^.*node_modules\//, ""));
    const license = typeof entry?.license === "string" && entry.license.trim() !== ""
      ? entry.license.trim()
      : readInstalled(path.join(root, entryPath), entry);
    const where = entryPath === "" ? "package.json" : entryPath;
    if (!license) {
      violations.push({ path: where, name, license: null, message: `${name}: no licence metadata in the lockfile or the installed package` });
      continue;
    }
    let decision;
    try {
      decision = evaluateLicense(license);
    } catch (error) {
      violations.push({ path: where, name, license, message: `${name}: ${error.message}` });
      continue;
    }
    if (!decision.allowed) {
      violations.push({ path: where, name, license, message: `${name}: ${license} is blocked (${decision.reason})` });
    }
  }
  return violations;
}

export function defaultInstalledLicense(directory) {
  const manifest = path.join(directory, "package.json");
  if (!existsSync(manifest)) return null;
  const parsed = readJson(manifest);
  return typeof parsed.license === "string" && parsed.license.trim() !== "" ? parsed.license.trim() : null;
}

const USAGE = `Usage: node scripts/check-licenses.mjs [options]

  --root <dir>        repository root (default: this script's repository)
  --lockfile <file>   lockfile to scan (default: <root>/package-lock.json)
  --json              machine-readable report
  -h, --help          show this help`;

function parseArguments(argv) {
  const options = { root: undefined, lockfile: undefined, json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--root" || argument === "--lockfile") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${argument} needs a value`);
      index += 1;
      if (argument === "--root") options.root = value;
      else options.lockfile = value;
    } else if (argument === "--json") {
      options.json = true;
    } else if (argument === "--help" || argument === "-h") {
      options.help = true;
    } else {
      throw new Error(`unknown argument ${argument}`);
    }
  }
  return options;
}

export function main(argv = process.argv.slice(2), { root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), log = console.log, error = console.error } = {}) {
  const options = parseArguments(argv);
  if (options.help) {
    log(USAGE);
    return 0;
  }
  const repository = options.root ? path.resolve(options.root) : root;
  const lockfilePath = options.lockfile ? path.resolve(repository, options.lockfile) : path.join(repository, "package-lock.json");
  if (!existsSync(lockfilePath)) throw new Error(`lockfile not found: ${lockfilePath}`);
  const lockfile = readJson(lockfilePath);
  const violations = lockfileViolations({ lockfile, root: repository });
  if (options.json) {
    log(JSON.stringify({ lockfile: lockfilePath, ok: violations.length === 0, violations }, null, 2));
  } else if (violations.length === 0) {
    const counted = Object.entries(lockfile.packages ?? {}).filter(([key, entry]) => key !== "" && entry.link !== true).length;
    log(`licence policy OK: ${counted} locked dependencies`);
  }
  if (violations.length > 0) {
    for (const violation of violations) error(`check-licenses: ${violation.message} (${violation.path})`);
    error(`check-licenses: BLOCKED, ${violations.length} licence violation(s)`);
    return 1;
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main();
  } catch (caught) {
    console.error(`check-licenses: ${caught.message}`);
    process.exitCode = 2;
  }
}
