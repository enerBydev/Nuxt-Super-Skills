/**
 * `verify`: check the integrity of the pinned snapshot or of every installed
 * snapshot.
 *
 * Contract (docs/public/API.md §4.8):
 *
 * - without `--all`, exactly the session-pinned snapshot is fully verified
 *   (identity, exact entry set, every unit hash and byte length, registry,
 *   lockfile and corpus provenance). It shares `openPinnedSnapshot` with the
 *   read commands, so a missing session, store or snapshot is exit 5, a
 *   corrupt session or snapshot is exit 4 and a `--snapshot` that disagrees
 *   with the pin is refused instead of silently switched;
 * - with `--all`, every installed snapshot is verified and reported. The
 *   store is not required to hold anything: an empty or absent store is exit
 *   5 (unlike `snapshot verify --all`, which reports an empty store as a
 *   successful no-op), and an invalid store is exit 5;
 * - any altered snapshot is exit 4 with a bounded aggregate message that
 *   lists each failing snapshot, its stable error code and the offending unit
 *   path (the first `MAX_VERIFY_FAILURES_REPORTED` in full, the rest as a
 *   count). A well-formed but missing pinned snapshot is exit 5.
 *
 * The command is offline: it only reads local files.
 */
import { listSnapshots, resolveConfig } from "@nuxt-skills/core";
import type { ParsedArgs } from "../args.js";
import { IntegrityError, UnavailableError, UsageError } from "../exit-codes.js";
import {
  configOverridesFor,
  mapSnapshotError,
  openPinnedSnapshot,
} from "./snapshot-context.js";
import {
  compareSnapshotEntries,
  snapshotVerifyFailureMessage,
  verifyStoredSnapshot,
  type SnapshotVerifyData,
  type SnapshotVerifyEntry,
  type SnapshotVerifyResult,
} from "./snapshot.js";

/** Rendered outcome of a successful `verify`. */
export interface VerifyOutcome {
  readonly data: SnapshotVerifyData;
  readonly snapshotId?: string;
  readonly human: string;
}

function successOutcome(entries: readonly SnapshotVerifyEntry[]): VerifyOutcome {
  const data: SnapshotVerifyData = Object.freeze({
    action: "verify",
    verified: entries.length,
    failed: 0,
    snapshots: Object.freeze(entries),
  });
  const human = entries.map((entry) => `${entry.id}  OK`).join("\n") + "\n";
  const snapshotId = entries.length === 1 ? entries[0]?.id : undefined;
  return Object.freeze(snapshotId === undefined ? { data, human } : { data, snapshotId, human });
}

function verifyPinned(parsed: ParsedArgs): VerifyOutcome {
  const pinned = openPinnedSnapshot(parsed);
  return successOutcome([
    Object.freeze({
      id: pinned.snapshotId,
      ok: true,
      errorCode: null,
      unitPath: null,
    }),
  ]);
}

function verifyAll(parsed: ParsedArgs): VerifyOutcome {
  const config = resolveConfig({ overrides: configOverridesFor(parsed), cwd: process.cwd() });
  const stored = listSnapshots(config.snapshotStore);
  if (stored.length === 0) {
    throw new UnavailableError(
      "VERIFY_NO_SNAPSHOTS",
      "no snapshots are installed in the snapshot store",
    );
  }
  const outcomes: SnapshotVerifyResult[] = stored.map((entry) =>
    verifyStoredSnapshot(entry.id, entry.directory),
  );
  const entries = outcomes.map((outcome) => outcome.entry).sort(compareSnapshotEntries);
  const failed = outcomes.filter((outcome) => !outcome.entry.ok);
  if (failed.length > 0) {
    const first = failed[0] as SnapshotVerifyResult;
    throw new IntegrityError(
      first.entry.errorCode ?? "SNAPSHOT_INVALID",
      snapshotVerifyFailureMessage(failed, outcomes.length),
    );
  }
  return successOutcome(entries);
}

/**
 * Run `verify` for one parsed invocation. Every core or filesystem failure is
 * mapped to a `CliError` carrying the documented exit code.
 */
export function runVerifyCommand(parsed: ParsedArgs): VerifyOutcome {
  try {
    if (parsed.positionals.length > 1) {
      throw new UsageError("USAGE_UNEXPECTED_ARGUMENT", "verify does not accept positional arguments");
    }
    return parsed.options.all ? verifyAll(parsed) : verifyPinned(parsed);
  } catch (error) {
    throw mapSnapshotError(error);
  }
}
