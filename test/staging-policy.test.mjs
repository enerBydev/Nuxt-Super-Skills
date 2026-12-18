import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(path.join(repoRoot, file), "utf8");
const stagingSource = read(".github/workflows/staging.yml");

function actionReferences(source) {
  return source
    .split(/\r?\n/)
    .map((line) => line.match(/^\s*-?\s*uses:\s*(\S+)(?:\s+#\s*(\S+))?\s*$/))
    .filter(Boolean)
    .map((match) => ({ action: match[1], comment: match[2] }));
}

function inputBlock(name) {
  const match = stagingSource.match(new RegExp("^ {6}" + name + ":\\n((?: {8}.*\\n)+)", "m"));
  assert.ok(match, "missing input " + name);
  return match[1];
}

function jobBlock(name) {
  const match = stagingSource.match(
    new RegExp("^ {2}" + name + ":\\n([\\s\\S]*?)(?=^ {2}[a-z][a-z-]*:\\n|(?![\\s\\S]))", "m"),
  );
  assert.ok(match, "missing job " + name);
  return match[1];
}

/** Bodies of every `run: |` block scalar, with YAML indentation kept. */
function runBlocks(source) {
  const lines = source.split(/\r?\n/);
  const blocks = [];
  for (let index = 0; index < lines.length; index += 1) {
    const opener = lines[index].match(/^(\s*)run: \|$/);
    if (!opener) continue;
    const indent = opener[1].length;
    const body = [];
    for (index += 1; index < lines.length; index += 1) {
      const line = lines[index];
      const lineIndent = line.match(/^ */)[0].length;
      if (line.trim() !== "" && lineIndent <= indent) {
        index -= 1;
        break;
      }
      body.push(line);
    }
    blocks.push(body.join("\n"));
  }
  assert.ok(blocks.length >= 4, "expected a run block in every job");
  return blocks;
}

test("staging is manual only and exposes the lifecycle inputs", () => {
  assert.match(stagingSource, /^name: staging$/m);
  assert.match(stagingSource, /^on:\n {2}workflow_dispatch:$/m);
  assert.doesNotMatch(stagingSource, /^ {2}(?:push|pull_request|schedule|release|workflow_run|repository_dispatch):/m);

  const candidate = inputBlock("candidate");
  assert.match(candidate, /^ {8}required: true$/m);
  assert.match(candidate, /^ {8}type: string$/m);

  const action = inputBlock("action");
  assert.match(action, /^ {8}type: choice$/m);
  assert.match(action, /^ {8}options: \[create, smoke, teardown\]$/m);
  assert.match(action, /^ {8}default: create$/m);

  const promotion = inputBlock("promotion");
  assert.match(promotion, /^ {8}type: choice$/m);
  assert.match(promotion, /\bpromote\b/);
  assert.match(promotion, /\breject\b/);

  assert.match(stagingSource, /^ {6}decision_notes:$/m);
});

test("every action is pinned to a 40-hex SHA with a version comment", () => {
  const references = actionReferences(stagingSource);
  assert.ok(references.length >= 2, "expected checkout and setup-node");
  for (const { action, comment } of references) {
    assert.match(action, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}$/, action);
    assert.match(comment ?? "", /^v\d+\.\d+\.\d+$/, action + " needs a trailing # vX.Y.Z comment");
  }
  assert.match(stagingSource, /actions\/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7\.0\.1/);
  assert.match(stagingSource, /actions\/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7\.2\.0/);
});

test("permissions are least privilege: contents: write only for create and teardown", () => {
  assert.match(stagingSource, /^permissions:\n {2}contents: read$/m);
  assert.doesNotMatch(stagingSource, /write-all|packages: write|id-token: write|attestations: write/);
  assert.equal((stagingSource.match(/^ {6}contents: write$/gm) ?? []).length, 2);

  const create = jobBlock("create");
  const smoke = jobBlock("smoke");
  const teardown = jobBlock("teardown");
  const candidate = jobBlock("candidate");
  assert.match(create, /^ {6}contents: write$/m);
  assert.match(teardown, /^ {6}contents: write$/m);
  assert.doesNotMatch(smoke, /contents: write/);
  assert.doesNotMatch(candidate, /contents: write/);

  for (const job of [candidate, create, smoke, teardown]) {
    assert.match(job, /^ {4}timeout-minutes: \d+$/m);
  }
});

test("concurrency is grouped per candidate and never cancels staging work", () => {
  assert.match(
    stagingSource,
    /^concurrency:\n {2}group: staging-.*\$\{\{ inputs\.candidate \}\}\n {2}cancel-in-progress: false$/m,
  );
});

test("there is no permanent staging branch and every push targets staging/<short>", () => {
  assert.match(stagingSource, /short="\$\(git rev-parse --short=12 "\$sha"\)"/);
  assert.match(stagingSource, /^ {10}branch="staging\/\$\{short\}"$/m);
  assert.match(stagingSource, /^ {10}refspec="refs\/heads\/\$BRANCH"$/m);
  // Every refs/heads/staging carries a subpath; a bare permanent staging ref
  // never appears.
  assert.doesNotMatch(stagingSource, /refs\/heads\/staging(?!\/)/);

  const pushes = stagingSource.split(/\r?\n/).filter((line) => line.trim().startsWith("git push"));
  assert.equal(pushes.length, 2, "expected exactly the create and delete pushes");
  for (const line of pushes) {
    assert.match(line, /git push origin (?:--delete )?"\$(?:SHA:\$refspec|BRANCH)"$/, line);
    assert.doesNotMatch(line, /\b(?:main|develop)\b/, line);
    assert.doesNotMatch(line, /--force(?!-with-lease)/, line);
  }
  assert.equal((stagingSource.match(/^ {10}assert_staging_ref "\$refspec"$/gm) ?? []).length, 2);
});

test("main and develop writes are explicitly refused", () => {
  assert.equal((stagingSource.match(/^ {10}assert_staging_ref\(\) \{$/gm) ?? []).length, 2);
  assert.match(stagingSource, /refs\/heads\/main\|refs\/heads\/develop\|main\|develop\)/);
  assert.match(stagingSource, /Refusing to write to '\$1': main and develop are never written by this workflow\./);
  assert.match(stagingSource, /only refs\/heads\/staging\/<12-hex-sha> is allowed/);
  assert.match(stagingSource, /\^refs\/heads\/staging\/\[0-9a-f\]\{12\}\$/);
});

test("the candidate is a full SHA or an existing tag, never a branch", () => {
  assert.match(stagingSource, /\^\[0-9a-f\]\{40\}\$/);
  assert.match(stagingSource, /git rev-parse --verify --quiet "refs\/tags\/\$\{candidate\}\^\{commit\}"/);
  assert.match(stagingSource, /git merge-base --is-ancestor "\$sha" origin\/main/);
  assert.match(stagingSource, /git merge-base --is-ancestor "\$sha" origin\/develop/);
  assert.match(stagingSource, /Branches and issue-work refs are never accepted/);
  assert.match(stagingSource, /Issue-work branches are refused/);
  assert.match(stagingSource, /fetch-depth: 0/);
  assert.match(stagingSource, /fetch-tags: true/);
});

test("input values reach the shell through the environment, never as expressions", () => {
  const blocks = runBlocks(stagingSource);
  for (const block of blocks) {
    assert.doesNotMatch(block, /\$\{\{/, "a run block interpolates an expression");
  }
  assert.match(stagingSource, /CANDIDATE: \$\{\{ inputs\.candidate \}\}/);
  assert.match(stagingSource, /PROMOTION: \$\{\{ inputs\.promotion \}\}/);
  assert.match(stagingSource, /NOTES: \$\{\{ inputs\.decision_notes \}\}/);
});

test("smoke binds the branch to the candidate and runs CLI, adapter and MCP checks", () => {
  const smoke = jobBlock("smoke");
  assert.match(smoke, /ref: \$\{\{ needs\.candidate\.outputs\.branch \}\}/);
  assert.match(smoke, /git rev-parse HEAD\)" != "\$SHA"/);
  for (const needle of [
    "npm ci",
    "npm run build",
    "node packages/cli/dist/main.js --version",
    "node packages/cli/dist/main.js --help",
    "adapter detect",
    'export HOME="$fixture"',
    'export NUXT_SKILLS_HOME="$fixture"',
    'export XDG_CONFIG_HOME="$fixture/.config"',
    "HOME: ${{ runner.temp }}/staging-home",
    '"mcp", "--read-only"',
    '"initialize"',
    '"tools/list"',
    "test/staging-policy.test.mjs",
    "test/ci-policy.test.mjs",
    "test/release-policy.test.mjs",
  ]) {
    assert.ok(smoke.includes(needle), needle);
  }
});

test("teardown records the decision, refuses main and verifies deletion", () => {
  const teardown = jobBlock("teardown");
  assert.match(teardown, /PROMOTION: \$\{\{ inputs\.promotion \}\}/);
  assert.match(teardown, /NOTES: \$\{\{ inputs\.decision_notes \}\}/);
  assert.match(teardown, /promotion=reject requires decision_notes with the rejection reason/);
  assert.match(teardown, /the main promotion itself is out of scope/);
  assert.match(teardown, /git push origin --delete "\$BRANCH"/);
  assert.match(teardown, /git ls-remote --exit-code --heads origin "\$refspec"/);
  assert.match(teardown, /Deletion verification failed/);
  assert.match(teardown, /Refusing to delete \$BRANCH: it points at/);
  assert.match(teardown, /Decision: \*\*\$decision\*\*/);
});

test("no secret or stored credential is read and no submodule is cloned", () => {
  assert.doesNotMatch(stagingSource, /secrets\.|NPM_TOKEN|_authToken|npm_[A-Za-z0-9]{36}/);
  assert.match(stagingSource, /TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(stagingSource, /GIT_TERMINAL_PROMPT: "0"/);
  assert.equal((stagingSource.match(/^\s+persist-credentials: false$/gm) ?? []).length, 4);
  assert.doesNotMatch(stagingSource, /submodules: true|git submodule update/);
});
