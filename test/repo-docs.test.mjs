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
    if (!on.some((line) => /^ {2}workflow_dispatch:/.test(line))) add("workflow_dispatch trigger is required");
  }

  if (!has(/^permissions:$/)) add("top-level permissions are required");
  if (!has(/^ {2}contents: read$/)) add("permissions must grant contents: read");
  if (has(/^\s+[a-z-]+: write$/)) add("workflow must not request write permissions");

  if (!has(/^concurrency:$/)) add("concurrency is required");
  if (!has(/^\s+cancel-in-progress: true$/)) add("concurrency must cancel in progress");

  if (!has(/^jobs:$/)) add("jobs are required");
  if (!has(/^ {2}docs:$/)) add("job id must be docs");
  if (!has(/^ {4}name: docs$/)) add("job name must be docs so the check context is docs");
  if (!has(/^ {4}runs-on: ubuntu-latest$/)) add("job must run on ubuntu-latest");
  if (!has(/^ {4}timeout-minutes: \d+$/)) add("job timeout-minutes is required");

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
  for (const command of [
    "npm ci",
    "npm run build",
    "npm test",
    "npm run typecheck",
    "npm run lint",
    "node scripts/verify-engines.mjs",
    "npm run docs:audit:public",
  ]) {
    if (!commands.includes(command)) add(`${command} is required`);
  }
  if (commands.some((line) => /^npm (?:i|install|add)\b/.test(line))) {
    add("npm install is forbidden; the workflow must use npm ci");
  }
  const ciIndex = commands.indexOf("npm ci");
  const testIndex = commands.indexOf("npm test");
  if (ciIndex !== -1 && testIndex !== -1 && ciIndex > testIndex) add("npm ci must run before npm test");
  if (has(/^\s+continue-on-error:\s*true\s*$/)) add("continue-on-error: true is forbidden");
  if (has(/^\s+if:\s*(?:false|\$\{\{\s*false\s*\}\})\s*$/)) add("if: false is forbidden");
  if (has(/^\s+(?:[a-z-]+:\s*)?write-all\s*$/)) add("write-all permissions are forbidden");
  if (!has(/^\s*test "\$\(npm config get engine-strict\)" = "true"\s*$/)) {
    add("the workflow must verify engine-strict");
  }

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
  ["npm ci is replaced by npm install", (text) => text.replace("run: npm ci", "run: npm install"), /npm ci/],
  ["an extra npm i step is added", (text) => `${text}\n      - name: Extra install\n        run: npm i left-pad\n`, /npm install is forbidden/],
  ["continue-on-error is enabled", (text) => text.replace("        run: npm ci", "        continue-on-error: true\n        run: npm ci"), /continue-on-error/],
  ["a step is disabled with if: false", (text) => text.replace("        run: npm ci", "        if: false\n        run: npm ci"), /if: false/],
  ["write-all permissions are granted", (text) => text.replace("  contents: read", "  contents: write-all"), /write-all/],
  ["job permissions become write-all", (text) => text.replace("    timeout-minutes: 20", "    permissions: write-all\n    timeout-minutes: 20"), /write-all/],
  ["the Node engine verification is removed", (text) => text.replace("node scripts/verify-engines.mjs", "echo skipped"), /verify-engines/],
  ["the engine-strict assertion is removed", (text) => text.replace(/\n\s*test "\$\(npm config get engine-strict\)" = "true"/, ""), /engine-strict/],
  ["the workspace build is removed", (text) => text.replace("run: npm run build", "run: echo skipped"), /npm run build/],
  ["type checking is removed", (text) => text.replace("run: npm run typecheck", "run: echo skipped"), /typecheck/],
  ["linting is removed", (text) => text.replace("run: npm run lint", "run: echo skipped"), /npm run lint/],
  ["the public audit is removed", (text) => text.replace("run: npm run docs:audit:public", "run: echo skipped"), /docs:audit:public/],
  ["credentials are persisted", (text) => text.replace("persist-credentials: false", "persist-credentials: true"), /persist-credentials/],
  ["a write permission is added", (text) => text.replace("  contents: read", "  contents: write"), /write permissions/],
  ["the docs/internal absence assertion is removed", (text) => text.replace(/\n\s*test ! -f docs\/internal\/README\.md/, ""), /docs\/internal/],
  ["workflow_dispatch is removed", (text) => text.replace("  workflow_dispatch:\n", ""), /workflow_dispatch/],
  ["the job is renamed", (text) => text.replace("    name: docs\n", "    name: documentation\n"), /check context/],
  ["the job timeout is removed", (text) => text.replace("    timeout-minutes: 20\n", ""), /timeout/],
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

const governanceFiles = {
  contributing: readFileSync(path.join(repoRoot, "CONTRIBUTING.md"), "utf8"),
  security: readFileSync(path.join(repoRoot, "SECURITY.md"), "utf8"),
  prTemplate: readFileSync(path.join(repoRoot, ".github/pull_request_template.md"), "utf8"),
  issueTemplate: readFileSync(path.join(repoRoot, ".github/ISSUE_TEMPLATE/issue.md"), "utf8"),
};

function missingRequirements(text, checks) {
  return checks.filter(([, pattern]) => !pattern.test(text)).map(([message]) => message);
}

const contributingRequirements = [
  ["Node.js 22 or newer is required", /Node\.js 22 or newer/],
  ["public docs setup is missing", /git submodule update --init docs\/public/],
  ["private docs setup is missing", /git submodule update --init docs\/internal/],
  ["public work must not require docs/internal", /must never require `docs\/internal`/],
  ["the issue branch convention is missing", /issue-<github-number>-<slug>/],
  ["a dedicated worktree is required", /dedicated worktree/],
  ["main and develop must be protected", /Both are protected/],
  ["temporary staging is missing", /`staging` is temporary and on demand/],
  ["Conventional Commits are missing", /Conventional Commits/],
  ["the Not-tested trailer is missing", /`Not-tested` is mandatory/],
  ["the docs-before-gitlink order is missing", /update the gitlink to the merged commit/],
  ["the SubQ developer/evaluator loop is missing", /SubQ developer\/evaluator loop/],
  ["developer/evaluator independence is missing", /cannot be developer and evaluator/],
  ["npm test is missing", /npm test/],
  ["the public audit is missing", /npm run docs:audit:public/],
  ["the strict audit is missing", /npm run docs:audit:strict/],
  ["git diff --check is missing", /git diff --check/],
  ["the definition of done is missing", /## Definition of done/],
  ["honest limitations are missing", /## Honest limitations/],
  ["the no-secret rule is missing", /token, key or private content/],
];

const securityRequirements = [
  ["the repository advisory URL is missing", /https:\/\/github\.com\/enerBydev\/Nuxt-Super-Skills\/security\/advisories\/new/],
  ["public disclosure must be prohibited", /Do not open a public issue/],
  ["the report contents section is missing", /## What to include/],
  ["coordinated disclosure is missing", /## Coordinated disclosure/],
  ["in-scope areas are missing", /In scope:/],
  ["out-of-scope areas are missing", /Out of scope:/],
  ["the supported scope table is missing", /## Supported scope/],
  ["the CLI scope is missing", /\| CLI `nuxt-skills` \| Supported \(source, M2\) \|/],
  ["the MCP scope row is missing", /\| MCP server and host adapters \| Supported \(source, M3\) \|/],
  ["the threat model is missing", /## Threat model/],
  ["the assets are missing", /### Assets/],
  ["the adversaries are missing", /### Adversaries/],
  ["the trust boundaries are missing", /### Trust boundaries and assumptions/],
  ["the dependency policy is missing", /## Dependency, licence and secret policy/],
  ["the public CI boundary is missing", /## Public CI and the private submodule/],
  ["the reporting fallback must be stated accurately", /If the advisory form is unavailable/],
];

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const SLA_PROMISE = /\b(?:respond|response|fix|resolve|reply)\b[^.\n]{0,40}\b(?:within|in)\s+\d+\s+(?:hours?|days?)\b/i;

function securityViolations(text) {
  const violations = missingRequirements(text, securityRequirements);
  if (EMAIL.test(text)) violations.push("must not publish an email address");
  if (SLA_PROMISE.test(text)) violations.push("must not promise a response deadline");
  return violations;
}

const prTemplateRequirements = [
  ["the linked issue is missing", /Closes #/],
  ["the canonical issue ID is missing", /ISS-M-/],
  ["the scope section is missing", /## Scope/],
  ["affected repositories are missing", /## Affected repositories/],
  ["manifest updates are missing", /FILE-MANIFEST\.md/],
  ["the exact-commands section is missing", /## Exact commands and results/],
  ["npm test is missing", /npm test/],
  ["functional evidence is missing", /## Functional evidence/],
  ["limitations are missing", /## Limitations and Not-tested/],
  ["the developer/evaluator handoff is missing", /## Developer \/ evaluator handoff/],
  ["the gitlink order is missing", /gitlink/i],
  ["privacy and security are missing", /## Privacy and security/],
  ["rollout and rollback are missing", /## Rollout and rollback/],
  ["the definition of done is missing", /## Definition of done/],
];

const issueTemplateRequirements = [
  ["the frontmatter name is missing", /^---\nname: Issue\n/],
  ["the frontmatter about field is missing", /^about: .+$/m],
  ["the frontmatter title field is missing", /^title: /m],
  ["the frontmatter labels field is missing", /^labels: /m],
  ["the frontmatter assignees field is missing", /^assignees: /m],
  ["the frontmatter is not closed", /\n---\n\n## Canonical ID and phase/],
  ["the canonical ID field is missing", /## Canonical ID and phase/],
  ["scope is missing", /## Scope/],
  ["dependencies are missing", /## Dependencies/],
  ["affected repositories are missing", /## Affected repositories/],
  ["planned files are missing", /## Planned files and rationale/],
  ["requirements are missing", /## Requirements/],
  ["measurable acceptance is missing", /## Measurable acceptance/],
  ["testing and observability evidence is missing", /## Testing and observability evidence/],
  ["risks are missing", /## Risks/],
  ["out of scope is missing", /## Out of scope/],
];

const leakPatterns = [
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/, "GitHub token"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/, "fine-grained token"],
  [/\bAKIA[0-9A-Z]{16}\b/, "AWS access key"],
  [/-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/, "private key"],
  [/\/home\/[A-Za-z0-9._-]+\//, "absolute home path"],
];

function leakViolations(text) {
  return leakPatterns.filter(([pattern]) => pattern.test(text)).map(([, description]) => description);
}

test("CONTRIBUTING.md documents the required workflow", () => {
  assert.deepEqual(missingRequirements(governanceFiles.contributing, contributingRequirements), []);
});

test("SECURITY.md documents the reporting policy honestly", () => {
  assert.deepEqual(securityViolations(governanceFiles.security), []);
});

test("the pull request template requires scope, evidence and limits", () => {
  assert.deepEqual(missingRequirements(governanceFiles.prTemplate, prTemplateRequirements), []);
});

test("the issue template requires contract and repository fields", () => {
  assert.deepEqual(missingRequirements(governanceFiles.issueTemplate, issueTemplateRequirements), []);
});

test("governance documents contain no secret or private path", () => {
  for (const [name, text] of Object.entries(governanceFiles)) {
    assert.deepEqual(leakViolations(text), [], `${name} leaks private data`);
  }
});

const governanceChecks = {
  contributing: (text) => missingRequirements(text, contributingRequirements),
  security: securityViolations,
  prTemplate: (text) => missingRequirements(text, prTemplateRequirements),
  issueTemplate: (text) => missingRequirements(text, issueTemplateRequirements),
};

const governanceMutations = [
  ["CONTRIBUTING.md", "the Node requirement is downgraded", "contributing", (text) => text.replace(/Node\.js 22 or newer/, "Node.js 20 or newer"), /Node\.js 22/],
  ["CONTRIBUTING.md", "branch protection is no longer documented", "contributing", (text) => text.replace("Both are protected:", "Both exist:"), /protected/],
  ["CONTRIBUTING.md", "the Not-tested trailer becomes optional", "contributing", (text) => text.replace(/`Not-tested` is mandatory/, "The trailer is optional"), /Not-tested/],
  ["CONTRIBUTING.md", "the gitlink repin rule is removed", "contributing", (text) => text.replace(/update the gitlink to the merged commit/, "update the pin"), /gitlink/],
  ["CONTRIBUTING.md", "public work is allowed to need private docs", "contributing", (text) => text.replace(/must never require `docs\/internal`/, "may use the private docs"), /docs\/internal/],
  ["CONTRIBUTING.md", "developer and evaluator become the same agent", "contributing", (text) => text.replace(/The same agent cannot be developer and evaluator/, "One agent does both roles"), /independence/],
  ["CONTRIBUTING.md", "staging becomes permanent", "contributing", (text) => text.replace("`staging` is temporary and on demand", "`staging` is permanent"), /staging/],
  ["CONTRIBUTING.md", "the public audit command is removed", "contributing", (text) => text.split("npm run docs:audit:public").join("npm run docs:audit"), /public audit/],
  ["SECURITY.md", "the advisory URL is replaced by a web page", "security", (text) => text.replace("https://github.com/enerBydev/Nuxt-Super-Skills/security/advisories/new", "https://example.com/report"), /advisory URL/],
  ["SECURITY.md", "an email channel is invented", "security", (text) => `${text}\nContact: security@example.com\n`, /email address/],
  ["SECURITY.md", "a response deadline is promised", "security", (text) => `${text}\nWe respond within 24 hours.\n`, /response deadline/],
  ["SECURITY.md", "out-of-scope items are dropped", "security", (text) => text.replace("Out of scope:", "Other topics:"), /out-of-scope/],
  ["SECURITY.md", "the MCP scope row is dropped", "security", (text) => text.replace("| MCP server and host adapters | Supported (source, M3) |", ""), /MCP scope/],
  ["SECURITY.md", "availability is overstated", "security", (text) => text.replace("If the advisory form is unavailable", "The advisory form is always available"), /fallback/],
  ["SECURITY.md", "the threat model is removed", "security", (text) => text.replace("## Threat model", "## Notes"), /threat model/],
  ["SECURITY.md", "the dependency policy is removed", "security", (text) => text.replace("## Dependency, licence and secret policy", "## Notes"), /dependency policy/],
  ["SECURITY.md", "the public CI boundary is removed", "security", (text) => text.replace("## Public CI and the private submodule", "## Notes"), /public CI boundary/],
  [".github/pull_request_template.md", "the linked issue is removed", "prTemplate", (text) => text.replace("Closes #", "Related work:"), /linked issue/],
  [".github/pull_request_template.md", "functional evidence is removed", "prTemplate", (text) => text.replace("## Functional evidence", "## Notes"), /functional evidence/],
  [".github/pull_request_template.md", "limitations are removed", "prTemplate", (text) => text.replace("## Limitations and Not-tested", "## Notes"), /limitations/],
  [".github/pull_request_template.md", "the gitlink order is removed", "prTemplate", (text) => text.replace(/gitlink/gi, "pin"), /gitlink/],
  [".github/pull_request_template.md", "the evaluator handoff is removed", "prTemplate", (text) => text.replace("## Developer / evaluator handoff", "## Notes"), /handoff/],
  [".github/pull_request_template.md", "rollout and rollback are removed", "prTemplate", (text) => text.replace("## Rollout and rollback", "## Notes"), /rollback/],
  [".github/ISSUE_TEMPLATE/issue.md", "the frontmatter is removed", "issueTemplate", (text) => text.replace(/^---\nname: Issue\n/, "name: Issue\n"), /frontmatter name/],
  [".github/ISSUE_TEMPLATE/issue.md", "dependencies are removed", "issueTemplate", (text) => text.replace("## Dependencies", "## Notes"), /dependencies/],
  [".github/ISSUE_TEMPLATE/issue.md", "affected repositories are removed", "issueTemplate", (text) => text.replace("## Affected repositories", "## Notes"), /affected repositories/],
  [".github/ISSUE_TEMPLATE/issue.md", "measurable acceptance is removed", "issueTemplate", (text) => text.replace("## Measurable acceptance", "## Notes"), /acceptance/],
  [".github/ISSUE_TEMPLATE/issue.md", "out of scope is removed", "issueTemplate", (text) => text.replace("## Out of scope", "## Notes"), /out of scope/],
  ["CONTRIBUTING.md", "a token is committed", "contributing", (text) => `${text}\n${"ghp_" + "a".repeat(36)}\n`, /GitHub token/, "leak"],
  ["CONTRIBUTING.md", "an absolute home path is committed", "contributing", (text) => `${text}\n/home/example/private\n`, /home path/, "leak"],
];

for (const [file, label, key, mutate, expected, kind] of governanceMutations) {
  test(`${file} policy rejects a change where ${label}`, () => {
    const original = governanceFiles[key];
    const mutated = mutate(original);
    assert.notEqual(mutated, original, "the mutation must change the document");
    const violations = kind === "leak" ? leakViolations(mutated) : governanceChecks[key](mutated);
    assert.ok(
      violations.some((violation) => expected.test(violation)),
      `expected ${expected}, got: ${violations.join("; ") || "(no violations)"}`,
    );
  });
}