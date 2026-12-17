/**
 * `snapshot`: inspect and operate on installed snapshots.
 *
 * Contract (docs/public/API.md §4.6):
 *
 * - `snapshot list` enumerates the store in snapshot-ID order with a
 *   verified/broken status per entry; a broken entry never aborts the list;
 * - `snapshot show <id>` prints the manifest summary (sources, units, bytes)
 *   and refuses a directory whose manifest identity is not the requested ID;
 * - `snapshot verify [<id>|--all]` fully verifies one snapshot, every
 *   installed snapshot or the session-pinned one; an altered snapshot is exit
 *   4 with the offending unit path;
 * - `snapshot activate <id>` fully verifies the target and only then writes a
 *   new session pin atomically. It never writes to a snapshot and never
 *   rewrites the configuration, so a project config that pins another ID must
 *   be updated separately (documented limitation).
 *
 * Read-only queries over the store (list, show, verify of an explicit ID,
 * verify --all) do not require a session. Only `verify` without an ID and
 * `activate` touch the session.
 */
import {
  SNAPSHOT_ID_PATTERN,
  activateSession,
  isSnapshotError,
  listSnapshots,
  loadSession,
  readSnapshotManifest,
  resolveConfig,
  resolveSnapshotDirectory,
  snapshotId as manifestIdOf,
  toPosixPath,
  verifySnapshot,
  type SnapshotManifest,
} from "@nuxt-skills/core";
import { quoteForDisplay, type ParsedArgs } from "../args.js";
import { IntegrityError, NotFoundError, UnavailableError, UsageError } from "../exit-codes.js";
import { configOverridesFor, mapSnapshotError } from "./snapshot-context.js";

/** Subcommands accepted by `snapshot`, in help order. */
export const SNAPSHOT_SUBCOMMANDS = Object.freeze([
  "list",
  "show",
  "verify",
  "activate",
] as const);
export type SnapshotSubcommand = (typeof SNAPSHOT_SUBCOMMANDS)[number];

/** One installed snapshot and its verification status. */
export interface SnapshotListEntry {
  readonly id: string;
  readonly status: "verified" | "broken";
  /** Stable core error code when broken, else null. */
  readonly errorCode: string | null;
}

/** JSON payload of a successful `snapshot list`. */
export interface SnapshotListData {
  readonly action: "list";
  readonly snapshots: readonly SnapshotListEntry[];
}

/** Manifest summary of one installed snapshot. */
export interface SnapshotSummary {
  readonly id: string;
  readonly sourceCount: number;
  readonly unitCount: number;
  readonly byteCount: number;
}

/** JSON payload of a successful `snapshot show`. */
export interface SnapshotShowData {
  readonly action: "show";
  readonly snapshot: SnapshotSummary;
}

/** One verification result inside `snapshot verify`. */
export interface SnapshotVerifyEntry {
  readonly id: string;
  readonly ok: boolean;
  readonly errorCode: string | null;
  /** Offending unit path when the core error names one. */
  readonly unitPath: string | null;
}

/** JSON payload of a successful `snapshot verify`. */
export interface SnapshotVerifyData {
  readonly action: "verify";
  readonly verified: number;
  readonly failed: number;
  readonly snapshots: readonly SnapshotVerifyEntry[];
}

/** JSON payload of a successful `snapshot activate`. */
export interface SnapshotActivateData {
  readonly action: "activate";
  readonly snapshotId: string;
  readonly previousSnapshotId: string | null;
  readonly sessionFile: string;
}

export type SnapshotData =
  | SnapshotListData
  | SnapshotShowData
  | SnapshotVerifyData
  | SnapshotActivateData;

/** Rendered outcome of a successful `snapshot`. */
export interface SnapshotOutcome {
  readonly data: SnapshotData;
  readonly snapshotId?: string;
  readonly human: string;
}

/** Options for `runSnapshotCommand`; the binary supplies its version. */
export interface SnapshotOptions {
  readonly toolVersion?: string;
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** Validate one snapshot ID argument before touching the store. */
export function parseSnapshotIdArgument(raw: string): string {
  if (!SNAPSHOT_ID_PATTERN.test(raw)) {
    throw new UsageError(
      "USAGE_SNAPSHOT_ID_INVALID",
      `invalid snapshot ID ${quoteForDisplay(raw)}: expected sha256:<64 lowercase hex>`,
    );
  }
  return raw;
}

/** Validate the subcommand token. */
export function parseSnapshotSubcommand(raw: string | undefined): SnapshotSubcommand {
  if (raw === undefined) {
    throw new UsageError("USAGE_SNAPSHOT_SUBCOMMAND_REQUIRED", `snapshot requires a subcommand: ${SNAPSHOT_SUBCOMMANDS.join(", ")}`);
  }
  if ((SNAPSHOT_SUBCOMMANDS as readonly string[]).includes(raw)) {
    return raw as SnapshotSubcommand;
  }
  throw new UsageError(
    "USAGE_UNKNOWN_SUBCOMMAND",
    `unknown snapshot subcommand: ${quoteForDisplay(raw)}`,
  );
}

function summaryOf(id: string, manifest: SnapshotManifest): SnapshotSummary {
  let byteCount = 0;
  for (const unit of manifest.units) byteCount += unit.bytes;
  return Object.freeze({
    id,
    sourceCount: manifest.sources.length,
    unitCount: manifest.units.length,
    byteCount,
  });
}

function notFoundSnapshot(id: string): NotFoundError {
  return new NotFoundError("NOT_FOUND_SNAPSHOT", `unknown snapshot: ${id}`);
}

/** Read the manifest of an explicit snapshot ID, mapping a missing store entry to exit 3. */
function readExplicitManifest(storeDir: string, id: string): SnapshotManifest {
  const directory = resolveSnapshotDirectory(storeDir, id);
  try {
    return readSnapshotManifest(directory);
  } catch (error) {
    if (isSnapshotError(error) && error.code === "SNAPSHOT_NOT_FOUND") throw notFoundSnapshot(id);
    throw error;
  }
}

/** One verification result with the exact core message of a failure. */
export interface SnapshotVerifyResult {
  readonly entry: SnapshotVerifyEntry;
  /** Exact core message for the failure, or null when verified. */
  readonly message: string | null;
}

/** Failing snapshots listed in one aggregate verify message. */
export const MAX_VERIFY_FAILURES_REPORTED = 2;

/**
 * Fully verify one stored snapshot and never throw a verification failure:
 * the caller decides whether it is an error (`snapshot verify`, `verify`)
 * or just a status (`snapshot list`).
 */
export function verifyStoredSnapshot(id: string, directory: string): SnapshotVerifyResult {
  try {
    verifySnapshot({ directory, expectedId: id });
    return Object.freeze({
      entry: Object.freeze({ id, ok: true, errorCode: null, unitPath: null }),
      message: null,
    });
  } catch (error) {
    if (!isSnapshotError(error)) throw error;
    return Object.freeze({
      entry: Object.freeze({ id, ok: false, errorCode: error.code, unitPath: error.path }),
      message: error.message,
    });
  }
}

/** Snapshot-ID ascending order (UTF-16 code unit order). */
export function compareSnapshotEntries(
  left: { readonly id: string },
  right: { readonly id: string },
): number {
  return compareStrings(left.id, right.id);
}

/**
 * Bounded-by-construction aggregate message: counts, the first
 * `MAX_VERIFY_FAILURES_REPORTED` failures with their code and offending unit
 * path, and how many more were omitted. The CLI envelope bound still applies.
 */
export function snapshotVerifyFailureMessage(
  failed: readonly SnapshotVerifyResult[],
  total: number,
): string {
  const shown = failed.slice(0, MAX_VERIFY_FAILURES_REPORTED).map((outcome) => {
    const path = outcome.entry.unitPath === null ? "" : ` at ${quoteForDisplay(outcome.entry.unitPath)}`;
    return `${outcome.entry.id}: ${outcome.entry.errorCode ?? "SNAPSHOT_INVALID"}${path}`;
  });
  const omitted = failed.length - shown.length;
  return `${failed.length} of ${total} snapshots failed verification: ${shown.join("; ")}${omitted > 0 ? `; +${omitted} more` : ""}`;
}

function runList(parsed: ParsedArgs): SnapshotOutcome {
  if (parsed.positionals.length > 2) {
    throw new UsageError("USAGE_UNEXPECTED_ARGUMENT", "snapshot list accepts no arguments");
  }
  const config = resolveConfig({ overrides: configOverridesFor(parsed), cwd: process.cwd() });
  const entries: SnapshotListEntry[] = [];
  for (const stored of listSnapshots(config.snapshotStore)) {
    const outcome = verifyStoredSnapshot(stored.id, stored.directory);
    const status: SnapshotListEntry["status"] = outcome.entry.ok ? "verified" : "broken";
    entries.push(Object.freeze({ id: stored.id, status, errorCode: outcome.entry.errorCode }));
  }
  entries.sort(compareSnapshotEntries);
  const data: SnapshotListData = Object.freeze({
    action: "list",
    snapshots: Object.freeze(entries),
  });
  const human =
    entries.length === 0
      ? "no snapshots installed\n"
      : `${entries.map((entry) => `${entry.id}  ${entry.status}${entry.errorCode === null ? "" : `  ${entry.errorCode}`}`).join("\n")}\n`;
  return Object.freeze({ data, human });
}

function runShow(parsed: ParsedArgs): SnapshotOutcome {
  const idArgument = parsed.positionals[2];
  if (idArgument === undefined) {
    throw new UsageError("USAGE_SNAPSHOT_ID_REQUIRED", "snapshot show requires a snapshot ID");
  }
  if (parsed.positionals.length > 3) {
    throw new UsageError("USAGE_UNEXPECTED_ARGUMENT", "snapshot show accepts exactly one ID");
  }
  const id = parseSnapshotIdArgument(idArgument);
  const config = resolveConfig({ overrides: configOverridesFor(parsed), cwd: process.cwd() });
  const manifest = readExplicitManifest(config.snapshotStore, id);
  if (manifestIdOf(manifest) !== id) {
    throw new IntegrityError(
      "SNAPSHOT_ID_MISMATCH",
      `snapshot ${id} does not match its manifest`,
    );
  }
  const snapshot = summaryOf(id, manifest);
  const data: SnapshotShowData = Object.freeze({ action: "show", snapshot });
  const human = [
    snapshot.id,
    `sources: ${snapshot.sourceCount}`,
    `units: ${snapshot.unitCount}`,
    `bytes: ${snapshot.byteCount}`,
  ].join("\n") + "\n";
  return Object.freeze({ data, snapshotId: id, human });
}

function runVerify(parsed: ParsedArgs): SnapshotOutcome {
  const idArgument = parsed.positionals[2];
  if (parsed.positionals.length > 3) {
    throw new UsageError("USAGE_UNEXPECTED_ARGUMENT", "snapshot verify accepts at most one ID");
  }
  if (idArgument !== undefined && parsed.options.all) {
    throw new UsageError("USAGE_OPTION_NOT_ALLOWED", "--all cannot be combined with a snapshot ID");
  }
  const explicitId = idArgument === undefined ? null : parseSnapshotIdArgument(idArgument);
  const config = resolveConfig({ overrides: configOverridesFor(parsed), cwd: process.cwd() });

  let targets: readonly { id: string; directory: string }[];
  if (parsed.options.all) {
    targets = listSnapshots(config.snapshotStore).map((stored) => ({
      id: stored.id,
      directory: stored.directory,
    }));
  } else if (explicitId !== null) {
    targets = [
      { id: explicitId, directory: resolveSnapshotDirectory(config.snapshotStore, explicitId) },
    ];
  } else {
    const session = loadSession(config);
    targets = [
      {
        id: session.snapshotId,
        directory: resolveSnapshotDirectory(config.snapshotStore, session.snapshotId),
      },
    ];
  }

  const outcomes: SnapshotVerifyResult[] = targets.map((target) =>
    verifyStoredSnapshot(target.id, target.directory),
  );
  const entries = outcomes.map((outcome) => outcome.entry).sort(compareSnapshotEntries);
  const failed = outcomes.filter((outcome) => !outcome.entry.ok);
  if (failed.length > 0) {
    const first = failed[0] as SnapshotVerifyResult;
    if (outcomes.length === 1 && first.entry.errorCode === "SNAPSHOT_NOT_FOUND") {
      if (explicitId !== null) {
        throw new NotFoundError("NOT_FOUND_SNAPSHOT", `unknown snapshot: ${first.entry.id}`);
      }
      throw new UnavailableError(
        "SESSION_SNAPSHOT_UNAVAILABLE",
        `the pinned snapshot is not installed: ${first.entry.id}`,
      );
    }
    if (outcomes.length === 1) {
      throw new IntegrityError(first.entry.errorCode ?? "SNAPSHOT_INVALID", first.message ?? "snapshot failed verification");
    }
    throw new IntegrityError(
      first.entry.errorCode ?? "SNAPSHOT_INVALID",
      snapshotVerifyFailureMessage(failed, outcomes.length),
    );
  }

  const data: SnapshotVerifyData = Object.freeze({
    action: "verify",
    verified: entries.length,
    failed: 0,
    snapshots: Object.freeze(entries),
  });
  const human =
    entries.length === 0
      ? "no snapshots installed\n"
      : `${entries.map((entry) => `${entry.id}  verified`).join("\n")}\n`;
  // API §4.6: `--all` belongs to no single snapshot, even when the store
  // holds exactly one. Only an explicit ID or the session pin names one.
  const snapshotId =
    entries.length === 1 && !parsed.options.all ? entries[0]?.id : undefined;
  return Object.freeze(snapshotId === undefined ? { data, human } : { data, snapshotId, human });
}

function runActivate(parsed: ParsedArgs, options: SnapshotOptions): SnapshotOutcome {
  const idArgument = parsed.positionals[2];
  if (idArgument === undefined) {
    throw new UsageError("USAGE_SNAPSHOT_ID_REQUIRED", "snapshot activate requires a snapshot ID");
  }
  if (parsed.positionals.length > 3) {
    throw new UsageError("USAGE_UNEXPECTED_ARGUMENT", "snapshot activate accepts exactly one ID");
  }
  if (parsed.options.all) {
    throw new UsageError("USAGE_OPTION_NOT_ALLOWED", "--all is only valid for: snapshot verify");
  }
  const id = parseSnapshotIdArgument(idArgument);
  if (parsed.options.snapshot !== null && parsed.options.snapshot !== id) {
    throw new UsageError(
      "USAGE_SNAPSHOT_CONFLICT",
      "--snapshot disagrees with the ID to activate",
    );
  }
  const config = resolveConfig({ overrides: configOverridesFor(parsed), cwd: process.cwd() });
  const result = activateSession({
    config,
    snapshotId: id,
    ...(options.toolVersion === undefined ? {} : { toolVersion: options.toolVersion }),
  });
  const data: SnapshotActivateData = Object.freeze({
    action: "activate",
    snapshotId: result.session.snapshotId,
    previousSnapshotId: result.previousSnapshotId,
    sessionFile: toPosixPath(result.sessionFile),
  });
  const human = [
    `activated ${data.snapshotId}`,
    `  session: ${data.sessionFile}`,
    `  previous: ${data.previousSnapshotId ?? "none"}`,
  ].join("\n") + "\n";
  return Object.freeze({ data, snapshotId: data.snapshotId, human });
}

function dispatch(parsed: ParsedArgs, options: SnapshotOptions): SnapshotOutcome {
  const subcommand = parseSnapshotSubcommand(parsed.positionals[1]);
  switch (subcommand) {
    case "list":
      if (parsed.options.all) {
        throw new UsageError("USAGE_OPTION_NOT_ALLOWED", "--all is only valid for: snapshot verify");
      }
      return runList(parsed);
    case "show":
      if (parsed.options.all) {
        throw new UsageError("USAGE_OPTION_NOT_ALLOWED", "--all is only valid for: snapshot verify");
      }
      return runShow(parsed);
    case "verify":
      return runVerify(parsed);
    case "activate":
      return runActivate(parsed, options);
  }
}

/**
 * Run `snapshot` for one parsed invocation. Every core or filesystem failure
 * is mapped to a `CliError` carrying the documented exit code; a store or
 * snapshot that is not installed is exit 5, an invalid one exit 4 and an
 * unknown explicit ID exit 3.
 */
export function runSnapshotCommand(parsed: ParsedArgs, options: SnapshotOptions = {}): SnapshotOutcome {
  try {
    return dispatch(parsed, options);
  } catch (error) {
    throw mapSnapshotError(error);
  }
}
