import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(path.join(repoRoot, file), "utf8");
const importFrom = (file) => import(pathToFileURL(path.join(repoRoot, file)).href);

/**
 * These documents are owned by ISS-H1-001 (#103) in a parallel worktree and
 * still carry the release-snapshot wording this issue must not touch:
 * `CHANGELOG.md` and `docs/public/RELEASE.md`.
 */
const CLAIM_FILES = Object.freeze([
  "AGENTS.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "README.md",
  "packages/cli/README.md",
  "packages/adapters/README.md",
  "packages/cli/src/args.ts",
  "packages/cli/src/main.ts",
  "packages/cli/src/output.ts",
  "docs/public/ARCHITECTURE.md",
  "docs/public/API.md",
  "docs/public/TESTING.md",
]);

/**
 * Claims that were true at some earlier milestone and are false now. Each
 * entry is matched against whitespace-normalized text, so a phrase split
 * across lines still counts. Removing a claim from the list is a reviewed
 * change: it is the only way a stale phrase can come back silently.
 */
const FORBIDDEN_CLAIMS = Object.freeze([
  ["skills do not exist yet", /do not exist yet/i],
  ["M1-era repository state", /\bAt M1\b/],
  ["runtime planned for M1-M5", /runtime is planned in M1/],
  ["M1 repository state", /current M1 repository state/],
  ["runtime not installable", /not installable yet/],
  ["stale M4 repository state", /This repository is at M4/],
  ["planned v0.1.0 release (M4-008)", /`v0\.1\.0` is planned \(M4-008\)/],
  ["planned publication (M4-008)", /publication planned \(M4-008\)/],
  ["first npm release planned with M4", /first npm release is planned with the M4 release/],
  ["stale M2 CLI status", /The M2 CLI is implemented/],
  ["stale command count", /\bten commands\b/],
  ["stale CLI table row", /Skeleton and ten commands/],
  ["stale planned-rows note", /Nothing in the "planned" rows/],
  ["stale help text", /commands are added by later milestones/i],
  ["stale dispatch comment", /remaining commands are added by later M2 issues/i],
  ["stale test narrative", /Commands are added by later M2 issues/],
  ["stale platform phrasing", /other platforms arrive with the M4 CI matrix/],
  [
    "stale runtime limitation",
    /no runtime, no runtime dependencies and no installable CLI or MCP server/,
  ],
  ["dishonest --no-color help", /Disable ANSI color/],
  ["incomplete build comment", /build @nuxt-skills\/core into dist\//],
  ["incomplete typecheck comment", /tsc --noEmit for core, MCP and CLI/],
  [
    "contradictory absolute-path exception list",
    /`init` and `adapter` are the documented exceptions/,
  ],
  [
    "contradictory absolute-path exception list",
    /resolved paths `init --json` \(§4\.1\) and `doctor --json`/,
  ],
  ["stale M4 install claim", /Until the M4 release/],
  ["stale three-tarball install", /(?:pack|installs) the three tarballs/],
  [
    "stale CLI dependency list",
    /declares `@nuxt-skills\/core` and `@nuxt-skills\/mcp` as its runtime dependencies/,
  ],
  ["stale knowledge-unit model", /\bKnowledgeUnit\b/],
  [
    "stale AGENTS canonical rows",
    /`skills\/` \(planned\)|`references\/` \(planned\)|`sources\/registry\.toml` \(planned\)/,
  ],
  ["six-domain claim", /\bsix-domain\b/],
  ["stale M2 CLI phrase", /\bM2 CLI\b/],
]);

function claimOffenders() {
  const offenders = [];
  for (const file of CLAIM_FILES) {
    const text = read(file);
    const normalized = text
      .split("\n")
      .map((line) => line.replace(/^\s*\*\s?/, ""))
      .join("\n")
      .replace(/\s+/g, " ");
    for (const [label, pattern] of FORBIDDEN_CLAIMS) {
      const match = normalized.match(pattern);
      if (!match) continue;
      const exact = text.indexOf(match[0]);
      const firstWord = match[0].trim().split(/\s+/)[0];
      const at = exact === -1 ? text.indexOf(firstWord) : exact;
      const line = at === -1 ? "?" : text.slice(0, at).split("\n").length;
      offenders.push(`${file}:${line}: ${label} (${JSON.stringify(match[0].slice(0, 60))})`);
    }
  }
  return offenders;
}

test("no stale public or contributor claim survives", () => {
  assert.deepEqual(claimOffenders(), []);
});

test("the documented unit kinds match SNAPSHOT_UNIT_KINDS", async () => {
  const { SNAPSHOT_UNIT_KINDS } = await importFrom("packages/core/dist/index.js");
  const architecture = read("docs/public/ARCHITECTURE.md");
  const start = architecture.indexOf("SnapshotUnit ");
  assert.notEqual(start, -1, "ARCHITECTURE.md must document SnapshotUnit");
  const block = architecture.slice(start).split(/\n\s*\n/)[0];
  const kindsLine = block.match(/^\s*kind\s+(.+)$/m);
  assert.ok(kindsLine, "SnapshotUnit must document its kind field");
  const documented = kindsLine[1]
    .trim()
    .split("|")
    .map((kind) => kind.trim())
    .filter(Boolean);
  assert.deepEqual(documented, [...SNAPSHOT_UNIT_KINDS]);
  for (const field of ["path", "sha256", "bytes", "text", "sourceIds", "license"]) {
    assert.match(block, new RegExp(`^\\s*${field}\\b`, "m"), `SnapshotUnit must document ${field}`);
  }
});

test("every symbol imported by a package README exists in the built package", async () => {
  const byName = new Map();
  for (const entry of readdirSync(path.join(repoRoot, "packages"), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifest = JSON.parse(read(`packages/${entry.name}/package.json`));
    byName.set(manifest.name, entry.name);
  }
  const modules = new Map();
  const moduleFor = async (name, file) => {
    const directory = byName.get(name);
    assert.ok(directory, `${file} imports unknown package ${name}`);
    const entry = `packages/${directory}/dist/index.js`;
    assert.ok(existsSync(path.join(repoRoot, entry)), `${entry} must exist: run npm run build`);
    if (!modules.has(name)) modules.set(name, await importFrom(entry));
    return modules.get(name);
  };

  const violations = [];
  let checked = 0;
  for (const name of byName.keys()) {
    const directory = byName.get(name);
    const readme = `packages/${directory}/README.md`;
    if (!existsSync(path.join(repoRoot, readme))) continue;
    const text = read(readme);
    for (const match of text.matchAll(/import\s*\{([^}]+)\}\s*from\s*"(@nuxt-skills\/[a-z-]+)"/g)) {
      const module = await moduleFor(match[2], readme);
      for (const raw of match[1].split(",")) {
        const symbol = raw.trim().replace(/^type\s+/, "");
        if (symbol.length === 0) continue;
        checked += 1;
        if (!(symbol in module)) violations.push(`${readme}: ${match[2]} does not export ${symbol}`);
      }
    }
    for (const match of text.matchAll(/import\s+\*\s+as\s+\w+\s+from\s*"(@nuxt-skills\/[a-z-]+)"/g)) {
      await moduleFor(match[1], readme);
      checked += 1;
    }
  }
  assert.ok(checked > 0, "expected at least one README import");
  assert.deepEqual(violations, []);
});

test("the CLI README names every registered command", async () => {
  const { CLI_COMMANDS } = await importFrom("packages/cli/dist/index.js");
  const text = read("packages/cli/README.md");
  const missing = CLI_COMMANDS.filter((command) => !text.includes(`\`${command}\``));
  assert.deepEqual(missing, []);
});
