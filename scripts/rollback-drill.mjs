#!/usr/bin/env node
/**
 * ISS-M4-008 rollback drill: install a "previous" snapshot, upgrade to the
 * v0.1.0 candidate, prove a query sees the new content, roll back with
 * `snapshot activate <previous-id>` and prove the old content is served
 * again, byte for byte.
 *
 * Usage:
 *   node scripts/rollback-drill.mjs [--cli <nuxt-skills entry>] [--evidence <file>] [--keep]
 *
 * Defaults: the workspace binary packages/cli/dist/main.js. `--cli` accepts
 * the installed bin of a packed release (see docs/internal/evidence/ISS-M4-008).
 * The drill is offline and bounded: it builds two snapshots in a temporary
 * HOME/store, runs a fixed list of CLI subprocesses with a per-process
 * timeout and removes the sandbox unless --keep is given.
 *
 * Exit codes: 0 every assertion held, 1 a drill assertion failed, 2 usage.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CORE_ENTRY = path.join(REPO_ROOT, "packages", "core", "dist", "index.js");
const DEFAULT_CLI = path.join(REPO_ROOT, "packages", "cli", "dist", "main.js");
const FIXTURE_CORPUS = path.join(REPO_ROOT, "packages", "core", "test", "fixtures", "corpus");
/** The verified fixture snapshot named by the v0.1.0 release notes. */
export const EXPECTED_CANDIDATE_ID =
  "sha256:5fe2ea3927b5c7563a9aa03800bbaceb9551356b46ac97f6ee423c25eb8e9578";
const QUERY = "operating";
const ROUTING_SKILL = "skills/nuxt-routing/SKILL.md";
const CLI_TIMEOUT_MS = 120_000;

const USAGE = `Usage: node scripts/rollback-drill.mjs [options]

  --cli <path>       nuxt-skills entry point to exercise (default: the workspace binary)
  --evidence <file>  write the JSON evidence to this file
  --keep             keep the temporary sandbox and print its path
  -h, --help         show this help`;

function parseArguments(argv) {
  const options = { cli: DEFAULT_CLI, evidence: null, keep: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--cli" || argument === "--evidence") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(argument + " needs a value");
      index += 1;
      if (argument === "--cli") options.cli = path.resolve(value);
      else options.evidence = path.resolve(value);
    } else if (argument === "--keep") {
      options.keep = true;
    } else if (argument === "--help" || argument === "-h") {
      options.help = true;
    } else {
      throw new Error("unknown argument " + argument);
    }
  }
  return options;
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

/** Canonical session text: sorted keys, no trailing newline (core serializer). */
function canonicalSessionText(parsed) {
  const sorted = {};
  for (const key of Object.keys(parsed).sort()) sorted[key] = parsed[key];
  return JSON.stringify(sorted);
}

/** The session file exactly as written, plus its identity. */
function sessionRecord(project) {
  const file = path.join(project, ".nuxt-skills", "session.json");
  const bytes = readFileSync(file);
  const text = bytes.toString("utf8");
  const parsed = JSON.parse(text);
  return {
    file: ".nuxt-skills/session.json",
    byteLength: bytes.length,
    sha256: sha256(bytes),
    canonical: text === canonicalSessionText(parsed),
    text,
    parsed,
  };
}

async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArguments(argv);
  } catch (error) {
    process.stderr.write(error.message + "\n" + USAGE + "\n");
    return 2;
  }
  if (options.help) {
    process.stdout.write(USAGE + "\n");
    return 0;
  }
  if (!existsSync(CORE_ENTRY)) {
    process.stderr.write("the core package is not built; run npm run build first\n");
    return 2;
  }
  if (!existsSync(options.cli)) {
    process.stderr.write("the CLI entry does not exist: " + options.cli + "\n");
    return 2;
  }

  const sandbox = mkdtempSync(path.join(tmpdir(), "nuxt-skills-rollback-"));
  const home = path.join(sandbox, "home");
  const project = path.join(sandbox, "project");
  const previousCorpus = path.join(sandbox, "previous-corpus");
  mkdirSync(home);
  mkdirSync(project);

  const env = { ...process.env, HOME: home, USERPROFILE: home, NUXT_SKILLS_HOME: home };
  delete env.NUXT_SKILLS_SNAPSHOT;

  const steps = [];
  const assertions = [];
  const assert = (name, ok, detail) => assertions.push({ name, ok: Boolean(ok), detail });

  function runCommand(args) {
    const result = spawnSync(process.execPath, [options.cli, ...args], {
      cwd: project,
      env,
      encoding: "utf8",
      timeout: CLI_TIMEOUT_MS,
    });
    if (result.error) throw result.error;
    return result;
  }

  function record(step, args, extra = {}) {
    const result = runCommand(args);
    const entry = {
      step,
      argv: ["nuxt-skills", ...args],
      exitCode: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      ...extra,
    };
    steps.push(entry);
    return entry;
  }

  /** Record a command and the session it left behind (only when it succeeded). */
  function recordWithSession(step, args) {
    const entry = record(step, args);
    if (entry.exitCode === 0) entry.session = sessionRecord(project);
    return entry;
  }

  function query(step) {
    const entry = record(step, ["--json", "search", QUERY]);
    let envelope = null;
    try {
      envelope = JSON.parse(entry.stdout);
    } catch {
      // A failed command has no JSON envelope; the raw output stays in the step.
    }
    entry.query = {
      totalHits: envelope?.data?.totalHits ?? null,
      documentIds: (envelope?.data?.hits ?? []).map((hit) => hit.documentId),
      snapshotId: envelope?.snapshotId ?? null,
      errorCode: envelope?.error?.code ?? null,
    };
    entry.stdoutSha256 = sha256(entry.stdout);
    return entry;
  }

  try {
    const core = await import(pathToFileURL(CORE_ENTRY).href);

    // 1. The previous line: the fixture corpus with the routing skill in its
    // pre-0.1.0 wording, built into the sandbox store.
    cpSync(FIXTURE_CORPUS, previousCorpus, { recursive: true });
    const skillFile = path.join(previousCorpus, "skills", "nuxt-routing", "SKILL.md");
    const skill = readFileSync(skillFile, "utf8");
    const legacySkill = skill.replace("## Operating guide", "## Usage guide").replace("## Boundaries", "## Limits");
    if (legacySkill === skill) throw new Error("the previous fixture was not modified");
    writeFileSync(skillFile, legacySkill);
    const previous = core.buildSnapshot({ corpusRoot: previousCorpus, storeDir: path.join(home, "snapshots") });

    // 2. The v0.1.0 candidate: the verified fixture snapshot, built in its
    // own store and copied out as a local update bundle.
    const candidateStore = path.join(sandbox, "candidate-store");
    const candidate = core.buildSnapshot({ corpusRoot: FIXTURE_CORPUS, storeDir: candidateStore });
    const bundle = path.join(sandbox, "bundle");
    cpSync(candidate.directory, bundle, { recursive: true });

    // 3. Install and activate the previous line.
    const init = recordWithSession("install-previous", ["--json", "init", "--snapshot", previous.id]);
    const before = query("query-before");

    // 4. Upgrade: update installs the candidate and --activate pins it.
    const update = recordWithSession("upgrade", ["--json", "update", "--bundle", bundle, "--activate"]);

    // 5. The project config still pins the previous ID: the CLI must fail
    // closed instead of silently serving another snapshot.
    const upgradeProbe = record("query-after-upgrade-before-config", ["--json", "search", QUERY]);

    // 6. Realign the managed config pin (documented limitation of activate).
    recordWithSession("config-pin-candidate", ["--json", "init", "--force", "--snapshot", candidate.id]);
    const after = query("query-after");

    // 7. Roll back with the documented command.
    const rollback = recordWithSession("rollback", ["--json", "snapshot", "activate", previous.id]);

    // 8. Again the stale config pin must fail closed before it is realigned.
    const rollbackProbe = record("query-after-rollback-before-config", ["--json", "search", QUERY]);
    recordWithSession("config-pin-previous", ["--json", "init", "--force", "--snapshot", previous.id]);
    const afterRollback = query("query-after-rollback");

    // 9. Both snapshots survive the rollback and verify.
    const list = record("snapshot-list", ["--json", "snapshot", "list"]);
    const verify = record("snapshot-verify-all", ["--json", "snapshot", "verify", "--all"]);

    const parse = (entry) => JSON.parse(entry.stdout);
    const sessionAfterUpgrade = update.session;
    const sessionAfterRollback = rollback.session;
    const initialSession = init.session;
    const listIds = (parse(list).data?.snapshots ?? []).map((entry) => entry.id).sort();
    const verifyData = parse(verify).data ?? {};

    assert("the candidate is the verified fixture snapshot", candidate.id === EXPECTED_CANDIDATE_ID, candidate.id);
    assert("the previous fixture is a different, content-addressed snapshot", previous.id !== candidate.id, previous.id);
    assert("the previous line serves none of the new content", before.query.totalHits === 0, String(before.query.totalHits));
    assert("init pinned the previous snapshot", init.session.parsed.snapshotId === previous.id, init.session.parsed.snapshotId);
    assert("update installed and activated the candidate", update.exitCode === 0 && update.session.parsed.snapshotId === candidate.id, update.session.parsed.snapshotId);
    assert(
      "a stale config pin after the upgrade fails closed",
      upgradeProbe.exitCode === 4 && upgradeProbe.stdout.includes("SESSION_SNAPSHOT_MISMATCH"),
      "exit " + upgradeProbe.exitCode,
    );
    assert(
      "the upgraded snapshot serves the new content",
      after.query.totalHits > 0 && after.query.documentIds.includes(ROUTING_SKILL),
      JSON.stringify(after.query.documentIds),
    );
    assert(
      "snapshot activate rolled the pin back",
      rollback.exitCode === 0 && rollback.session.parsed.snapshotId === previous.id,
      rollback.session.parsed.snapshotId,
    );
    assert(
      "a stale config pin after the rollback fails closed",
      rollbackProbe.exitCode === 4 && rollbackProbe.stdout.includes("SESSION_SNAPSHOT_MISMATCH"),
      "exit " + rollbackProbe.exitCode,
    );
    assert(
      "the rolled-back query is byte-identical to the query before the upgrade",
      afterRollback.stdout === before.stdout,
      afterRollback.stdoutSha256 + " vs " + before.stdoutSha256,
    );
    assert(
      "the rolled-back query serves no new content",
      afterRollback.query.totalHits === 0,
      String(afterRollback.query.totalHits),
    );
    const withoutCreatedAt = (session) => {
      const rest = { ...session.parsed };
      delete rest.createdAt;
      return rest;
    };
    assert(
      "the session is canonical JSON at every step",
      [initialSession, sessionAfterUpgrade, sessionAfterRollback].every((session) => session.canonical),
      [initialSession.canonical, sessionAfterUpgrade.canonical, sessionAfterRollback.canonical].join(","),
    );
    assert(
      "the rolled-back session differs from the initial one only in createdAt",
      JSON.stringify(withoutCreatedAt(initialSession)) === JSON.stringify(withoutCreatedAt(sessionAfterRollback)),
      JSON.stringify({ initial: withoutCreatedAt(initialSession), rollback: withoutCreatedAt(sessionAfterRollback) }),
    );
    assert(
      "both snapshots are still installed and verified after the rollback",
      JSON.stringify(listIds) === JSON.stringify([previous.id, candidate.id].sort()) &&
        verifyData.verified === 2 &&
        verifyData.failed === 0,
      "list " + listIds.join(",") + "; verified " + verifyData.verified + ", failed " + verifyData.failed,
    );

    const evidence = {
      drill: "ISS-M4-008 rollback drill",
      generatedAt: new Date().toISOString(),
      cli: options.cli,
      cliVersion: parse(record("cli-version", ["--json", "--version"])).data?.version ?? null,
      environment: {
        platform: process.platform,
        arch: process.arch,
        node: process.version,
      },
      query: QUERY,
      expectedCandidateId: EXPECTED_CANDIDATE_ID,
      previousSnapshotId: previous.id,
      candidateSnapshotId: candidate.id,
      steps,
      assertions,
      ok: assertions.every((assertion) => assertion.ok),
    };
    if (options.evidence !== null) {
      mkdirSync(path.dirname(options.evidence), { recursive: true });
      writeFileSync(options.evidence, JSON.stringify(evidence, null, 2) + "\n");
    }
    process.stdout.write(
      "rollback drill " + (evidence.ok ? "PASS" : "FAIL") +
        " | previous " + previous.id +
        " | candidate " + candidate.id +
        " | before " + before.query.totalHits + " hits" +
        " | after " + after.query.totalHits + " hits" +
        " | after rollback " + afterRollback.query.totalHits + " hits" +
        "\n",
    );
    for (const assertion of assertions) {
      process.stdout.write((assertion.ok ? "ok   " : "FAIL ") + assertion.name + (assertion.ok ? "" : " (" + assertion.detail + ")") + "\n");
    }
    return evidence.ok ? 0 : 1;
  } finally {
    if (options.keep) process.stdout.write("sandbox kept at " + sandbox + "\n");
    else rmSync(sandbox, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
