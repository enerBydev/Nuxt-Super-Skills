/**
 * Host verification evidence ledger and the demotion rule.
 *
 * `HOST_VERIFICATION` is the honest record behind the capability levels in
 * capabilities.ts: every host states the level it can prove, the host version
 * and the exact command that produced the evidence, and where the transcript
 * lives. A level of L2 or higher is rejected by `assertHostVerification`
 * unless the row carries a host version, command, transcript, date and
 * environment: there is no way to claim "MCP reachable" without evidence.
 *
 * `demoteOnHostUpgrade` encodes the process in HARNESSES.md §5.2: when a host
 * binary no longer completes the recorded handshake, the row drops to L1 and
 * the caller receives the risk-register entry to open (RISK-009). Re-promotion
 * is never automatic; it needs a fresh transcript.
 */
import {
  ADAPTER_HOSTS,
  CAPABILITY_LEVELS,
  type AdapterHost,
  type CapabilityLevel,
} from "./capabilities.js";

/** What kind of run produced the evidence. */
export type HostEvidenceKind = "fixture-install" | "host-mcp-handshake" | "end-to-end-agent-run";

/** One host's recorded verification evidence. */
export interface HostVerificationEvidence {
  readonly host: AdapterHost;
  /** Highest level with recorded evidence, never a promise. */
  readonly level: CapabilityLevel;
  /** Kind of run behind the row; L3 requires an end-to-end agent run. */
  readonly evidenceKind: HostEvidenceKind;
  /** Host binary version the evidence was recorded with, or null when unknown. */
  readonly hostVersion: string | null;
  /** Exact reproducible command, required at L2+. */
  readonly command: string | null;
  /** Transcript identifier, required at L2+. */
  readonly transcript: string | null;
  /** ISO date of the recorded run, required at L2+. */
  readonly date: string | null;
  /** Platform and runtime of the recorded run, required at L2+. */
  readonly environment: string | null;
  /** Why the row is at this level, in one sentence. */
  readonly note: string;
}

/**
 * The ledger. It must agree with the levels in capabilities.ts; the adapters
 * suite asserts that equality so a level cannot be raised in only one place.
 *
 * L2 for Claude Code means the host itself loaded the installed configuration
 * and completed initialize + tools/list against `nuxt-skills mcp`. It is not
 * L3: no agent turn with a model was run.
 */
export const HOST_VERIFICATION: Readonly<Record<AdapterHost, HostVerificationEvidence>> =
  Object.freeze({
    opencode: Object.freeze({
      host: "opencode",
      evidenceKind: "fixture-install",
      level: "L1",
      hostVersion: "2.4.3",
      command: null,
      transcript: null,
      date: "2026-12-18",
      environment: "Linux x86_64",
      note: "Fixture-home install verified; `opencode mcp list` did not enumerate its own configured server, so L2 is not claimed.",
    }),
    "claude-code": Object.freeze({
      host: "claude-code",
      evidenceKind: "host-mcp-handshake",
      level: "L2",
      hostVersion: "2.1.337",
      command: "HOME=<isolated fixture> PATH=<fixture bin>:$PATH claude mcp list",
      transcript: "ISS-M3-008:claude-code-l2",
      date: "2026-12-18",
      environment: "Linux x86_64; Node 24.22.3",
      note: "The host loaded the installed ~/.claude.json entry and completed initialize + tools/list against nuxt-skills mcp.",
    }),
    codex: Object.freeze({
      host: "codex",
      evidenceKind: "fixture-install",
      level: "L1",
      hostVersion: "0.167.2",
      command: null,
      transcript: null,
      date: "2026-12-18",
      environment: "Linux x86_64",
      note: "Fixture-home install of the instruction block, MCP entry and skills verified; codex mcp list recognises the entry but performs no handshake, so L2 is not claimed.",
    }),
    "gemini-cli": Object.freeze({
      host: "gemini-cli",
      evidenceKind: "fixture-install",
      level: "L1",
      hostVersion: null,
      command: null,
      transcript: null,
      date: "2026-12-18",
      environment: "Linux x86_64",
      note: "Fixture-home install of the instruction block, MCP entry and skills verified; the gemini binary is absent, so L2 is not claimed.",
    }),
  });

/** Raised when a claimed level has no evidence behind it. */
export class HostVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostVerificationError";
  }
}

/** Fields a row must fill before it may claim L2 or L3. */
const EVIDENCE_FIELDS = [
  "hostVersion",
  "command",
  "transcript",
  "date",
  "environment",
] as const;

/**
 * Reject a row that claims a level above its evidence. L0/L1 need no
 * transcript; L2/L3 need every evidence field non-empty.
 */
export function assertHostVerification(evidence: HostVerificationEvidence): void {
  if (!CAPABILITY_LEVELS.includes(evidence.level)) {
    throw new HostVerificationError(`${evidence.host}: unknown level ${String(evidence.level)}`);
  }
  if (evidence.level !== "L2" && evidence.level !== "L3") return;
  if (evidence.level === "L3" && evidence.evidenceKind !== "end-to-end-agent-run") {
    throw new HostVerificationError(
      `${evidence.host} cannot claim L3 with ${evidence.evidenceKind} evidence: L3 needs an end-to-end agent run`,
    );
  }
  for (const field of EVIDENCE_FIELDS) {
    const value = evidence[field];
    if (value === null || value === "") {
      throw new HostVerificationError(
        `${evidence.host} cannot claim ${evidence.level} without ${field}: no evidence, no level`,
      );
    }
  }
}

/** Validate every row of a ledger (defaults to the shipped one). */
export function assertVerificationMatrix(
  matrix: Readonly<Record<AdapterHost, HostVerificationEvidence>> = HOST_VERIFICATION,
): void {
  for (const host of ADAPTER_HOSTS) assertHostVerification(matrix[host]);
}

/** A host upgrade check: the version the binary reports and whether the
 * recorded handshake still completes. */
export interface HostUpgradeCheck {
  readonly observedHostVersion: string;
  readonly handshakeOk: boolean;
  /** Optional explanation recorded instead of the generic handshake failure. */
  readonly reason?: string;
}

/**
 * Parse the version a host binary prints, for example
 * `"2.1.337 (Claude Code)"` or `"0.167.2"`. Returns null when the output has
 * no SemVer-shaped token, which the caller must treat as a failure, never as
 * a match.
 */
export function parseHostVersion(output: string): string | null {
  const match = output.match(/(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/);
  return match?.[1] ?? null;
}

/** The risk-register entry a demotion opens. */
export interface HostRiskEntry {
  /** Standing risk in docs/internal/RISK-REGISTER.md. */
  readonly id: "RISK-009";
  readonly host: AdapterHost;
  readonly previousLevel: CapabilityLevel;
  readonly newLevel: CapabilityLevel;
  /** Version the demoted evidence was recorded with. */
  readonly evidenceHostVersion: string | null;
  readonly observedHostVersion: string;
  readonly reason: string;
  readonly action: string;
}

/** Outcome of checking one row against an observed host. */
export interface HostUpgradeOutcome {
  readonly row: HostVerificationEvidence;
  readonly demoted: boolean;
  readonly risk: HostRiskEntry | null;
}

/**
 * Apply the demotion rule to one row.
 *
 * - L0/L1 rows are returned unchanged: there is nothing to demote.
 * - A successful handshake keeps the row (a version change alone is not a
 *   break; the evidence row is stale but still honest about what was run).
 * - A failed handshake demotes to L1, keeps the historical evidence fields
 *   for the register, and returns the RISK-009 entry that must be opened.
 */
export function demoteOnHostUpgrade(
  evidence: HostVerificationEvidence,
  check: HostUpgradeCheck,
): HostUpgradeOutcome {
  if (evidence.level === "L0" || evidence.level === "L1") {
    return Object.freeze({ row: evidence, demoted: false, risk: null });
  }
  if (check.handshakeOk) {
    return Object.freeze({ row: evidence, demoted: false, risk: null });
  }
  const cause = check.reason ?? `host ${check.observedHostVersion} failed the recorded handshake`;
  const row: HostVerificationEvidence = Object.freeze({
    ...evidence,
    level: "L1",
    note: `Demoted from ${evidence.level}: ${cause}; re-promotion needs a new transcript.`,
  });
  const risk: HostRiskEntry = Object.freeze({
    id: "RISK-009",
    host: evidence.host,
    previousLevel: evidence.level,
    newLevel: "L1",
    evidenceHostVersion: evidence.hostVersion,
    observedHostVersion: check.observedHostVersion,
    reason:
      check.reason ??
      `${evidence.host} ${check.observedHostVersion} did not complete the ${evidence.level} handshake recorded with ${evidence.hostVersion ?? "an unknown version"}`,
    action: "Demote the HARNESSES.md row to L1, append a RISK-009 incident, and log the transcript in the next E-00x entry.",
  });
  return Object.freeze({ row, demoted: true, risk });
}

/**
 * Check one ledger row against an observed host run.
 *
 * A version mismatch invalidates the recorded transcript - it was recorded
 * with the ledger version - even when the handshake happens to succeed, so it
 * demotes exactly like a failed handshake. The caller (the L2 host test and
 * the scheduled host-evidence workflow) must fail with the returned RISK-009
 * entry instead of silently keeping L2.
 */
export function checkHostEvidence(
  evidence: HostVerificationEvidence,
  check: HostUpgradeCheck,
): HostUpgradeOutcome {
  const mismatch =
    evidence.hostVersion !== null && evidence.hostVersion !== check.observedHostVersion;
  return demoteOnHostUpgrade(evidence, {
    ...check,
    handshakeOk: check.handshakeOk && !mismatch,
    ...(mismatch
      ? {
          reason: `host version changed from ${evidence.hostVersion} (ledger) to ${check.observedHostVersion}; the recorded transcript only covers ${evidence.hostVersion}`,
        }
      : {}),
  });
}
