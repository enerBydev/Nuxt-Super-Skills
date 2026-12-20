#!/usr/bin/env node
/**
 * Publish only verified, immutable snapshots with a coherent lockfile.
 *
 * Usage: node scripts/publish-snapshot.mjs [--check|--publish|--dry-run]
 *          --snapshot <dir> [--id <sha256:...>] [--store <dir>] [--json] [--quiet]
 *
 * Modes (exactly one; --dry-run is the default):
 *
 *   --check    Validate the candidate snapshot (full verifySnapshot, manifest
 *              identity, registry/lockfile consistency through
 *              verifyLockedContent and the manifest source pins) and the
 *              repository lockfile. Writes nothing. Exit 0 when the
 *              repository lockfile is already the candidate's, 1 on drift.
 *   --dry-run  Same validation and the same reviewable diff, but always exit
 *              0 when the candidate is valid and the repository is coherent.
 *              This is the default when no mode is given. Writes nothing.
 *   --publish  Publish the verified snapshot into the distribution store and,
 *              when it differs, replace sources/registry.lock.json with the
 *              snapshot's lockfile. The store is content-addressed: an
 *              identical republish reuses the existing entry (same ID, one
 *              entry) and no other snapshot is ever deleted, so the previous
 *              ID stays available for rollback (snapshot activate).
 *
 * Options:
 *
 *   --snapshot <dir>  Candidate snapshot directory (required). It may be a
 *                     store entry or any copied bundle; when its name is
 *                     sha256-<hex>, that ID must match the manifest.
 *   --id <sha256:...> Require this exact snapshot ID.
 *   --store <dir>     Distribution snapshot store (default: snapshots/).
 *   --json            One machine-readable object; no host paths.
 *   --quiet           Suppress the human summary (never an error).
 *
 * Ordering: every validation, including the repository content against the
 * candidate lockfile and the manifest source pins, happens before the first
 * write. Publication (atomic stage/commit) precedes the lockfile replacement;
 * a failed lockfile write leaves the immutable snapshot published and the
 * command can be repeated safely. The lockfile replacement is a
 * compare-and-swap under an exclusive guard file (O_EXCL): if the lockfile
 * bytes changed since the plan was verified it fails with
 * PUBLISH_LOCK_CHANGED instead of overwriting the concurrent edit, and a
 * publisher that loses the guard fails with PUBLISH_LOCK_BUSY. Both are exit
 * 4. A crashed publisher can leave the guard behind (`git index.lock`
 * semantics): it is removed by hand after confirming that PID is gone, never
 * automatically, because unlinking it after a liveness check would race with
 * a new holder. Offline only: this script never performs a network request.
 *
 * Exit codes: 0 success (and --check without drift), 2 usage, 4 integrity or
 * validation failure, 5 store or snapshot unavailable, 1 unexpected I/O
 * failure (--check exits 1 on lockfile drift).
 */
import { randomBytes } from "node:crypto";
import { constants, closeSync, existsSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { unifiedDiff } from "./ingest-sources.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CORE_ENTRY = resolve(REPO_ROOT, "packages/core/dist/index.js");
const REGISTRY_REL = "sources/registry.toml";
const LOCK_REL = "sources/registry.lock.json";
const DEFAULT_STORE_REL = "snapshots";
const TOOL_VERSION = "publish-snapshot";

if (!existsSync(CORE_ENTRY)) {
  throw new Error("the core package is not built; run npm run build first");
}

const {
  REGISTRY_LIMITS,
  SNAPSHOT_ID_PATTERN,
  SNAPSHOT_LIMITS,
  commitSnapshot,
  discardStagedSnapshot,
  fsyncDirectory,
  listSnapshots,
  parseLockfile,
  parseRegistry,
  readFileNoFollow,
  sha256,
  stageSnapshot,
  verifyLockedContent,
  verifySnapshot,
  writeFileExclusive,
} = await import(CORE_ENTRY);

export const USAGE = [
  "Usage: node scripts/publish-snapshot.mjs [--check|--publish|--dry-run] --snapshot <dir> [options]",
  "",
  "Modes (exactly one; --dry-run is the default):",
  "  --check              validate the candidate and the repository lockfile; write nothing",
  "  --dry-run            validate and print the planned publication; write nothing (default)",
  "  --publish            publish the verified snapshot and refresh the lockfile",
  "",
  "Options:",
  "  --snapshot <dir>     candidate snapshot directory (required)",
  "  --id <sha256:...>    require this exact snapshot ID",
  "  --store <dir>        distribution snapshot store (default: snapshots/)",
  "  --json               one machine-readable object",
  "  --quiet              suppress the human summary",
  "  -h, --help           show this help",
  "",
  "Exit codes: 0 success, 2 usage, 4 integrity/validation, 5 store or snapshot",
  "unavailable, 1 unexpected failure (--check exits 1 on lockfile drift).",
].join("\n");

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

/** Typed publication failure with a stable code and an exit code. */
export class PublishError extends Error {
  constructor(code, message, exitCode = 1) {
    super(message);
    this.name = "PublishError";
    this.code = code;
    this.exitCode = exitCode;
  }
}

function exitCodeFor(error) {
  if (error instanceof PublishError) return error.exitCode;
  if (error && typeof error === "object" && error.name === "SnapshotError") {
    if (error.code === "SNAPSHOT_NOT_FOUND" || error.code === "SNAPSHOT_STORE_INVALID") return 5;
    if (error.code === "SNAPSHOT_WRITE_FAILED") return 1;
    return 4;
  }
  if (error && typeof error === "object" && (error.name === "RegistryError" || error.name === "FsSafeError")) return 4;
  return 1;
}

function describe(error) {
  if (error && typeof error === "object" && typeof error.code === "string") {
    return {
      code: error.code,
      message: typeof error.message === "string" ? error.message : error.code,
      exitCode: exitCodeFor(error),
    };
  }
  return { code: "PUBLISH_FAILED", message: "snapshot publication failed", exitCode: 1 };
}

/* ------------------------------------------------------------------ */
/* Arguments                                                           */
/* ------------------------------------------------------------------ */

/** Parse the CLI arguments. Pure: it never reads the environment. */
export function parseArgs(argv) {
  const options = {
    mode: "dry-run",
    explicitMode: false,
    snapshot: null,
    id: null,
    store: null,
    json: false,
    quiet: false,
    help: false,
  };
  const setMode = (mode) => {
    if (options.explicitMode && options.mode !== mode) {
      throw new PublishError("PUBLISH_USAGE", "--check, --dry-run and --publish are mutually exclusive", 2);
    }
    options.mode = mode;
    options.explicitMode = true;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--check") setMode("check");
    else if (argument === "--publish") setMode("publish");
    else if (argument === "--dry-run") setMode("dry-run");
    else if (argument === "--json") options.json = true;
    else if (argument === "--quiet") options.quiet = true;
    else if (argument === "--help" || argument === "-h") options.help = true;
    else if (argument === "--snapshot" || argument === "--id" || argument === "--store") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new PublishError("PUBLISH_USAGE", argument + " needs a value", 2);
      }
      index += 1;
      if (argument === "--snapshot") options.snapshot = resolve(value);
      else if (argument === "--id") options.id = value;
      else options.store = resolve(value);
    } else {
      throw new PublishError("PUBLISH_USAGE", "unknown argument " + JSON.stringify(argument), 2);
    }
  }
  return options;
}

/* ------------------------------------------------------------------ */
/* Reading a verified snapshot                                         */
/* ------------------------------------------------------------------ */

function readSnapshotUnit(directory, manifest, unitPath, maxBytes) {
  const unit = manifest.units.find((candidate) => candidate.path === unitPath);
  if (unit === undefined) {
    const error = new Error("the snapshot has no " + unitPath + " unit");
    error.name = "SnapshotError";
    error.code = "SNAPSHOT_UNIT_MISSING";
    error.path = unitPath;
    throw error;
  }
  const bytes = readFileNoFollow(join(directory, ...unitPath.split("/")), maxBytes);
  if (bytes.byteLength !== unit.bytes || sha256(bytes) !== unit.sha256) {
    const error = new Error("unit changed after verification");
    error.name = "SnapshotError";
    error.code = "SNAPSHOT_UNIT_HASH_MISMATCH";
    error.path = unitPath;
    throw error;
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

/**
 * Fully verify a candidate snapshot and re-prove its registry/lockfile
 * consistency: verifySnapshot already covers identity, the exact unit set,
 * every hash and the provenance, and this re-runs verifyLockedContent on the
 * snapshot's own registry and lockfile so a failure is attributed precisely.
 */
export function inspectCandidate({ snapshotDir, expectedId = null }) {
  const verification = verifySnapshot({
    directory: snapshotDir,
    ...(expectedId === null ? {} : { expectedId }),
  });
  const directory = verification.directory;
  const manifest = verification.manifest;
  const registryText = readSnapshotUnit(
    directory,
    manifest,
    "sources/registry.toml",
    REGISTRY_LIMITS.maxRegistryBytes,
  );
  const lockText = readSnapshotUnit(
    directory,
    manifest,
    "sources/registry.lock.json",
    REGISTRY_LIMITS.maxLockBytes,
  );
  const registry = parseRegistry(registryText);
  const lock = parseLockfile(lockText, registry);
  verifyLockedContent(directory, registry, lock);
  assertManifestPins(manifest, registry, lock);
  return { directory, verification, manifest, registry, lock, lockText };
}

/* ------------------------------------------------------------------ */
/* Repository state                                                    */
/* ------------------------------------------------------------------ */

function readTextInput(file, label, maxBytes) {
  let bytes;
  try {
    bytes = readFileNoFollow(file, maxBytes);
  } catch (error) {
    if (error && typeof error === "object" && error.code === "NOT_FOUND") {
      throw new PublishError("PUBLISH_INPUT_MISSING", label + " does not exist: " + basename(file), 4);
    }
    if (error && typeof error === "object" && error.name === "FsSafeError") {
      throw new PublishError("PUBLISH_INPUT_INVALID", label + " cannot be read (" + error.code + ")", 4);
    }
    throw error;
  }
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

/**
 * Load the repository registry/lockfile pair and prove that the committed
 * content still matches it. A stale pair fails closed before anything is
 * planned or written.
 */
export function inspectRepository({ repoRoot = REPO_ROOT } = {}) {
  const registryPath = join(repoRoot, REGISTRY_REL);
  const lockPath = join(repoRoot, LOCK_REL);
  const registryText = readTextInput(registryPath, "registry", REGISTRY_LIMITS.maxRegistryBytes);
  const lockText = readTextInput(lockPath, "lockfile", REGISTRY_LIMITS.maxLockBytes);
  const registry = parseRegistry(registryText);
  const lock = parseLockfile(lockText, registry);
  verifyLockedContent(repoRoot, registry, lock);
  return { repoRoot, registryPath, lockPath, registryText, lockText, registry, lock };
}

/* ------------------------------------------------------------------ */
/* Manifest source pins                                                */
/* ------------------------------------------------------------------ */

const PIN_FIELDS = [
  "id",
  "version",
  "commit",
  "retrievedAt",
  "contentSha256",
  "snapshotPath",
  "url",
  "license",
];

/** Project a lockfile plus its registry into the manifest source pin shape. */
export function projectSourcePins(lock, registry) {
  const declarations = new Map(registry.sources.map((source) => [source.id, source]));
  return lock.sources.map((entry) => {
    const declaration = declarations.get(entry.id);
    if (declaration === undefined) {
      throw new PublishError("PUBLISH_PIN_MISMATCH", "lockfile source " + JSON.stringify(entry.id) + " is not declared", 4);
    }
    return {
      id: entry.id,
      version: entry.version,
      commit: entry.commit,
      retrievedAt: entry.retrievedAt,
      contentSha256: entry.contentSha256,
      snapshotPath: entry.snapshotPath,
      url: declaration.url,
      license: declaration.license,
    };
  });
}

/**
 * Require the manifest source pins to equal the registry+lockfile
 * projection, field by field, so a published lockfile always matches the
 * manifest it accompanies.
 */
export function assertManifestPins(manifest, registry, lock) {
  const projected = projectSourcePins(lock, registry);
  if (projected.length !== manifest.sources.length) {
    throw new PublishError(
      "PUBLISH_PIN_MISMATCH",
      "the manifest pins " + manifest.sources.length + " source(s) but the registry+lockfile project " + projected.length,
      4,
    );
  }
  for (let index = 0; index < projected.length; index += 1) {
    const expected = projected[index];
    const actual = manifest.sources[index];
    if (actual === undefined) {
      throw new PublishError("PUBLISH_PIN_MISMATCH", "manifest is missing source " + JSON.stringify(expected.id), 4);
    }
    const fields = PIN_FIELDS.filter((field) => expected[field] !== actual[field]);
    if (fields.length > 0) {
      throw new PublishError(
        "PUBLISH_PIN_MISMATCH",
        "source " + JSON.stringify(expected.id) + ": manifest pin differs from the registry+lockfile projection (" + fields.join(", ") + ")",
        4,
      );
    }
  }
}

/* ------------------------------------------------------------------ */
/* Review rendering                                                    */
/* ------------------------------------------------------------------ */

function transition(before, after) {
  const from = before === null || before === undefined ? "(absent)" : String(before);
  const to = after === null || after === undefined ? "(absent)" : String(after);
  return from === to ? from : from + " -> " + to;
}

const SUMMARY_FIELDS = [
  ["version", "Version"],
  ["commit", "Commit"],
  ["retrievedAt", "Retrieved"],
  ["contentSha256", "Content SHA-256"],
  ["snapshotPath", "Snapshot path"],
];

/**
 * Markdown table of every source whose lock entry changed, with the before
 * and after value of each review field.
 */
export function renderLockSummary(before, after) {
  const beforeById = new Map(before.sources.map((entry) => [entry.id, entry]));
  const afterById = new Map(after.sources.map((entry) => [entry.id, entry]));
  const ids = [...new Set([...beforeById.keys(), ...afterById.keys()])].sort();
  const rows = [];
  let changed = 0;
  for (const id of ids) {
    const previous = beforeById.get(id) ?? null;
    const next = afterById.get(id) ?? null;
    const differs =
      previous === null ||
      next === null ||
      previous.files.length !== next.files.length ||
      SUMMARY_FIELDS.some(([field]) => previous[field] !== next[field]);
    if (!differs) continue;
    changed += 1;
    rows.push(
      "| " +
        id +
        " | " +
        SUMMARY_FIELDS.map(([field]) =>
          transition(previous === null ? null : previous[field], next === null ? null : next[field]),
        ).join(" | ") +
        " | " +
        transition(previous === null ? null : previous.files.length, next === null ? null : next.files.length) +
        " |",
    );
  }
  if (changed === 0) return { text: "No lockfile source changes.\n", changed };
  const table = [
    "| Source | " + SUMMARY_FIELDS.map(([, label]) => label).join(" | ") + " | Files |",
    "| --- | " + SUMMARY_FIELDS.map(() => "---").join(" | ") + " | --- |",
    ...rows,
  ];
  return { text: table.join("\n") + "\n", changed };
}

/* ------------------------------------------------------------------ */
/* Planning                                                            */
/* ------------------------------------------------------------------ */

/**
 * Validate a candidate snapshot and the repository state, and compute the
 * publication plan without writing anything.
 */
export function planPublish({
  repoRoot = REPO_ROOT,
  snapshotDir,
  expectedId = null,
  storeDir = join(repoRoot, DEFAULT_STORE_REL),
} = {}) {
  if (typeof snapshotDir !== "string" || snapshotDir.length === 0) {
    throw new PublishError("PUBLISH_USAGE", "--snapshot <dir> is required", 2);
  }
  if (expectedId !== null && !SNAPSHOT_ID_PATTERN.test(expectedId)) {
    throw new PublishError("PUBLISH_USAGE", "--id must be sha256:<64 lowercase hex>", 2);
  }
  const candidate = inspectCandidate({ snapshotDir, expectedId });
  const repository = inspectRepository({ repoRoot });
  // The candidate lockfile must correspond to the repository registry and the
  // committed content, not only to the snapshot's own copy.
  let candidateLock;
  try {
    candidateLock = parseLockfile(candidate.lockText, repository.registry);
  } catch (error) {
    throw new PublishError(
      "PUBLISH_LOCK_INCOHERENT",
      "the snapshot lockfile does not match " + REGISTRY_REL + ": " + (error && error.message ? error.message : String(error)),
      4,
    );
  }
  verifyLockedContent(repoRoot, repository.registry, candidateLock);
  assertManifestPins(candidate.manifest, repository.registry, candidateLock);
  const snapshotIds = listSnapshots(storeDir).map((entry) => entry.id);
  const summary = renderLockSummary(repository.lock, candidateLock);
  return {
    repoRoot,
    storeDir,
    snapshotId: candidate.verification.id,
    directory: candidate.directory,
    manifest: candidate.manifest,
    verification: candidate.verification,
    lockText: candidate.lockText,
    lock: candidateLock,
    repository,
    diff: unifiedDiff(repository.lockText, candidate.lockText, "a/" + LOCK_REL, "b/" + LOCK_REL),
    summary: summary.text,
    changedSources: changedSourceIds(repository.lock, candidateLock),
    lockChanged: repository.lockText !== candidate.lockText,
    store: { exists: existsSync(storeDir), snapshotIds },
  };
}

function changedSourceIds(before, after) {
  const beforeById = new Map(before.sources.map((entry) => [entry.id, entry]));
  const afterById = new Map(after.sources.map((entry) => [entry.id, entry]));
  const ids = [...new Set([...beforeById.keys(), ...afterById.keys()])].sort();
  return ids.filter((id) => {
    const previous = beforeById.get(id);
    const next = afterById.get(id);
    if (previous === undefined || next === undefined) return true;
    return SUMMARY_FIELDS.some(([field]) => previous[field] !== next[field]) || previous.files.length !== next.files.length;
  });
}

/* ------------------------------------------------------------------ */
/* Publishing                                                          */
/* ------------------------------------------------------------------ */

const LOCK_GUARD_SUFFIX = ".publish-lock";

function decodeLock(bytes) {
  // ignoreBOM keeps the marker in the decoded text; strip it like
  // readTextInput does, or a BOM'd lockfile would never match the planned
  // bytes and every publication would fail PUBLISH_LOCK_CHANGED.
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

/**
 * Serialize lockfile replacement between publishers with an exclusive guard
 * file: O_EXCL is atomic, so exactly one publisher holds it and the others
 * fail with PUBLISH_LOCK_BUSY instead of racing the rename. A guard is never
 * removed by another process: unlinking after a liveness check would race
 * with a new holder and could let two publishers in. A guard left by a
 * crashed publisher is removed by hand after confirming that PID is gone.
 */
function acquireLockGuard(target) {
  const guard = target + LOCK_GUARD_SUFFIX;
  let descriptor;
  try {
    descriptor = openSync(
      guard,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
  } catch (error) {
    if (error && typeof error === "object" && error.code === "EEXIST") {
      throw new PublishError(
        "PUBLISH_LOCK_BUSY",
        "another publication holds " + basename(guard) + "; remove it only if that publisher is gone",
        4,
      );
    }
    throw new PublishError("PUBLISH_WRITE_FAILED", "the publication lock cannot be created", 1);
  }
  try {
    writeSync(descriptor, String(process.pid));
  } catch {
    closeSync(descriptor);
    rmSync(guard, { force: true });
    throw new PublishError("PUBLISH_WRITE_FAILED", "the publication lock cannot be written", 1);
  }
  return { guard, descriptor };
}

function releaseLockGuard(lock) {
  try {
    closeSync(lock.descriptor);
  } catch {
    // The guard is removed by name below.
  }
  rmSync(lock.guard, { force: true });
}

function writeLockfile(plan) {
  const target = plan.repository.lockPath;
  const guard = acquireLockGuard(target);
  // A unique temporary name means two publishers (or a stale one) can never
  // delete or truncate each other's file.
  const temporary = target + ".publish-tmp." + process.pid + "." + randomBytes(8).toString("hex");
  try {
    // Compare-and-swap: the target must still hold the bytes that were read
    // and verified when the candidate was inspected. Any edit since then is
    // refused instead of being silently overwritten.
    let current = null;
    try {
      current = decodeLock(readFileNoFollow(target, REGISTRY_LIMITS.maxLockBytes));
    } catch (error) {
      if (!(error instanceof TypeError) && !(error && typeof error === "object" && error.name === "FsSafeError")) {
        throw error;
      }
    }
    if (current !== plan.repository.lockText) {
      throw new PublishError(
        "PUBLISH_LOCK_CHANGED",
        "the repository lockfile changed after it was verified; rerun the publication",
        4,
      );
    }
    try {
      writeFileExclusive(temporary, plan.lockText, 0o644);
      renameSync(temporary, target);
      fsyncDirectory(dirname(target));
    } catch (error) {
      if (error instanceof PublishError) throw error;
      if (error && typeof error === "object" && error.name === "FsSafeError") {
        throw new PublishError("PUBLISH_WRITE_FAILED", "the lockfile cannot be written (" + error.code + ")", 1);
      }
      throw error;
    }
    const writtenText = decodeLock(readFileNoFollow(target, REGISTRY_LIMITS.maxLockBytes));
    if (writtenText !== plan.lockText) {
      throw new PublishError("PUBLISH_WRITE_FAILED", "the written lockfile does not match the snapshot bytes", 1);
    }
    verifyLockedContent(plan.repoRoot, plan.repository.registry, parseLockfile(writtenText, plan.repository.registry));
  } finally {
    rmSync(temporary, { force: true });
    releaseLockGuard(guard);
  }
}

/**
 * Publish a planned snapshot: stage and atomically commit it into the
 * distribution store, then replace the repository lockfile when it differs.
 * The store is never pruned, so every previous snapshot stays activatable.
 */
export function publishPlan(plan) {
  const staged = stageSnapshot({
    storeDir: plan.storeDir,
    manifest: plan.manifest,
    meta: { toolVersion: TOOL_VERSION },
    readUnit: (unit) =>
      readFileNoFollow(join(plan.directory, ...unit.path.split("/")), SNAPSHOT_LIMITS.maxUnitBytes),
  });
  let commit;
  try {
    commit = commitSnapshot(staged);
  } finally {
    discardStagedSnapshot(staged);
  }
  if (plan.lockChanged) writeLockfile(plan);
  return commit;
}

/* ------------------------------------------------------------------ */
/* Entry point                                                         */
/* ------------------------------------------------------------------ */

function renderHuman(plan, commit, mode, stdout) {
  stdout.write("candidate " + plan.snapshotId + "\n");
  stdout.write(
    "units: " + plan.verification.unitCount +
      " sources: " + plan.verification.sourceCount +
      " bytes: " + plan.verification.byteCount +
      " (verified)\n",
  );
  stdout.write(
    "store: " + plan.storeDir + " (" + plan.store.snapshotIds.length + " snapshot(s)" +
      (plan.store.snapshotIds.includes(plan.snapshotId) ? ", candidate already present)" : ")") + "\n",
  );
  if (plan.lockChanged) {
    stdout.write("lockfile: " + LOCK_REL + " would change (" + plan.changedSources.length + " source(s))\n");
    stdout.write(plan.diff);
    stdout.write(plan.summary);
  } else {
    stdout.write("lockfile: " + LOCK_REL + " already matches the manifest\n");
  }
  if (commit !== null) {
    stdout.write(
      "published " + commit.id + " (" + (commit.created ? "created" : "already installed, reused") + ")\n",
    );
    if (plan.lockChanged) stdout.write("lockfile updated: " + LOCK_REL + "\n");
  } else if (mode === "check") {
    stdout.write(plan.lockChanged ? "check: DRIFT (the lockfile would change)\n" : "check: OK\n");
  } else {
    stdout.write("dry-run: nothing written\n");
  }
  const kept = plan.store.snapshotIds.filter((id) => id !== plan.snapshotId);
  if (kept.length > 0) {
    stdout.write("kept for rollback: " + kept.join(", ") + "\n");
  }
}

function renderJson(plan, commit, mode) {
  return {
    ok: mode !== "check" || !plan.lockChanged,
    command: "publish-snapshot",
    mode,
    snapshotId: plan.snapshotId,
    unitCount: plan.verification.unitCount,
    sourceCount: plan.verification.sourceCount,
    byteCount: plan.verification.byteCount,
    store: {
      exists: plan.store.exists,
      snapshotCount: plan.store.snapshotIds.length,
      published: commit !== null,
      created: commit === null ? null : commit.created,
    },
    lock: {
      changed: plan.lockChanged,
      sourceCount: plan.lock.sources.length,
      changedSources: plan.changedSources,
      diff: plan.diff,
      summary: plan.summary,
    },
    keptSnapshotIds: plan.store.snapshotIds.filter((id) => id !== plan.snapshotId),
  };
}

/**
 * Run one mode. Returns the process exit code; it never calls process.exit so
 * tests can exercise every path in-process.
 */
export function runPublish(options, { repoRoot = REPO_ROOT, stdout = process.stdout, stderr = process.stderr } = {}) {
  try {
    if (options.help) {
      stdout.write(USAGE + "\n");
      return 0;
    }
    const plan = planPublish({
      repoRoot,
      snapshotDir: options.snapshot,
      expectedId: options.id,
      storeDir: options.store ?? join(repoRoot, DEFAULT_STORE_REL),
    });
    const commit = options.mode === "publish" ? publishPlan(plan) : null;
    if (options.json) {
      stdout.write(JSON.stringify(renderJson(plan, commit, options.mode), null, 2) + "\n");
    } else if (!options.quiet) {
      renderHuman(plan, commit, options.mode, stdout);
    }
    return options.mode === "check" && plan.lockChanged ? 1 : 0;
  } catch (error) {
    const { code, message, exitCode } = describe(error);
    if (options.json) {
      stdout.write(JSON.stringify({ ok: false, command: "publish-snapshot", code, message, exitCode }, null, 2) + "\n");
    } else {
      stderr.write(code + ": " + message + "\n");
    }
    return exitCode;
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
  process.exitCode = runPublish(options);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
