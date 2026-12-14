import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { audit } from "../scripts/audit-docs.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const hasPublic = existsSync(path.join(repoRoot, "docs/public/README.md"));
const hasInternal = existsSync(path.join(repoRoot, "docs/internal/FILE-MANIFEST.md"));

test("the checked-out repository passes the full audit", async (t) => {
  if (!hasInternal) return t.skip("docs/internal is not checked out; public-only environment");
  const result = await audit({ root: repoRoot, scope: "all", requireInternal: true });
  assert.deepEqual(result.errors, []);
});

test("public scope passes without reading docs/internal", async (t) => {
  if (!hasPublic) return t.skip("docs/public is not checked out");
  const result = await audit({ root: repoRoot, scope: "public", requireInternal: false, requirePublic: true });
  assert.deepEqual(result.errors, []);
  assert.equal(result.summary.internal, null);
});

test("the documentation counts reflect complete content", async (t) => {
  if (!hasPublic) return t.skip("docs/public is not checked out");
  const result = await audit({ root: repoRoot, scope: hasInternal ? "all" : "public", requireInternal: hasInternal });
  assert.ok(result.summary.public.requirements >= 30, `requirements: ${result.summary.public.requirements}`);
  assert.ok(result.summary.public.adrs >= 12, `adrs: ${result.summary.public.adrs}`);
  if (hasInternal) {
    assert.ok(result.summary.internal.issues >= 40, `issues: ${result.summary.internal.issues}`);
    assert.ok(result.summary.internal.decisions >= 10, `decisions: ${result.summary.internal.decisions}`);
    assert.ok(result.summary.internal.risks >= 15, `risks: ${result.summary.internal.risks}`);
  }
});

test("the audit CLI emits valid JSON", () => {
  const output = execFileSync(process.execPath, ["scripts/audit-docs.mjs", "--json", "--scope", "public"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  const parsed = JSON.parse(output);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.scope, "public");
});
const workflowFile = path.join(repoRoot, ".github/workflows/docs.yml");
const codeownersFile = path.join(repoRoot, "CODEOWNERS");

function indentedBlock(lines, index) {
  const indent = lines[index].match(/^\s*/)[0].length;
  const block = [];
  for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
    const line = lines[cursor];
    if (line.trim() === "") {
      block.push(line);
      continue;
    }
    if (line.match(/^\s*/)[0].length <= indent) break;
    block.push(line);
  }
  return block;
}

/**
 * Static policy for the documentation workflow. It is intentionally a
 * line-oriented check (no YAML dependency) that asserts the guards the issue
 * requires: Node 22, public-only submodule initialization over HTTPS, no
 * recursive or private checkout, required commands, pinned actions, minimal
 * permissions and an explicit absence assertion for docs/internal.
 */
function workflowPolicyViolations(text) {
  const violations = [];
  const lines = text.split(/\r?\n/);
  const add = (message) => violations.push(message);
  const has = (pattern) => lines.some((line) => pattern.test(line));

  if (!has(/^name: docs$/)) add("workflow name must be docs");

  const onIndex = lines.findIndex((line) => /^on:$/.test(line));
  if (onIndex === -1) {
    add("workflow must declare on:");
  } else {
    const on = indentedBlock(lines, onIndex);
    for (const trigger of ["push", "pull_request"]) {
      const index = on.findIndex((line) => new RegExp(`^  ${trigger}:`).test(line));
      if (index === -1) {
        add(`${trigger} trigger is required`);
        continue;
      }
      const branches = indentedBlock(on, index).join("\n");
      if (!/\bmain\b/.test(branches)) add(`${trigger} must target main`);
      if (!/\bdevelop\b/.test(branches)) add(`${trigger} must target develop`);
    }
    if (!on.some((line) => /^  workflow_dispatch:/.test(line))) add("workflow_dispatch trigger is required");
  }

  if (!has(/^permissions:$/)) add("top-level permissions are required");
  if (!has(/^  contents: read$/)) add("permissions must grant contents: read");
  if (has(/^\s+[a-z-]+: write$/)) add("workflow must not request write permissions");

  if (!has(/^concurrency:$/)) add("concurrency is required");
  if (!has(/^\s+cancel-in-progress: true$/)) add("concurrency must cancel in progress");

  if (!has(/^jobs:$/)) add("jobs are required");
  if (!has(/^  docs:$/)) add("job id must be docs");
  if (!has(/^    name: docs$/)) add("job name must be docs so the check context is docs");
  if (!has(/^    runs-on: ubuntu-latest$/)) add("job must run on ubuntu-latest");
  if (!has(/^    timeout-minutes: \d+$/)) add("job timeout-minutes is required");

  const actions = lines
    .map((line) => line.match(/^\s*-?\s*uses:\s*(\S+)\s*(?:#.*)?$/))
    .filter(Boolean)
    .map((match) => match[1]);
  if (actions.length === 0) add("workflow must use at least one action");
  for (const action of actions) {
    const pinned = action.match(/^([^@]+)@([0-9a-f]{40})$/);
    if (!pinned) add(`action ${action} must be pinned to a full commit SHA`);
    else if (!["actions/checkout", "actions/setup-node"].includes(pinned[1])) add(`action ${pinned[1]} is not allowed`);
  }
  if (!actions.some((action) => action.startsWith("actions/checkout@"))) add("actions/checkout is required");
  if (!actions.some((action) => action.startsWith("actions/setup-node@"))) add("actions/setup-node is required");

  if (!has(/^\s+persist-credentials: false$/)) add("checkout must set persist-credentials: false");
  if (has(/^\s+submodules: (?:true|recursive)$/)) add("checkout must not fetch submodules");

  if (!has(/^\s+node-version: ["']?22["']?$/)) add("setup-node must pin Node 22");
  if (has(/^\s+node-version-file:/)) add("node-version-file is not allowed; pin Node 22");

  const submoduleCommands = lines.filter((line) => /git submodule update/.test(line));
  if (submoduleCommands.length === 0) add("workflow must initialize docs/public");
  for (const line of submoduleCommands) {
    if (!/^git submodule update --init docs\/public$/.test(line.trim())) {
      add(`submodule command must initialize only docs/public: ${line.trim()}`);
    }
  }
  if (has(/--recursive/)) add("recursive submodule checkout is forbidden");
  const urlAssertion = lines.find((line) => line.includes("submodule.docs/public.url"));
  if (!urlAssertion) add("workflow must assert the docs/public submodule URL");
  else if (!/= "https:\/\//.test(urlAssertion)) add("workflow must assert the docs/public submodule URL is HTTPS");

  if (!has(/^\s*test\s+!\s+-f\s+docs\/internal\/README\.md\s*$/)) add("workflow must assert docs/internal/README.md is absent");
  const privateMentions = lines.filter((line) => line.includes("docs/internal"));
  for (const line of privateMentions) {
    if (!/^\s*test\s+!\s+(?:-f|-e)\s+docs\/internal\/\S+\s*$/.test(line)) {
      add(`docs/internal may only appear in an absence assertion: ${line.trim()}`);
    }
  }

  const commands = lines.map((line) => line.trim().replace(/^run:\s*/, ""));
  if (!commands.includes("npm test")) add("npm test is required");
  if (!commands.includes("npm run docs:audit:public")) add("npm run docs:audit:public is required");
  if (commands.some((line) => /^npm (?:install|ci)\b/.test(line))) add("no npm install is needed at M0");

  return violations;
}

test("the docs workflow follows the CI policy", () => {
  assert.deepEqual(workflowPolicyViolations(readFileSync(workflowFile, "utf8")), []);
});

test("CODEOWNERS declares a default owner for every path", () => {
  const rules = readFileSync(codeownersFile, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  assert.ok(rules.some((rule) => /^\*\s+@[A-Za-z0-9-]+$/.test(rule)), `expected a default owner rule, got: ${rules.join(", ")}`);
});

const workflowSource = readFileSync(workflowFile, "utf8");
const workflowMutations = [
  ["Node 22 is replaced by Node 24", (text) => text.replace('node-version: "22"', 'node-version: "24"'), /Node 22/],
  ["the public submodule is replaced by docs/internal", (text) => text.replace("git submodule update --init docs/public", "git submodule update --init docs/internal"), /docs\/internal/],
  ["a recursive checkout is added", (text) => text.replace("git submodule update --init docs/public", "git submodule update --init --recursive docs/public"), /recursive/],
  ["the submodule URL assertion switches to SSH", (text) => text.replace('= "https://github.com/enerBydev/Nuxt-Super-Skills-docs.git"', '= "git@github.com:enerBydev/Nuxt-Super-Skills-docs.git"'), /HTTPS/],
  ["an action is unpinned", (text) => text.replace(/actions\/checkout@[0-9a-f]{40}/, "actions/checkout@v7"), /pinned/],
  ["npm test is removed", (text) => text.replace("run: npm test", "run: echo skipped"), /npm test/],
  ["the public audit is removed", (text) => text.replace("run: npm run docs:audit:public", "run: echo skipped"), /docs:audit:public/],
  ["credentials are persisted", (text) => text.replace("persist-credentials: false", "persist-credentials: true"), /persist-credentials/],
  ["a write permission is added", (text) => text.replace("  contents: read", "  contents: write"), /write permissions/],
  ["the docs/internal absence assertion is removed", (text) => text.replace(/\n\s*test ! -f docs\/internal\/README\.md/, ""), /docs\/internal/],
  ["workflow_dispatch is removed", (text) => text.replace("  workflow_dispatch:\n", ""), /workflow_dispatch/],
  ["the job is renamed", (text) => text.replace("    name: docs\n", "    name: documentation\n"), /check context/],
  ["the job timeout is removed", (text) => text.replace("    timeout-minutes: 15\n", ""), /timeout/],
];

for (const [label, mutate, expected] of workflowMutations) {
  test(`the CI policy rejects a workflow where ${label}`, () => {
    const mutated = mutate(workflowSource);
    assert.notEqual(mutated, workflowSource, "the mutation must change the workflow");
    const violations = workflowPolicyViolations(mutated);
    assert.ok(
      violations.some((violation) => expected.test(violation)),
      `expected ${expected}, got: ${violations.join("; ") || "(no violations)"}`,
    );
  });
}
