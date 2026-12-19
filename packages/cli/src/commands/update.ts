/**
 * `update`: install a verified snapshot from a local bundle.
 *
 * Contract (docs/public/API.md §4.7):
 *
 * - `--bundle` names one snapshot directory tree: `manifest.json`, the units
 *   it lists, `sources/registry.toml` + `sources/registry.lock.json` (and the
 *   locked source content they pin) and an optional canonical `meta.json`.
 *   Nothing else is accepted;
 * - without `--bundle`, the bundle shipped by the installed
 *   `@nuxt-skills/content` package is used (or `NUXT_SKILLS_CONTENT_DIR`
 *   when an operator overrides it), so a `--bundle` is only required when no
 *   bundled content is installed;
 * - the bundle is untrusted input. It is validated with the same walk,
 *   identity and provenance checks as an installed snapshot
 *   (`verifySnapshot`): no traversal, no symlinks or special files, no extra
 *   or missing entries, bounded manifest/unit sizes and every unit hash and
 *   byte length;
 * - installation stages the verified manifest under `<store>/.staging` with
 *   `stageSnapshot` (units are re-read from the bundle and re-hashed) and
 *   publishes it with `commitSnapshot`: an existing valid snapshot is
 *   reused, an existing invalid one is never overwritten and no partial
 *   snapshot ever appears under a final ID;
 * - without `--activate` the session is not touched. With `--activate` the
 *   new session pin is written only after the snapshot was fully verified and
 *   committed, by `activateSession` (which verifies again before its atomic
 *   rename);
 * - rollback is `snapshot activate <previous-id>`.
 *
 * Exit codes: 2 for invalid arguments or a conflicting `--snapshot`, 3 for
 * a bundle path that does not exist, 4 for an invalid or corrupt bundle, 5
 * for an unavailable store or session resource and 1 for an unexpected write
 * failure. A failed update leaves the previous session byte-identical.
 */
import {
  activateSession,
  isSnapshotError,
  resolveConfig,
  toPosixPath,
  type ActivateSessionResult,
} from "@nuxt-skills/core";
import type { ParsedArgs } from "../args.js";
import { CliError, NotFoundError, UsageError } from "../exit-codes.js";
import { bundleDirectory, installBundle } from "./bundle.js";
import { bundledContentDirectory } from "./content-bundle.js";
import { configOverridesFor, mapSnapshotError } from "./snapshot-context.js";

/** JSON payload of a successful `update`. */
export interface UpdateData {
  readonly action: "update";
  /** ID of the installed snapshot. */
  readonly snapshotId: string;
  /** True when this run published the snapshot; false when it already existed. */
  readonly created: boolean;
  /** True when `--activate` wrote a session pin. */
  readonly activated: boolean;
  /** Pin replaced by `--activate`, or null. */
  readonly previousSnapshotId: string | null;
  /** Session document written by `--activate`, or null. */
  readonly sessionFile: string | null;
}

/** Rendered outcome of a successful `update`. */
export interface UpdateOutcome {
  readonly data: UpdateData;
  readonly snapshotId: string;
  readonly human: string;
}

/** Options for `runUpdateCommand`; the binary supplies its version. */
export interface UpdateOptions {
  readonly toolVersion?: string;
}

function update(parsed: ParsedArgs, options: UpdateOptions): UpdateOutcome {
  if (parsed.positionals.length > 1) {
    throw new UsageError("USAGE_UNEXPECTED_ARGUMENT", "update accepts no positional arguments");
  }
  const bundleArgument = parsed.options.bundle ?? bundledContentDirectory();
  if (bundleArgument === null) {
    throw new UsageError(
      "USAGE_BUNDLE_REQUIRED",
      "update requires --bundle <path> when no @nuxt-skills/content bundle is installed",
    );
  }
  const bundlePath = bundleDirectory(bundleArgument);
  const config = resolveConfig({ overrides: configOverridesFor(parsed), cwd: process.cwd() });
  const toolVersion = options.toolVersion ?? "0.0.0";

  // Identity, exact entry set, every unit and the registry/lock/corpus
  // provenance are checked before anything is written to the store.
  const installed = installBundle({
    bundlePath,
    snapshotStore: config.snapshotStore,
    toolVersion,
    expectedId: parsed.options.snapshot,
  });
  const id = installed.id;

  let session: ActivateSessionResult | null = null;
  if (parsed.options.activate) {
    session = activateSession({ config, snapshotId: id, toolVersion });
  }

  const data: UpdateData = Object.freeze({
    action: "update",
    snapshotId: id,
    created: installed.created,
    activated: session !== null,
    previousSnapshotId: session === null ? null : session.previousSnapshotId,
    sessionFile: session === null ? null : toPosixPath(session.sessionFile),
  });
  const lines = [`installed ${id} (${installed.created ? "created" : "already installed"})`];
  if (session === null) {
    lines.push("session unchanged (pass --activate to pin it)");
  } else {
    lines.push(`activated ${id}`);
    lines.push(`  session: ${data.sessionFile ?? ""}`);
    lines.push(`  previous: ${data.previousSnapshotId ?? "none"}`);
  }
  return Object.freeze({ data, snapshotId: id, human: `${lines.join("\n")}\n` });
}

/**
 * Run `update` for one parsed invocation. Every core or filesystem failure is
 * mapped to a `CliError` carrying the documented exit code; a missing bundle
 * is "not found" (3), while an unavailable store or session resource is 5.
 */
export function runUpdateCommand(parsed: ParsedArgs, options: UpdateOptions = {}): UpdateOutcome {
  try {
    return update(parsed, options);
  } catch (error) {
    throw mapUpdateError(error);
  }
}

/** Map a core or filesystem failure to the CLI error class of its code. */
export function mapUpdateError(error: unknown): unknown {
  if (error instanceof CliError) return error;
  if (isSnapshotError(error) && error.code === "SNAPSHOT_NOT_FOUND") {
    // The bundle disappeared between the path check and verification.
    return new NotFoundError("NOT_FOUND_BUNDLE", "the bundle directory does not exist");
  }
  return mapSnapshotError(error);
}
