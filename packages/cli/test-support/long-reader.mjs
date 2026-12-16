/**
 * Long-running reader used by `update-commands.test.mjs`.
 *
 * It loads the session pin once, announces readiness, waits for a `go` line
 * on stdin and only then reads one unit from the snapshot it pinned at
 * startup. The test runs `update --activate` while this process waits, then
 * proves the old snapshot is still what this process reads while a new
 * process sees the new pin: the CLI is process-scoped.
 */
import { createHash } from "node:crypto";
import { TextDecoder } from "node:util";
import {
  inspectConfinedPath,
  loadSession,
  readFileNoFollow,
  resolveConfig,
  resolveSnapshotDirectory,
} from "@nuxt-skills/core";

const project = process.env["NUXT_SKILLS_PROJECT"];
const unit = process.env["NUXT_SKILLS_READ_UNIT"];
if (typeof project !== "string" || project.length === 0 || typeof unit !== "string" || unit.length === 0) {
  process.stderr.write("NUXT_SKILLS_PROJECT and NUXT_SKILLS_READ_UNIT are required\n");
  process.exit(2);
}

const config = resolveConfig({ cwd: project, env: process.env });
const session = loadSession(config);
const directory = resolveSnapshotDirectory(config.snapshotStore, session.snapshotId);

process.stdout.write(`${JSON.stringify({ phase: "ready", snapshotId: session.snapshotId })}\n`);

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  if (!buffer.includes("\n")) return;
  const absolute = inspectConfinedPath(directory, unit, "file");
  const bytes = readFileNoFollow(absolute);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  process.stdout.write(
    `${JSON.stringify({
      phase: "result",
      snapshotId: session.snapshotId,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      text,
    })}\n`,
  );
  process.exit(0);
});
