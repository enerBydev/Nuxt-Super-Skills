import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(path.join(repoRoot, file), "utf8");
const releaseSource = read(".github/workflows/release.yml");
const changelog = read("CHANGELOG.md");
const npmrc = read(".npmrc");

function actionReferences(source) {
  return source
    .split(/\r?\n/)
    .map((line) => line.match(/^\s*-?\s*uses:\s*(\S+)(?:\s+#\s*(\S+))?\s*$/))
    .filter(Boolean)
    .map((match) => ({ action: match[1], comment: match[2] }));
}

function inputBlock(name) {
  const match = releaseSource.match(new RegExp("^ {6}" + name + ":\\n((?: {8}.*\\n)+)", "m"));
  assert.ok(match, "missing input " + name);
  return match[1];
}

function jobBlock(name) {
  const match = releaseSource.match(new RegExp("^ {2}" + name + ":\\n([\\s\\S]*?)(?=^ {2}[a-z][a-z-]*:\\n|(?![\\s\\S]))", "m"));
  assert.ok(match, "missing job " + name);
  return match[1];
}

test("release is manual only and defaults to a dry run", () => {
  assert.match(releaseSource, /^name: release$/m);
  assert.match(releaseSource, /^on:\n {2}workflow_dispatch:$/m);
  assert.doesNotMatch(releaseSource, /^ {2}(?:push|pull_request|schedule):/m);
  assert.match(inputBlock("version"), /^ {8}required: true$/m);
  assert.match(inputBlock("dry_run"), /^ {8}default: true$/m);
  assert.match(inputBlock("publish"), /^ {8}default: false$/m);
});

test("every action is pinned to a 40-hex SHA with a version comment", () => {
  const references = actionReferences(releaseSource);
  assert.ok(references.length >= 5, "expected checkout, setup-node, attest, upload and download");
  for (const { action, comment } of references) {
    assert.match(action, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}$/, action);
    assert.match(comment ?? "", /^v\d+\.\d+\.\d+$/, action + " needs a trailing # vX.Y.Z comment");
  }
});

test("permissions are least-privilege and OIDC is scoped to two jobs", () => {
  assert.match(releaseSource, /^permissions:\n {2}contents: read$/m);
  assert.doesNotMatch(releaseSource, /write-all|contents: write|packages: write/);
  assert.equal((releaseSource.match(/^ {6}id-token: write$/gm) ?? []).length, 2);
  assert.equal((releaseSource.match(/^ {6}attestations: write$/gm) ?? []).length, 1);
  assert.match(jobBlock("package"), /^ {6}attestations: write$/m);
  assert.match(jobBlock("package"), /^ {6}id-token: write$/m);
  assert.match(jobBlock("publish"), /^ {6}id-token: write$/m);
  assert.match(jobBlock("publish"), /^ {6}attestations: read$/m);
  assert.doesNotMatch(jobBlock("publish"), /attestations: write/);
});

test("a real publish needs explicit inputs, main and a protected environment", () => {
  const publish = jobBlock("publish");
  assert.match(publish, /^ {4}if: \$\{\{ !inputs\.dry_run && inputs\.publish && github\.ref == 'refs\/heads\/main' \}\}$/m);
  assert.match(publish, /^ {4}environment: npm-release$/m);
  assert.match(publish, /refs\/heads\/main/);
  assert.match(releaseSource, /^concurrency:\n {2}group: .+\n {2}cancel-in-progress: false$/m);
  assert.match(publish, /^ {4}timeout-minutes: \d+$/m);
});

test("release.yml never reads a stored token or secret", () => {
  assert.doesNotMatch(releaseSource, /NODE_AUTH_TOKEN|NPM_TOKEN|_authToken|secrets\.|npm_[A-Za-z0-9]{36}/);
  assert.match(releaseSource, /trusted publishing/);
  assert.match(releaseSource, /^\s+persist-credentials: false$/m);
  assert.match(releaseSource, /^\s+submodules: false$/m);
  assert.doesNotMatch(releaseSource, /git submodule update/);
});

test("the packaging job validates, builds, packs, attests and uploads", () => {
  const packageJob = jobBlock("package");
  for (const command of [
    "npm ci",
    "npm run build",
    'node scripts/release-check.mjs --version "$RELEASE_VERSION" --artifacts-dir "$RUNNER_TEMP/release-artifacts"',
    "git status --porcelain",
  ]) {
    assert.ok(packageJob.includes(command), command);
  }
  assert.match(packageJob, /uses: actions\/attest-build-provenance@[0-9a-f]{40} # v\d+\.\d+\.\d+/);
  assert.match(packageJob, /subject-path: \|\n\s+\$\{\{ runner\.temp \}\}\/release-artifacts\/\*\.tgz\n\s+\$\{\{ runner\.temp \}\}\/release-artifacts\/SHA256SUMS/);
  assert.match(packageJob, /steps\.attest\.outputs\.bundle-path/);
  assert.match(packageJob, /uses: actions\/upload-artifact@[0-9a-f]{40}/);
  assert.match(packageJob, /path: \$\{\{ runner\.temp \}\}\/release-artifacts\//);
  assert.match(packageJob, /if-no-files-found: error/);
  const artifactName = "release-" + "$" + "{{ inputs.version }}-" + "$" + "{{ github.run_id }}-" + "$" + "{{ github.run_attempt }}";
  assert.equal(releaseSource.split(artifactName).length - 1, 2, "upload and download must share the unique artifact name");
});

test("CHANGELOG.md keeps the standard Keep a Changelog shape", () => {
  const sections = [...changelog.matchAll(/^### (.+)$/gm)].map((match) => match[1]);
  assert.ok(sections.length > 0);
  for (const section of sections) {
    assert.ok(
      ["Added", "Changed", "Deprecated", "Removed", "Fixed", "Security"].includes(section),
      "non-standard changelog section: " + section,
    );
  }
  assert.match(changelog, /^\[Unreleased\]: https:\/\/\S+$/m);
});

test("the publish job verifies the artifact and publishes over OIDC in dependency order", () => {
  const publish = jobBlock("publish");
  assert.match(publish, /uses: actions\/download-artifact@[0-9a-f]{40}/);
  assert.match(publish, /sha256sum --check --strict SHA256SUMS/);
  assert.match(publish, /sort PUBLISH-ORDER/);
  assert.match(publish, /tar -xzOf "\$tarball" package\/package\.json/);
  assert.match(publish, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(publish, /gh attestation verify "\$tarball" --repo "\$GITHUB_REPOSITORY"/);
  assert.match(publish, /npm publish "\$artifacts\/\$tarball" --access public --provenance/);
  assert.match(publish, /done < "\$artifacts\/PUBLISH-ORDER"/);
  assert.match(publish, /sort -V/);
  assert.match(publish, /git cat-file -t "\$tag"/);
  assert.match(publish, /git rev-parse "\$tag\^\{commit\}"/);
  assert.match(publish, /fetch-depth: 0/);
  assert.match(publish, /fetch-tags: true/);
  assert.doesNotMatch(publish, /npm (?:i|install|add)\b/);
});

test("CHANGELOG.md is Keep a Changelog and names the snapshot, limits and rollback", () => {
  assert.match(changelog, /^# Changelog$/m);
  assert.match(changelog, /keepachangelog\.com/);
  assert.match(changelog, /semver\.org/);
  assert.match(changelog, /^## \[Unreleased\](?! - \d{4})/m);
  const rootPackage = JSON.parse(read("package.json"));
  assert.ok(
    changelog.includes(`## [${rootPackage.version}] - `),
    "the changelog must have a dated section for the current package version",
  );
  assert.ok(
    changelog.includes("sha256:00803f06510ca7bc439da3c3031ca73d3235ca3e2728e40064d2ab175e7f0322"),
    "the canonical release snapshot ID must be recorded",
  );
  assert.match(changelog, /test-only/, "the fixture snapshot is labelled test-only");
  assert.match(changelog, /nuxt-skills snapshot activate <previous-id>/);
  assert.match(changelog, /known limitations/i);
});

test(".npmrc keeps the repository settings and no registry credential", () => {
  for (const setting of ["engine-strict=true", "save-exact=true", "package-lock=true", "ignore-scripts=true"]) {
    assert.ok(npmrc.includes(setting), setting);
  }
  assert.doesNotMatch(npmrc, /^(?!\s*#).*(?:_authToken|NODE_AUTH_TOKEN|npm_[A-Za-z0-9]{36})/m);
});
