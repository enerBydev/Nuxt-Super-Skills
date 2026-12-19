#!/usr/bin/env node
/**
 * Maintainer ingestion for the source registry.
 *
 * Refreshes or extends the official sources declared in
 * "sources/registry.toml" and produces a REVIEWABLE diff over the pinned
 * state in "sources/registry.lock.json". It never rewrites the registry in
 * place during planning: "--update" writes a review directory and "--apply"
 * installs exactly that reviewed directory after re-verifying it.
 *
 * Modes (exactly one):
 *
 *   --check   Compute the proposed state and report drift. Writes nothing.
 *             Exit 0 when there is no drift, 1 when sources drift.
 *   --update  Compute the proposed state and write a review directory:
 *             proposed registry/lockfile, normalized content, a unified
 *             diff and a summary table with version, commit, licence, size
 *             and hash per changed source.
 *   --apply   Install the reviewed state from the review directory. It
 *             re-parses both documents, re-verifies every locked file and
 *             requires the recorded diff to match the proposed files
 *             byte for byte before writing anything.
 *
 * Content input:
 *
 *   default          Re-read "sources/content/<id>/" (what is locked today).
 *   --bundle <dir>   Read "<dir>/<id>/" for each source. An optional
 *                    "<dir>/bundle.json" carries observed upstream metadata:
 *                    { "schema_version": 1, "sources": { "<id>": {
 *                        "version": "...", "commit": "<40 hex>",
 *                        "license": "...", "retrieved_at": "YYYY-MM-DD" } } }
 *   --network        Fetch the declared "url" over HTTPS (single document,
 *                    stored as "<first directory path>/index.html"). Requires
 *                    BOTH the flag and NUXT_SKILLS_NETWORK=1. No redirect is
 *                    followed and repository archives are not fetched; use
 *                    --bundle for repository content.
 *
 * Credentials: the optional NUXT_SKILLS_HTTP_AUTHORIZATION environment value
 * is sent as the Authorization header in network mode only. It is never
 * printed, logged or written to any file.
 *
 * Exit codes: 0 success, 1 unexpected/internal failure (and drift for
 * --check), 2 usage or network gate, 3 unknown source, 4 licence or
 * integrity policy, 5 upstream unavailable.
 */
import {
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { evaluateLicense } from "./check-licenses.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CORE_ENTRY = resolve(REPO_ROOT, "packages/core/dist/index.js");
const REGISTRY_REL = "sources/registry.toml";
const LOCK_REL = "sources/registry.lock.json";
const CONTENT_REL = "sources/content";
const DEFAULT_REVIEW_REL = "reports/ingest";
const NETWORK_ENV = "NUXT_SKILLS_NETWORK";
const CREDENTIAL_ENV = "NUXT_SKILLS_HTTP_AUTHORIZATION";
const FETCH_TIMEOUT_MS = 30000;

if (!existsSync(CORE_ENTRY)) {
  throw new Error("the core package is not built; run npm run build first");
}
const {
  aggregateContentSha256,
  decodeTextBytes,
  hashContent,
  normalizeText,
  parseLockfile,
  parseRegistry,
  serializeLock,
  verifyLockedContent,
  REGISTRY_LIMITS,
} = await import(CORE_ENTRY);

/* ------------------------------------------------------------------ */
/* Errors and usage                                                    */
/* ------------------------------------------------------------------ */

/** Typed ingestion failure with a stable code and an exit code. */
export class IngestError extends Error {
  constructor(code, message, exitCode = 1) {
    super(message);
    this.name = "IngestError";
    this.code = code;
    this.exitCode = exitCode;
  }
}

export const USAGE = [
  "Usage: node scripts/ingest-sources.mjs <mode> [options]",
  "",
  "Modes (exactly one):",
  "  --check              report drift against the pinned registry and lockfile",
  "  --update             write a review directory with the proposed changes",
  "  --apply              install the reviewed changes",
  "",
  "Options:",
  "  --source <id>        scope --check/--update to one declared source",
  "  --bundle <dir>       read content from <dir>/<id>/ instead of sources/content/",
  "  --network            fetch each source url over HTTPS (also needs NUXT_SKILLS_NETWORK=1)",
  "  --review <dir>       review directory (default: reports/ingest)",
  "  -h, --help           show this help",
  "",
  "The normal test suite never enables --network.",
].join("\n");

/**
 * Parse the tool arguments. Pure: it never reads the environment, so the
 * network gate is checked separately by runIngest.
 */
export function parseArgs(argv) {
  const options = {
    mode: null,
    source: null,
    bundle: null,
    network: false,
    review: null,
    help: false,
  };
  const setMode = (mode) => {
    if (options.mode !== null && options.mode !== mode) {
      throw new IngestError("INGEST_USAGE", "--check, --update and --apply are mutually exclusive", 2);
    }
    options.mode = mode;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--check") setMode("check");
    else if (argument === "--update") setMode("update");
    else if (argument === "--apply") setMode("apply");
    else if (argument === "--network") options.network = true;
    else if (argument === "--help" || argument === "-h") options.help = true;
    else if (argument === "--source" || argument === "--bundle" || argument === "--review") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new IngestError("INGEST_USAGE", argument + " needs a value", 2);
      }
      index += 1;
      if (argument === "--source") options.source = value;
      else if (argument === "--bundle") options.bundle = resolve(value);
      else options.review = resolve(value);
    } else {
      throw new IngestError("INGEST_USAGE", "unknown argument " + JSON.stringify(argument), 2);
    }
  }
  if (options.help) return options;
  if (options.mode === null) {
    throw new IngestError("INGEST_USAGE", "one of --check, --update or --apply is required", 2);
  }
  if (options.network && options.mode === "apply") {
    throw new IngestError("INGEST_USAGE", "--network cannot be combined with --apply", 2);
  }
  if (options.network && options.bundle !== null) {
    throw new IngestError("INGEST_USAGE", "--network and --bundle are mutually exclusive", 2);
  }
  if (options.bundle !== null && options.mode === "apply") {
    throw new IngestError("INGEST_USAGE", "--bundle cannot be combined with --apply", 2);
  }
  if (options.source !== null && options.mode === "apply") {
    throw new IngestError("INGEST_USAGE", "--source scopes --check and --update; --apply installs the whole reviewed state", 2);
  }
  return options;
}

/* ------------------------------------------------------------------ */
/* Small filesystem helpers                                            */
/* ------------------------------------------------------------------ */

function readTextFile(file, label) {
  let stats;
  try {
    stats = lstatSync(file);
  } catch {
    throw new IngestError("INGEST_INPUT_MISSING", label + " does not exist: " + file, 4);
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new IngestError("INGEST_INPUT_INVALID", label + " must be a regular file: " + file, 4);
  }
  return readFileSync(file, "utf8");
}

function writeFileAtomic(target, data) {
  mkdirSync(dirname(target), { recursive: true });
  const temporary = target + ".ingest-tmp";
  const descriptor = openSync(temporary, "w");
  try {
    writeSync(descriptor, data);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  renameSync(temporary, target);
}

function assertDirectory(directory, label) {
  let stats;
  try {
    stats = lstatSync(directory);
  } catch {
    throw new IngestError("INGEST_INPUT_MISSING", label + " does not exist: " + directory, 4);
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new IngestError("INGEST_INPUT_INVALID", label + " must be a real directory: " + directory, 4);
  }
}

/* ------------------------------------------------------------------ */
/* Content collection                                                  */
/* ------------------------------------------------------------------ */

function toPosix(value) {
  return value.split(sep).join("/");
}

/**
 * Walk one content root and return its regular files as sorted POSIX paths.
 * Symlinks, special files and oversized files are rejected, never skipped.
 */
export function collectContentFiles(root) {
  assertDirectory(root, "content root");
  const files = [];
  const walk = (directory) => {
    const entries = [...readdirSync(directory, { withFileTypes: true })].sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    );
    for (const entry of entries) {
      const absolute = join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        throw new IngestError("INGEST_CONTENT_INVALID", "symbolic links are not allowed in ingested content: " + toPosix(relative(root, absolute)), 4);
      }
      if (entry.isDirectory()) {
        walk(absolute);
        continue;
      }
      if (!entry.isFile()) {
        throw new IngestError("INGEST_CONTENT_INVALID", "only regular files are allowed in ingested content: " + toPosix(relative(root, absolute)), 4);
      }
      if (files.length >= REGISTRY_LIMITS.maxFilesPerSource) {
        throw new IngestError("INGEST_CONTENT_INVALID", "content root has more than " + REGISTRY_LIMITS.maxFilesPerSource + " files", 4);
      }
      files.push({ path: toPosix(relative(root, absolute)), absolute });
    }
  };
  walk(root);
  files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return files;
}

/**
 * Read, classify and normalize one content root. Text is stored normalized
 * (one leading BOM removed, CRLF/CR to LF) so the proposed bytes are exactly
 * what the lockfile hashes; binary content is stored byte for byte.
 */
export function readContentFiles(root) {
  const collected = collectContentFiles(root);
  if (collected.length === 0) {
    throw new IngestError("INGEST_CONTENT_EMPTY", "content root has no files: " + root, 4);
  }
  return collected.map(({ path: filePath, absolute }) => {
    const raw = readFileSync(absolute);
    if (raw.byteLength > REGISTRY_LIMITS.maxFileBytes) {
      throw new IngestError("INGEST_CONTENT_INVALID", filePath + " exceeds " + REGISTRY_LIMITS.maxFileBytes + " bytes", 4);
    }
    const locked = hashContent(raw);
    let stored = raw;
    if (locked.text) {
      const decoded = decodeTextBytes(raw);
      if (decoded === null) {
        throw new IngestError("INGEST_CONTENT_INVALID", filePath + " was classified as text but cannot be decoded", 4);
      }
      stored = Buffer.from(normalizeText(decoded), "utf8");
    }
    return { path: filePath, stored, locked };
  });
}

/** True when a file path falls under one of the declared path prefixes. */
export function isAllowedPath(filePath, prefixes) {
  for (const prefix of prefixes) {
    if (prefix.endsWith("/")) {
      if (filePath.startsWith(prefix)) return true;
    } else if (filePath === prefix || filePath.startsWith(prefix + "/")) {
      return true;
    }
  }
  return false;
}

/**
 * Read the optional bundle metadata file. Its licence is the OBSERVED
 * upstream licence: it is checked against the same allowlist as dependencies
 * before anything is proposed.
 */
export function readBundleMetadata(bundleDir) {
  const file = join(bundleDir, "bundle.json");
  if (!existsSync(file)) return { sources: {} };
  const text = readTextFile(file, "bundle metadata");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new IngestError("INGEST_METADATA_INVALID", "bundle.json is not valid JSON", 4);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new IngestError("INGEST_METADATA_INVALID", "bundle.json must be an object", 4);
  }
  const allowedRoot = new Set(["schema_version", "sources"]);
  for (const key of Object.keys(parsed)) {
    if (!allowedRoot.has(key)) throw new IngestError("INGEST_METADATA_INVALID", "bundle.json has unknown field " + JSON.stringify(key), 4);
  }
  if (parsed.schema_version !== 1) {
    throw new IngestError("INGEST_METADATA_INVALID", "bundle.json schema_version must be 1", 4);
  }
  const sources = parsed.sources ?? {};
  if (sources === null || typeof sources !== "object" || Array.isArray(sources)) {
    throw new IngestError("INGEST_METADATA_INVALID", "bundle.json sources must be an object", 4);
  }
  const allowedEntry = new Set(["version", "commit", "license", "retrieved_at"]);
  const result = {};
  for (const [id, entry] of Object.entries(sources)) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw new IngestError("INGEST_METADATA_INVALID", "bundle.json sources." + id + " must be an object", 4);
    }
    for (const key of Object.keys(entry)) {
      if (!allowedEntry.has(key)) {
        throw new IngestError("INGEST_METADATA_INVALID", "bundle.json sources." + id + " has unknown field " + JSON.stringify(key), 4);
      }
    }
    for (const [key, value] of Object.entries(entry)) {
      if (typeof value !== "string" || value.trim() === "") {
        throw new IngestError("INGEST_METADATA_INVALID", "bundle.json sources." + id + "." + key + " must be a non-empty string", 4);
      }
    }
    if (entry.commit !== undefined && !/^[0-9a-f]{40}$/.test(entry.commit)) {
      throw new IngestError("INGEST_METADATA_INVALID", "bundle.json sources." + id + ".commit must be a full 40-hex commit", 4);
    }
    if (entry.retrieved_at !== undefined && !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(entry.retrieved_at)) {
      throw new IngestError("INGEST_METADATA_INVALID", "bundle.json sources." + id + ".retrieved_at must be YYYY-MM-DD", 4);
    }
    result[id] = { ...entry };
  }
  return { sources: result };
}

/* ------------------------------------------------------------------ */
/* Registry editing                                                    */
/* ------------------------------------------------------------------ */

/**
 * Replace the "license" value of one "[[source]]" table, preserving the rest
 * of the document byte for byte (comments, spacing, table order).
 */
export function replaceRegistryLicense(text, sourceId, license) {
  const lines = text.split("\n");
  let blockStart = -1;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() === "[[source]]") {
      blockStart = index;
      continue;
    }
    if (blockStart === -1) continue;
    if (line.trim().startsWith("[[")) blockStart = -1;
    const idMatch = /^\s*id\s*=\s*"([^"]*)"/.exec(line);
    if (idMatch === null || idMatch[1] !== sourceId) continue;
    for (let cursor = blockStart; cursor < lines.length; cursor += 1) {
      const candidate = lines[cursor];
      if (cursor > blockStart && candidate.trim() === "[[source]]") break;
      const licenseMatch = /^(\s*license\s*=\s*")([^"]*)(".*)$/.exec(candidate);
      if (licenseMatch !== null) {
        lines[cursor] = licenseMatch[1] + license + licenseMatch[3];
        return lines.join("\n");
      }
    }
    throw new IngestError("INGEST_REGISTRY_INVALID", "source " + JSON.stringify(sourceId) + " has no license line", 4);
  }
  throw new IngestError("INGEST_REGISTRY_INVALID", "source " + JSON.stringify(sourceId) + " is not declared in the registry", 4);
}

/* ------------------------------------------------------------------ */
/* Diff rendering                                                      */
/* ------------------------------------------------------------------ */

const CONTEXT_LINES = 3;

/**
 * One hunk per file: common prefix and suffix are trimmed and the middle is
 * emitted as removals followed by additions. It is a valid unified diff and
 * exact, but deliberately not a minimal edit script (same policy as the
 * adapter plan diff).
 */
export function unifiedDiff(oldText, newText, oldLabel, newLabel) {
  if (oldText === newText) return "";
  const oldLines = oldText.split("\n");
  const newLines = newText.split("\n");
  const oldHadFinalNewline = oldText.endsWith("\n");
  const newHadFinalNewline = newText.endsWith("\n");
  if (oldHadFinalNewline) oldLines.pop();
  if (newHadFinalNewline) newLines.pop();
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const start = Math.max(0, prefix - CONTEXT_LINES);
  const oldEnd = Math.min(oldLines.length, oldLines.length - suffix + CONTEXT_LINES);
  const newEnd = Math.min(newLines.length, newLines.length - suffix + CONTEXT_LINES);
  const output = ["--- " + oldLabel, "+++ " + newLabel];
  const oldCount = oldEnd - start;
  const newCount = newEnd - start;
  output.push("@@ -" + (start + 1) + "," + oldCount + " +" + (start + 1) + "," + newCount + " @@");
  for (let index = start; index < prefix; index += 1) output.push(" " + oldLines[index]);
  for (let index = prefix; index < oldLines.length - suffix; index += 1) output.push("-" + oldLines[index]);
  for (let index = prefix; index < newLines.length - suffix; index += 1) output.push("+" + newLines[index]);
  for (let index = oldLines.length - suffix; index < oldEnd; index += 1) output.push(" " + oldLines[index]);
  if (!oldHadFinalNewline && oldLines.length > 0) output.push("\\ No newline at end of file");
  return output.join("\n") + "\n";
}

function oneLine(value) {
  return value === null || value === undefined ? "(none)" : String(value);
}

function transition(before, after, render = oneLine) {
  const from = render(before);
  const to = render(after);
  return from === to ? from : from + " -> " + to;
}

/** Markdown table with the five review fields per changed source. */
export function renderSummaryTable(changes) {
  const changed = changes.filter((change) => change.changed);
  if (changed.length === 0) return "No source changes.\n";
  const rows = [
    "| Source | Version | Commit | Licence | Size (bytes) | SHA-256 |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const change of changed) {
    rows.push(
      "| " +
        change.id + " | " +
        transition(change.before === null ? null : change.before.version, change.after.version) + " | " +
        transition(change.before === null ? null : change.before.commit, change.after.commit) + " | " +
        transition(change.beforeLicense, change.afterLicense) + " | " +
        transition(change.beforeBytes, change.afterBytes) + " | " +
        transition(change.before === null ? null : change.before.contentSha256, change.after.contentSha256) +
        " |",
    );
  }
  return rows.join("\n") + "\n";
}

/* ------------------------------------------------------------------ */
/* Planning                                                            */
/* ------------------------------------------------------------------ */

function utcToday() {
  return new Date().toISOString().slice(0, 10);
}

function assertLicenseAllowed(sourceId, license) {
  let decision;
  try {
    decision = evaluateLicense(license);
  } catch (error) {
    throw new IngestError(
      "INGEST_LICENSE_BLOCKED",
      "source " + JSON.stringify(sourceId) + ": licence " + JSON.stringify(license) + " cannot be evaluated (" + error.message + "); correct the declaration or obtain written permission before ingesting",
      4,
    );
  }
  if (!decision.allowed) {
    throw new IngestError(
      "INGEST_LICENSE_BLOCKED",
      "source " + JSON.stringify(sourceId) + ": licence " + JSON.stringify(license) + " is blocked (" + decision.reason + "); do not ingest it. Clarify the upstream licence or obtain written permission, then update sources/registry.toml in the same reviewed change",
      4,
    );
  }
}

async function fetchNetworkFiles(declaration, env) {
  if (declaration.repo !== null) {
    throw new IngestError(
      "INGEST_NETWORK_UNSUPPORTED",
      "source " + JSON.stringify(declaration.id) + ": network ingestion of repository content is not implemented; check the repository out at the pinned commit and pass --bundle <dir>",
      2,
    );
  }
  const prefix = declaration.paths.find((candidate) => candidate.endsWith("/"));
  if (prefix === undefined) {
    throw new IngestError(
      "INGEST_NETWORK_UNSUPPORTED",
      "source " + JSON.stringify(declaration.id) + ": network ingestion needs a paths entry ending in '/' to store the fetched document",
      2,
    );
  }
  const headers = { "user-agent": "nuxt-skills-ingest/0.1" };
  const credential = env[CREDENTIAL_ENV];
  if (typeof credential === "string" && credential.length > 0) headers.authorization = credential;
  let response;
  try {
    response = await fetch(declaration.url, {
      redirect: "error",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers,
    });
  } catch (error) {
    const reason = error && typeof error.name === "string" ? error.name : "Error";
    throw new IngestError(
      "INGEST_NETWORK_FAILED",
      "source " + JSON.stringify(declaration.id) + ": fetching " + declaration.url + " failed (" + reason + "); check connectivity or use --bundle",
      5,
    );
  }
  if (!response.ok) {
    throw new IngestError(
      "INGEST_NETWORK_FAILED",
      "source " + JSON.stringify(declaration.id) + ": " + declaration.url + " answered HTTP " + response.status,
      5,
    );
  }
  const raw = Buffer.from(await response.arrayBuffer());
  if (raw.byteLength > REGISTRY_LIMITS.maxFileBytes) {
    throw new IngestError("INGEST_CONTENT_INVALID", "source " + JSON.stringify(declaration.id) + ": fetched document exceeds " + REGISTRY_LIMITS.maxFileBytes + " bytes", 4);
  }
  return [{ path: prefix + "index.html", raw }];
}

function reduceRegistryForLock(registry, lockText) {
  const missing = new Set();
  let candidate = registry;
  for (;;) {
    try {
      return { lock: parseLockfile(lockText, candidate), registry: candidate, missing: [...missing].sort() };
    } catch (error) {
      const id = error && error.details ? error.details.id : undefined;
      if (error.code === "LOCK_SOURCE_MISSING" && typeof id === "string" && !missing.has(id)) {
        missing.add(id);
        candidate = {
          sources: registry.sources.filter((source) => !missing.has(source.id)),
          sourceIds: registry.sourceIds.filter((sourceId) => !missing.has(sourceId)),
        };
        continue;
      }
      throw error;
    }
  }
}

/**
 * Compute the proposed registry and lockfile without writing anything.
 *
 * The current locked content is verified first, so no proposal is ever built
 * on a tampered base. Every source is normalized and hashed with the core
 * helpers, and the proposed pair is re-parsed with the strict core validators
 * before it is returned.
 */
export async function planIngest({
  repoRoot = REPO_ROOT,
  sourceId = null,
  bundle = null,
  network = false,
  metadata = { sources: {} },
  env = process.env,
} = {}) {
  const registryPath = join(repoRoot, REGISTRY_REL);
  const lockPath = join(repoRoot, LOCK_REL);
  const currentRegistryText = readTextFile(registryPath, "registry");
  const currentLockText = readTextFile(lockPath, "lockfile");
  const registry = parseRegistry(currentRegistryText);
  const { lock, registry: lockRegistry } = reduceRegistryForLock(registry, currentLockText);
  verifyLockedContent(repoRoot, lockRegistry, lock);

  if (sourceId !== null && !registry.sourceIds.includes(sourceId)) {
    throw new IngestError("INGEST_SOURCE_UNKNOWN", "source " + JSON.stringify(sourceId) + " is not declared in " + REGISTRY_REL, 3);
  }
  for (const id of Object.keys(metadata.sources)) {
    if (!registry.sourceIds.includes(id)) {
      throw new IngestError("INGEST_METADATA_INVALID", "bundle.json names source " + JSON.stringify(id) + " which is not declared in " + REGISTRY_REL, 4);
    }
  }
  const scoped = sourceId === null ? registry.sources : registry.sources.filter((source) => source.id === sourceId);
  const existingById = new Map(lock.sources.map((entry) => [entry.id, entry]));
  const proposedEntries = new Map(existingById);
  const acquiredContent = new Map();

  let proposedRegistryText = currentRegistryText;
  for (const declaration of scoped) {
    const previous = existingById.get(declaration.id) ?? null;
    let rawFiles;
    if (network) {
      rawFiles = await fetchNetworkFiles(declaration, env);
    } else {
      const contentRoot = bundle === null ? join(repoRoot, CONTENT_REL, declaration.id) : join(bundle, declaration.id);
      rawFiles = readContentFiles(contentRoot);
    }
    const files = rawFiles.map((file) => {
      if (!isAllowedPath(file.path, declaration.paths)) {
        throw new IngestError(
          "INGEST_PATH_NOT_ALLOWED",
          "source " + JSON.stringify(declaration.id) + ": file " + JSON.stringify(file.path) + " is outside the declared paths [" + declaration.paths.join(", ") + "]; narrow the content or review a paths change in " + REGISTRY_REL,
          4,
        );
      }
      const locked = file.locked ?? hashContent(file.raw);
      let stored = file.stored;
      if (stored === undefined) {
        stored = file.raw;
        if (locked.text) stored = Buffer.from(normalizeText(decodeTextBytes(file.raw)), "utf8");
      }
      return { path: file.path, stored, locked };
    });
    files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
    const lockedFiles = files.map((file) => ({
      path: file.path,
      sha256: file.locked.sha256,
      bytes: file.locked.bytes,
      text: file.locked.text,
    }));
    const contentSha256 = aggregateContentSha256(lockedFiles);
    const contentChanged = previous === null || previous.contentSha256 !== contentSha256;

    const observed = metadata.sources[declaration.id] ?? {};
    const version = observed.version ?? previous?.version ?? "unpinned";
    const commit = observed.commit ?? previous?.commit ?? null;
    const retrievedAt = observed.retrieved_at ?? (contentChanged || previous === null ? utcToday() : previous.retrievedAt);
    if (commit !== null && !/^[0-9a-f]{40}$/.test(commit)) {
      throw new IngestError("INGEST_METADATA_INVALID", "source " + JSON.stringify(declaration.id) + ": commit must be a full 40-hex commit", 4);
    }
    if (declaration.repo !== null && commit === null) {
      throw new IngestError(
        "INGEST_COMMIT_REQUIRED",
        "source " + JSON.stringify(declaration.id) + " declares a repository but has no pinned commit; check out the intended upstream ref and provide commit in bundle.json",
        4,
      );
    }
    const license = observed.license ?? declaration.license;
    assertLicenseAllowed(declaration.id, license);
    if (license !== declaration.license) {
      proposedRegistryText = replaceRegistryLicense(proposedRegistryText, declaration.id, license);
    }

    proposedEntries.set(declaration.id, {
      id: declaration.id,
      version,
      commit,
      retrievedAt,
      contentSha256,
      snapshotPath: previous?.snapshotPath ?? CONTENT_REL + "/" + declaration.id,
      files: lockedFiles,
    });
    acquiredContent.set(declaration.id, files);
  }

  const proposedRegistry = parseRegistry(proposedRegistryText);
  const proposedLockText = serializeLock({
    schemaVersion: 1,
    sources: [...proposedEntries.values()].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)),
  });
  const proposedLock = parseLockfile(proposedLockText, proposedRegistry);
  const proposedById = new Map(proposedLock.sources.map((entry) => [entry.id, entry]));
  const proposedRegistryById = new Map(proposedRegistry.sources.map((source) => [source.id, source]));

  const changes = scoped.map((declaration) => {
    const before = existingById.get(declaration.id) ?? null;
    const after = proposedById.get(declaration.id);
    const beforeLicense = declaration.license;
    const afterLicense = proposedRegistryById.get(declaration.id).license;
    const beforeBytes = before === null ? null : before.files.reduce((sum, file) => sum + file.bytes, 0);
    const afterBytes = after.files.reduce((sum, file) => sum + file.bytes, 0);
    const changed =
      before === null ||
      before.version !== after.version ||
      before.commit !== after.commit ||
      before.retrievedAt !== after.retrievedAt ||
      before.contentSha256 !== after.contentSha256 ||
      beforeLicense !== afterLicense;
    return { id: declaration.id, changed, before, after, beforeLicense, afterLicense, beforeBytes, afterBytes };
  });

  return {
    repoRoot,
    registryPath,
    lockPath,
    currentRegistryText,
    currentLockText,
    proposedRegistryText,
    proposedLockText,
    currentRegistry: registry,
    currentLock: lock,
    proposedRegistry,
    proposedLock,
    changes,
    content: acquiredContent,
  };
}

/** Proposed content for every lock entry, read from the repository when unchanged. */
export function reviewContent(plan) {
  const changedIds = new Set(plan.changes.filter((change) => change.changed).map((change) => change.id));
  const content = new Map();
  for (const entry of plan.proposedLock.sources) {
    if (changedIds.has(entry.id) && plan.content.has(entry.id)) {
      content.set(entry.id, plan.content.get(entry.id));
      continue;
    }
    content.set(entry.id, readContentFiles(join(plan.repoRoot, CONTENT_REL, entry.id)));
  }
  return content;
}

/* ------------------------------------------------------------------ */
/* Review directory                                                    */
/* ------------------------------------------------------------------ */

function renderFullDiff(plan) {
  return (
    unifiedDiff(plan.currentRegistryText, plan.proposedRegistryText, "a/" + REGISTRY_REL, "b/" + REGISTRY_REL) +
    unifiedDiff(plan.currentLockText, plan.proposedLockText, "a/" + LOCK_REL, "b/" + LOCK_REL)
  );
}

/**
 * Write the review directory. It mirrors the repository layout under
 * "sources/" so the proposed lockfile can be verified with the core
 * verifier exactly as it will be after applying.
 */
export function writeReview(plan, reviewDir) {
  if (existsSync(reviewDir)) {
    const entries = readdirSync(reviewDir);
    if (entries.length > 0 && !existsSync(join(reviewDir, "ingest.json"))) {
      throw new IngestError(
        "INGEST_REVIEW_INVALID",
        "review directory " + reviewDir + " is not empty and was not created by ingest-sources; remove it or pass --review <dir>",
        4,
      );
    }
    rmSync(reviewDir, { recursive: true, force: true });
  }
  mkdirSync(reviewDir, { recursive: true });
  const content = reviewContent(plan);
  for (const [id, files] of content) {
    for (const file of files) {
      writeFileAtomic(join(reviewDir, CONTENT_REL, id, ...file.path.split("/")), file.stored);
    }
  }
  writeFileAtomic(join(reviewDir, REGISTRY_REL), plan.proposedRegistryText);
  writeFileAtomic(join(reviewDir, LOCK_REL), plan.proposedLockText);
  writeFileAtomic(join(reviewDir, "ingest.diff"), renderFullDiff(plan));
  writeFileAtomic(join(reviewDir, "ingest-summary.md"), renderSummaryTable(plan.changes));
  const summary = {
    schema_version: 1,
    tool: "ingest-sources",
    registry: REGISTRY_REL,
    lock: LOCK_REL,
    sources: plan.changes
      .filter((change) => change.changed)
      .map((change) => ({
        id: change.id,
        version: change.after.version,
        commit: change.after.commit,
        license: change.afterLicense,
        bytes: change.afterBytes,
        sha256: change.after.contentSha256,
      })),
  };
  writeFileAtomic(join(reviewDir, "ingest.json"), JSON.stringify(summary, null, 2) + "\n");
  return reviewDir;
}

/* ------------------------------------------------------------------ */
/* Apply                                                               */
/* ------------------------------------------------------------------ */

function restoreBackup(repoRoot, backupDir, changedEntries = []) {
  const registryPath = join(repoRoot, REGISTRY_REL);
  const lockPath = join(repoRoot, LOCK_REL);
  const contentRoot = join(repoRoot, CONTENT_REL);
  if (existsSync(join(backupDir, "registry.toml"))) {
    copyFileSync(join(backupDir, "registry.toml"), registryPath + ".restore");
    renameSync(registryPath + ".restore", registryPath);
  }
  if (existsSync(join(backupDir, "registry.lock.json"))) {
    copyFileSync(join(backupDir, "registry.lock.json"), lockPath + ".restore");
    renameSync(lockPath + ".restore", lockPath);
  }
  const backupContent = join(backupDir, "content");
  if (existsSync(backupContent)) {
    for (const id of readdirSync(backupContent)) {
      const target = join(contentRoot, id);
      rmSync(target, { recursive: true, force: true });
      cpSync(join(backupContent, id), target, { recursive: true });
    }
  }
  for (const entry of changedEntries) {
    if (!existsSync(join(backupContent, entry.id))) {
      rmSync(join(contentRoot, entry.id), { recursive: true, force: true });
    }
  }
}

/**
 * Install a reviewed state.
 *
 * Refuses unless the review directory parses, its content verifies against the
 * proposed lockfile and its recorded diff is exactly the diff between the
 * repository and the proposed documents. Every file is written through a
 * fsync'd temporary file and a rename, and a backup restores the previous
 * state if any step fails.
 */
export function applyReview(repoRoot, reviewDir) {
  const reviewRegistryPath = join(reviewDir, REGISTRY_REL);
  const reviewLockPath = join(reviewDir, LOCK_REL);
  const diffPath = join(reviewDir, "ingest.diff");
  if (!existsSync(reviewRegistryPath) || !existsSync(reviewLockPath) || !existsSync(diffPath) || !existsSync(join(reviewDir, "ingest.json"))) {
    throw new IngestError("INGEST_REVIEW_MISSING", reviewDir + " is not a complete review directory; run --update first", 4);
  }
  const proposedRegistryText = readTextFile(reviewRegistryPath, "reviewed registry");
  const proposedLockText = readTextFile(reviewLockPath, "reviewed lockfile");
  const proposedRegistry = parseRegistry(proposedRegistryText);
  const proposedLock = parseLockfile(proposedLockText, proposedRegistry);
  verifyLockedContent(reviewDir, proposedRegistry, proposedLock);

  const currentRegistryText = readTextFile(join(repoRoot, REGISTRY_REL), "registry");
  const currentLockText = readTextFile(join(repoRoot, LOCK_REL), "lockfile");
  const currentRegistry = parseRegistry(currentRegistryText);
  const { lock: currentLock } = reduceRegistryForLock(currentRegistry, currentLockText);

  if (currentRegistryText === proposedRegistryText && currentLockText === proposedLockText) {
    verifyLockedContent(repoRoot, proposedRegistry, proposedLock);
    return { alreadyApplied: true, applied: [] };
  }

  const expectedDiff =
    unifiedDiff(currentRegistryText, proposedRegistryText, "a/" + REGISTRY_REL, "b/" + REGISTRY_REL) +
    unifiedDiff(currentLockText, proposedLockText, "a/" + LOCK_REL, "b/" + LOCK_REL);
  const recordedDiff = readTextFile(diffPath, "reviewed diff");
  if (recordedDiff !== expectedDiff) {
    throw new IngestError(
      "INGEST_REVIEW_STALE",
      "the reviewed diff does not match the proposed files and the repository; regenerate it with --update and review it again",
      4,
    );
  }

  const currentById = new Map(currentLock.sources.map((entry) => [entry.id, entry]));
  const changedEntries = proposedLock.sources.filter((entry) => currentById.get(entry.id)?.contentSha256 !== entry.contentSha256);

  const backupDir = join(repoRoot, "reports", ".ingest-rollback");
  if (existsSync(backupDir)) {
    throw new IngestError(
      "INGEST_ROLLBACK_PENDING",
      "a previous apply left " + backupDir + "; inspect it, restore or remove it, then retry",
      4,
    );
  }
  mkdirSync(join(backupDir, "content"), { recursive: true });
  copyFileSync(join(repoRoot, REGISTRY_REL), join(backupDir, "registry.toml"));
  copyFileSync(join(repoRoot, LOCK_REL), join(backupDir, "registry.lock.json"));
  for (const entry of changedEntries) {
    const currentContent = join(repoRoot, CONTENT_REL, entry.id);
    if (existsSync(currentContent)) cpSync(currentContent, join(backupDir, "content", entry.id), { recursive: true });
  }

  try {
    for (const entry of changedEntries) {
      const staging = join(repoRoot, CONTENT_REL, "." + entry.id + ".ingest-new");
      rmSync(staging, { recursive: true, force: true });
      cpSync(join(reviewDir, CONTENT_REL, entry.id), staging, { recursive: true });
      rmSync(join(repoRoot, CONTENT_REL, entry.id), { recursive: true, force: true });
      renameSync(staging, join(repoRoot, CONTENT_REL, entry.id));
    }
    writeFileAtomic(join(repoRoot, REGISTRY_REL), proposedRegistryText);
    writeFileAtomic(join(repoRoot, LOCK_REL), proposedLockText);
    verifyLockedContent(repoRoot, proposedRegistry, proposedLock);
  } catch (error) {
    for (const entry of changedEntries) {
      rmSync(join(repoRoot, CONTENT_REL, "." + entry.id + ".ingest-new"), { recursive: true, force: true });
    }
    restoreBackup(repoRoot, backupDir, changedEntries);
    rmSync(backupDir, { recursive: true, force: true });
    throw error;
  }
  rmSync(backupDir, { recursive: true, force: true });
  return { alreadyApplied: false, applied: changedEntries.map((entry) => entry.id) };
}

/* ------------------------------------------------------------------ */
/* Entry point                                                         */
/* ------------------------------------------------------------------ */

/**
 * Run one ingestion mode. Returns the process exit code; it never calls
 * process.exit so tests can exercise every path in-process.
 */
export async function runIngest(options, { repoRoot = REPO_ROOT, env = process.env, stdout = process.stdout, stderr = process.stderr } = {}) {
  try {
    if (options.help) {
      stdout.write(USAGE + "\n");
      return 0;
    }
    if (options.network && env[NETWORK_ENV] !== "1") {
      throw new IngestError(
        "INGEST_NETWORK_DISABLED",
        "--network requires " + NETWORK_ENV + "=1 in the environment; the normal suite never enables it",
        2,
      );
    }
    const reviewDir = options.review ?? join(repoRoot, DEFAULT_REVIEW_REL);
    if (options.mode === "apply") {
      const result = applyReview(repoRoot, reviewDir);
      if (result.alreadyApplied) stdout.write("already applied: the repository matches the reviewed state\n");
      else stdout.write("applied " + result.applied.length + " source(s): " + result.applied.join(", ") + "\n");
      return 0;
    }
    const metadata = options.bundle === null ? { sources: {} } : readBundleMetadata(options.bundle);
    const plan = await planIngest({
      repoRoot,
      sourceId: options.source,
      bundle: options.bundle,
      network: options.network,
      metadata,
      env,
    });
    const table = renderSummaryTable(plan.changes);
    if (options.mode === "check") {
      stdout.write(table);
      const drifted = plan.changes.filter((change) => change.changed).length;
      if (drifted === 0) {
        stdout.write("no drift: " + plan.changes.length + " source(s) match the pinned registry and lockfile\n");
        return 0;
      }
      stdout.write("drift: " + drifted + " source(s) differ; run npm run ingest:update to write a review\n");
      return 1;
    }
    const changed = plan.changes.filter((change) => change.changed).length;
    if (changed === 0) {
      stdout.write(table);
      stdout.write("no changes: nothing written\n");
      return 0;
    }
    writeReview(plan, reviewDir);
    stdout.write(table);
    stdout.write("review written to " + reviewDir + "\n");
    stdout.write("inspect " + join(reviewDir, "ingest.diff") + " and " + join(reviewDir, "ingest-summary.md") + ", then run: npm run ingest:apply -- --review " + reviewDir + "\n");
    return 0;
  } catch (error) {
    if (error instanceof IngestError) {
      stderr.write(error.code + ": " + error.message + "\n");
      return error.exitCode;
    }
    if (error && error.name === "RegistryError" && typeof error.code === "string") {
      stderr.write(error.code + ": " + error.message + "\n");
      return 4;
    }
    const message = error && typeof error.message === "string" ? error.message : String(error);
    stderr.write("INGEST_FAILED: " + message + "\n");
    return 1;
  }
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(error.code + ": " + error.message + "\n" + USAGE + "\n");
    process.exitCode = error.exitCode ?? 2;
    return;
  }
  process.exitCode = await runIngest(options);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
