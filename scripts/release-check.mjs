#!/usr/bin/env node
/**
 * Offline release packaging check for Nuxt Super Skills.
 *
 * One implementation backs both the local evidence run and the manual
 * release workflow:
 *   - validate the requested SemVer version against every publishable
 *     workspace package (and the internal dependency ranges);
 *   - refuse a dirty worktree before any artifact is produced;
 *   - pack every publishable package into a destination directory;
 *   - write SHA256SUMS over the tarballs and a dependency-ordered
 *     PUBLISH-ORDER file;
 *   - re-read the checksum file and prove it matches the tarballs byte for
 *     byte.
 *
 * It never touches the network: `npm pack` runs with `--offline` and
 * `ignore-scripts`, and nothing here fetches, installs or publishes.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Official SemVer 2.0.0 grammar. */
export const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

export const CHECKSUMS_FILE = "SHA256SUMS";
export const PUBLISH_ORDER_FILE = "PUBLISH-ORDER";
export const ARTIFACT_DIR_NAME = "release-artifacts";

export function isSemver(version) {
  return typeof version === "string" && SEMVER.test(version);
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

/** Read every workspace package manifest below <root>/packages. */
export function readWorkspacePackages(root) {
  const directory = path.join(root, "packages");
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(directory, entry.name, "package.json"))
    .filter((file) => existsSync(file))
    .map((file) => ({ directory: path.dirname(file), manifest: readJson(file) }))
    .sort((a, b) => (a.manifest.name < b.manifest.name ? -1 : a.manifest.name > b.manifest.name ? 1 : 0));
}

export function publishablePackages(packages) {
  return packages.filter((entry) => entry.manifest.private !== true);
}

/**
 * Validate the release version and the packaging metadata of every
 * publishable package. Returns a list of human-readable violations.
 */
export function releaseViolations({ version, rootPackage, packages }) {
  const violations = [];
  if (!isSemver(version)) {
    return [`version ${JSON.stringify(version)} is not SemVer (expected MAJOR.MINOR.PATCH[-prerelease][+build])`];
  }
  if (rootPackage?.version !== version) {
    violations.push(`root package.json version ${JSON.stringify(rootPackage?.version)} does not match ${version}`);
  }
  const names = new Set(packages.map((entry) => entry.manifest.name));
  const publishable = publishablePackages(packages);
  if (publishable.length === 0) violations.push("no publishable workspace package was found");
  for (const { manifest } of publishable) {
    const label = manifest.name ?? "(unnamed package)";
    if (manifest.version !== version) {
      violations.push(`${label}: version ${JSON.stringify(manifest.version)} does not match ${version}`);
    }
    if (manifest.private === true) violations.push(`${label}: a private package cannot be packed for release`);
    if (manifest.type !== "module") violations.push(`${label}: type must be "module"`);
    if (manifest.engines?.node !== ">=22") violations.push(`${label}: engines.node must be ">=22"`);
    const entry = manifest.exports?.["."];
    if (!entry || typeof entry !== "object") {
      violations.push(`${label}: exports must declare a "." entry`);
    } else {
      for (const field of ["types", "import"]) {
        if (typeof entry[field] !== "string" || !entry[field].startsWith("./dist/")) {
          violations.push(`${label}: exports["."].${field} must point into ./dist/`);
        }
      }
    }
    if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
      violations.push(`${label}: files must be a non-empty allowlist`);
    } else if (!manifest.files.includes("dist")) {
      violations.push(`${label}: files must include "dist"`);
    }
    if (manifest.publishConfig?.access !== "public") {
      violations.push(`${label}: publishConfig.access must be "public"`);
    }
    for (const [dependency, range] of Object.entries(manifest.dependencies ?? {})) {
      if (!names.has(dependency)) continue;
      if (range !== version) {
        violations.push(`${label}: dependency ${dependency} is ${JSON.stringify(range)}, expected the release version ${version}`);
      }
    }
  }
  return violations;
}

/** Refuse a dirty worktree: git status --porcelain must be empty. */
export function treeViolations(status) {
  if (typeof status !== "string") return ["could not read git status --porcelain"];
  if (status.trim() === "") return [];
  return [`the worktree is dirty; a release artifact must come from a clean tree:
${status.trimEnd()}`];
}

export function readTreeStatus(root, run = execFileSync) {
  return run("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
}

/** Dependency-first publish order; ties are alphabetical for determinism. */
export function publishOrder(packages) {
  const publishable = publishablePackages(packages);
  const byName = new Map(publishable.map((entry) => [entry.manifest.name, entry]));
  const ordered = [];
  const visiting = new Set();
  const visit = (entry) => {
    const name = entry.manifest.name;
    if (ordered.includes(entry)) return;
    if (visiting.has(name)) throw new Error(`workspace dependency cycle at ${name}`);
    visiting.add(name);
    for (const dependency of Object.keys(entry.manifest.dependencies ?? {}).sort()) {
      const target = byName.get(dependency);
      if (target) visit(target);
    }
    visiting.delete(name);
    ordered.push(entry);
  };
  for (const entry of publishable) visit(entry);
  return ordered;
}

/** npm is a .cmd shim on Windows. */
export function npmCommand(platform = process.platform) {
  return platform === "win32" ? "npm.cmd" : "npm";
}

function npmRun(args, options, run) {
  return run(npmCommand(), args, {
    ...options,
    env: {
      ...process.env,
      ...options.env,
      npm_config_offline: "true",
      npm_config_update_notifier: "false",
      npm_config_ignore_scripts: "true",
    },
  });
}

/**
 * Pack every publishable package into `destination` with a real `npm pack`.
 * Returns [{ name, version, filename, path }] in publish order.
 */
export function packRelease({ root, packages, destination, run = execFileSync }) {
  mkdirSync(destination, { recursive: true });
  const existing = readdirSync(destination).sort();
  if (existing.length > 0) {
    throw new Error(`the artifacts directory must be empty, found: ${existing.join(", ")}`);
  }
  const packed = [];
  for (const entry of publishOrder(packages)) {
    const output = npmRun(
      ["pack", "-w", entry.manifest.name, "--pack-destination", destination, "--json"],
      { cwd: root, encoding: "utf8" },
      run,
    );
    // npm 11 returns an array; npm 12 returns an object keyed by package name.
    const parsed = JSON.parse(output);
    const results = Array.isArray(parsed) ? parsed : Object.values(parsed);
    for (const result of results) {
      const file = path.join(destination, result.filename);
      if (!existsSync(file)) throw new Error(`npm pack reported ${result.filename} but it does not exist`);
      const violations = tarballViolations(entry.manifest, result.files ?? []);
      if (violations.length > 0) throw new Error(violations.join("; "));
      packed.push({ name: result.name, version: result.version, filename: result.filename, path: file });
    }
  }
  const filenames = new Set(packed.map((entry) => entry.filename));
  if (filenames.size !== packed.length) throw new Error("npm pack produced duplicate tarball names");
  return packed;
}

/**
 * Every file a consumer can reach through the manifest: exports, main, types
 * and bin. package.json is always packed by npm.
 */
export function requiredTarballEntries(manifest) {
  const required = new Set();
  const add = (value) => {
    if (typeof value !== "string" || value.length === 0) return;
    const normalized = value.replace(/^\.\//, "");
    if (normalized.startsWith("../") || path.isAbsolute(normalized)) return;
    required.add(normalized);
  };
  const walk = (value) => {
    if (typeof value === "string") add(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") Object.values(value).forEach(walk);
  };
  add(manifest.main);
  add(manifest.types);
  walk(manifest.exports);
  for (const value of Object.values(manifest.bin ?? {})) add(value);
  return [...required].sort();
}

/**
 * Assert that a packed tarball really contains the build output its manifest
 * promises. A package.json-only tarball (stale or missing dist/) fails even
 * though dist/ is gitignored and the release check cannot inspect it via git.
 * Entries are npm pack --json entries ({ path, size }) or plain paths.
 */
export function tarballViolations(manifest, entries) {
  const files = new Map(
    entries.map((entry) => (typeof entry === "string" ? [entry, undefined] : [entry.path, entry.size])),
  );
  const label = manifest.name ?? "(unnamed package)";
  const violations = [];
  const required = requiredTarballEntries(manifest);
  for (const entry of required) {
    if (!files.has(entry)) {
      violations.push(`${label}: tarball is missing ${entry}`);
    } else if (files.get(entry) === 0) {
      violations.push(`${label}: ${entry} is empty`);
    }
  }
  if (![...files.keys()].some((entry) => /^dist\/.+\.js$/.test(entry))) {
    violations.push(`${label}: tarball contains no compiled dist/*.js`);
  }
  // A package that ships the canonical snapshot must really carry it: a
  // package.json-only content tarball would leave a clean install unable to
  // answer any query.
  if (manifest.files?.includes("snapshot")) {
    const snapshotManifest = files.get("snapshot/manifest.json");
    if (snapshotManifest === undefined) {
      violations.push(`${label}: tarball is missing snapshot/manifest.json`);
    } else if (snapshotManifest === 0) {
      violations.push(`${label}: snapshot/manifest.json is empty`);
    }
    if (![...files.keys()].some((entry) => entry.startsWith("snapshot/content/"))) {
      violations.push(`${label}: tarball contains no snapshot content units`);
    }
  }
  return violations;
}

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Serialize <sha256>  <filename> lines, sorted by filename, like sha256sum. */
export function checksumsFor(directory) {
  const names = readdirSync(directory)
    .filter((name) => name.endsWith(".tgz"))
    .sort();
  if (names.length === 0) throw new Error(`no tarball to checksum in ${directory}`);
  return names.map((name) => `${sha256(readFileSync(path.join(directory, name)))}  ${name}`).join("\n") + "\n";
}

export function writeChecksums(directory) {
  const content = checksumsFor(directory);
  writeFileSync(path.join(directory, CHECKSUMS_FILE), content);
  return content;
}

export function writePublishOrder(directory, packed) {
  const content = packed.map((entry) => entry.filename).join("\n") + "\n";
  writeFileSync(path.join(directory, PUBLISH_ORDER_FILE), content);
  return content;
}

/**
 * Verify SHA256SUMS against the tarballs byte for byte: every line is a
 * well-formed filename-only entry, every digest matches the file bytes, no
 * tarball is missing from the file, and the file is exactly the canonical
 * serialization (no whitespace or ordering drift).
 */
export function checksumViolations(directory) {
  const checksumsPath = path.join(directory, CHECKSUMS_FILE);
  if (!existsSync(checksumsPath)) return [`${CHECKSUMS_FILE} is missing`];
  const text = readFileSync(checksumsPath, "utf8");
  const violations = [];
  const seen = new Set();
  for (const [index, line] of text.split("\n").entries()) {
    if (line === "") continue;
    const match = line.match(/^([0-9a-f]{64}) {2}([^/\\]+\.tgz)$/);
    if (!match) {
      violations.push(`line ${index + 1} is not "<sha256>  <tarball-name>": ${JSON.stringify(line)}`);
      continue;
    }
    const [, digest, name] = match;
    if (seen.has(name)) violations.push(`duplicate entry for ${name}`);
    seen.add(name);
    const file = path.join(directory, name);
    if (!existsSync(file)) {
      violations.push(`${name} is listed but missing`);
      continue;
    }
    const actual = sha256(readFileSync(file));
    if (actual !== digest) violations.push(`${name}: recorded ${digest}, actual ${actual}`);
  }
  let canonical;
  try {
    canonical = checksumsFor(directory);
  } catch (error) {
    violations.push(error.message);
    return violations;
  }
  if (text !== canonical) violations.push(`${CHECKSUMS_FILE} is not the canonical byte-for-byte serialization of the tarballs`);
  return violations;
}

function parseArguments(argv) {
  const options = { allowDirty: false, version: undefined, artifactsDir: undefined, root: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--allow-dirty") {
      options.allowDirty = true;
    } else if (argument === "--version" || argument === "--artifacts-dir" || argument === "--root") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${argument} needs a value`);
      index += 1;
      if (argument === "--version") options.version = value;
      if (argument === "--artifacts-dir") options.artifactsDir = value;
      if (argument === "--root") options.root = value;
    } else if (argument === "--help" || argument === "-h") {
      options.help = true;
    } else {
      throw new Error(`unknown argument ${argument}`);
    }
  }
  return options;
}

const USAGE = `Usage: node scripts/release-check.mjs [options]

  --version <semver>       release version (default: root package.json)
  --artifacts-dir <dir>    output directory (default: a fresh temp directory)
  --root <dir>             repository root (default: this script's repository)
  --allow-dirty            skip the clean-worktree guard (tests and sandboxes only)
  -h, --help               show this help`;

export function main(argv = process.argv.slice(2), { root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), run = execFileSync, log = console.log } = {}) {
  const options = parseArguments(argv);
  if (options.help) {
    log(USAGE);
    return 0;
  }
  const repository = options.root ? path.resolve(options.root) : root;
  const rootPackage = readJson(path.join(repository, "package.json"));
  const version = options.version ?? rootPackage.version;
  const packages = readWorkspacePackages(repository);
  const violations = releaseViolations({ version, rootPackage, packages });
  if (violations.length > 0) {
    for (const violation of violations) console.error(`release-check: ${violation}`);
    return 1;
  }
  log(`release-check: version ${version} matches ${publishablePackages(packages).length} publishable packages`);
  if (!options.allowDirty) {
    const tree = treeViolations(readTreeStatus(repository, run));
    if (tree.length > 0) {
      for (const violation of tree) console.error(`release-check: ${violation}`);
      return 1;
    }
    log("release-check: clean worktree");
  } else {
    log("release-check: dirty-tree guard skipped (--allow-dirty)");
  }
  const destination = options.artifactsDir
    ? path.resolve(repository, options.artifactsDir)
    : mkdtempSync(path.join(tmpdir(), "nuxt-skills-release-"));
  log(`release-check: packing into ${destination}`);
  const packed = packRelease({ root: repository, packages, destination, run });
  for (const entry of packed) log(`release-check: packed ${entry.name}@${entry.version} -> ${entry.filename}`);
  const checksums = writeChecksums(destination);
  writePublishOrder(destination, packed);
  log(`release-check: wrote ${CHECKSUMS_FILE} and ${PUBLISH_ORDER_FILE}`);
  log(checksums.trimEnd());
  const checksumErrors = checksumViolations(destination);
  if (checksumErrors.length > 0) {
    for (const violation of checksumErrors) console.error(`release-check: ${violation}`);
    return 1;
  }
  log(`release-check: verified ${CHECKSUMS_FILE} against ${packed.length} tarballs byte for byte`);
  log("release-check: dry run OK; nothing was published");
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`release-check: ${error.message}`);
    process.exitCode = 2;
  }
}
