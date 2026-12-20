import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { audit } from "../scripts/audit-docs.mjs";
import { appendManifestRow, createFixture } from "../test-support/fixture.mjs";

function codes(result) {
  return new Set(result.errors.map((error) => error.code));
}

async function withFixture(t) {
  const fixture = await createFixture();
  t.after(() => fixture.cleanup());
  return fixture;
}

async function run(fixture, options = {}) {
  return audit({ root: fixture.dir, scope: "all", requireInternal: true, checkGit: false, ...options });
}

test("a complete fixture passes the audit", async (t) => {
  const fixture = await withFixture(t);
  const result = await run(fixture);
  assert.deepEqual(result.errors, []);
  assert.equal(result.summary.public.requirements, 2);
  assert.equal(result.summary.public.adrs, 1);
  assert.equal(result.summary.internal.issues, 6);
  assert.equal(result.summary.main.manifestEntries, 4);
  assert.equal("entries" in result.summary.main, false);
});

test("public scope passes when docs/internal is absent", async (t) => {
  const fixture = await withFixture(t);
  await fixture.remove("docs/internal");
  const result = await run(fixture, { scope: "public", requireInternal: false });
  assert.deepEqual(result.errors, []);
  assert.equal(result.summary.internal, null);
});

test("an empty submodule directory is not treated as checked out", async (t) => {
  const fixture = await withFixture(t);
  await fixture.remove("docs/internal");
  await mkdir(fixture.path("docs/internal"), { recursive: true });
  const result = await run(fixture, { scope: "all", requireInternal: true });
  const missing = result.errors.filter((error) => error.code === "INTERNAL_DOCS_MISSING");
  assert.equal(missing.length, 1);
  assert.equal(result.summary.internal, null);
});

test("requiring docs/internal fails exactly once when it is absent", async (t) => {
  const fixture = await withFixture(t);
  await fixture.remove("docs/internal");
  const result = await run(fixture, { requireInternal: true });
  const missing = result.errors.filter((error) => error.code === "INTERNAL_DOCS_MISSING");
  assert.equal(missing.length, 1);
});

test("requiring docs/public fails when it is absent", async (t) => {
  const fixture = await withFixture(t);
  await fixture.remove("docs/public");
  const result = await run(fixture, { scope: "public", requireInternal: false, requirePublic: true });
  assert.ok(codes(result).has("PUBLIC_DOCS_MISSING"));
});

test("an unlisted file is detected", async (t) => {
  const fixture = await withFixture(t);
  await fixture.write("docs/public/EXTRA.md", "# Extra\n");
  const result = await run(fixture);
  assert.ok(codes(result).has("MANIFEST_UNLISTED_FILE"));
});

test("a manifest entry for a missing file is detected", async (t) => {
  const fixture = await withFixture(t);
  await appendManifestRow(fixture, "docs/public", "| `GHOST.md` | Ghost | Documentation audit |");
  const result = await run(fixture);
  assert.ok(codes(result).has("MANIFEST_ENTRY_MISSING"));
});

test("a broken local link is detected", async (t) => {
  const fixture = await withFixture(t);
  const readme = await fixture.read("docs/public/README.md");
  await fixture.write("docs/public/README.md", `${readme}\n[broken](MISSING.md)\n`);
  const result = await run(fixture);
  assert.ok(codes(result).has("LINK_BROKEN"));
});

test("a duplicate requirement ID is detected", async (t) => {
  const fixture = await withFixture(t);
  const requirements = await fixture.read("docs/public/REQUIREMENTS.md");
  await fixture.write(
    "docs/public/REQUIREMENTS.md",
    `${requirements}| REQ-F-001 | Duplicate | Fixture test | M1 |\n`,
  );
  const result = await run(fixture);
  assert.ok(codes(result).has("ID_DUPLICATE"));
});

test("a duplicate ADR ID is detected", async (t) => {
  const fixture = await withFixture(t);
  await fixture.write("docs/public/adr/0001-second.md", "# ADR-0001: Second\n");
  await appendManifestRow(fixture, "docs/public", "| `adr/0001-second.md` | Second ADR | Documentation audit |");
  const result = await run(fixture);
  assert.ok(codes(result).has("ID_DUPLICATE"));
});

test("a duplicate issue ID is detected", async (t) => {
  const fixture = await withFixture(t);
  const catalog = await fixture.read("docs/internal/ISSUE-CATALOG.md");
  await fixture.write("docs/internal/ISSUE-CATALOG.md", `${catalog}\n### ISS-M0-001 · Duplicate\n`);
  const result = await run(fixture);
  assert.ok(codes(result).has("ID_DUPLICATE"));
});

test("an unknown issue dependency is detected", async (t) => {
  const fixture = await withFixture(t);
  const catalog = await fixture.read("docs/internal/ISSUE-CATALOG.md");
  await fixture.write("docs/internal/ISSUE-CATALOG.md", catalog.replace("- Depende: ISS-M0-001", "- Depende: ISS-M9-001"));
  const result = await run(fixture);
  assert.ok(codes(result).has("ISSUE_DEPENDENCY_UNKNOWN"));
});

test("a dependency cycle is detected", async (t) => {
  const fixture = await withFixture(t);
  const catalog = await fixture.read("docs/internal/ISSUE-CATALOG.md");
  await fixture.write("docs/internal/ISSUE-CATALOG.md", catalog.replace("- Depende: ninguna", "- Depende: ISS-M5-001"));
  const result = await run(fixture);
  assert.ok(codes(result).has("ISSUE_DEPENDENCY_CYCLE"));
});

test("a pending-work marker in prose is detected", async (t) => {
  const fixture = await withFixture(t);
  const architecture = await fixture.read("docs/public/ARCHITECTURE.md");
  await fixture.write("docs/public/ARCHITECTURE.md", `${architecture}\nTODO: finish this section\n`);
  const result = await run(fixture);
  assert.ok(codes(result).has("PLACEHOLDER_FOUND"));
});

test("a pending-work marker inside code is not a placeholder", async (t) => {
  const fixture = await withFixture(t);
  const architecture = await fixture.read("docs/public/ARCHITECTURE.md");
  await fixture.write("docs/public/ARCHITECTURE.md", `${architecture}\n\`TODO\` is shown here as an example token.\n`);
  const result = await run(fixture);
  assert.ok(!codes(result).has("PLACEHOLDER_FOUND"));
});

test("indented code blocks are not scanned for placeholders", async (t) => {
  const fixture = await withFixture(t);
  const architecture = await fixture.read("docs/public/ARCHITECTURE.md");
  await fixture.write("docs/public/ARCHITECTURE.md", `${architecture}\nProse.\n\n    TODO: indented code example\n\nEnd.\n`);
  const result = await run(fixture);
  assert.ok(!codes(result).has("PLACEHOLDER_FOUND"));
});

test("a wrong submodule URL mapping is detected", async (t) => {
  const fixture = await withFixture(t);
  const gitmodules = await fixture.read(".gitmodules");
  await fixture.write(
    ".gitmodules",
    gitmodules.replace("https://github.com/enerBydev/Nuxt-Super-Skills-docs.git", "https://github.com/enerBydev/other-docs.git"),
  );
  const result = await run(fixture);
  assert.ok(codes(result).has("SUBMODULE_MAPPING"));
});

test("credentials embedded in a submodule URL are detected", async (t) => {
  const fixture = await withFixture(t);
  const gitmodules = await fixture.read(".gitmodules");
  await fixture.write(
    ".gitmodules",
    gitmodules.replace("https://github.com/enerBydev/Nuxt-Super-Skills-docs.git", "https://user:token@github.com/enerBydev/Nuxt-Super-Skills-docs.git"),
  );
  const result = await run(fixture);
  assert.ok(codes(result).has("SUBMODULE_CREDENTIALS"));
});

test("a high-confidence secret pattern is detected", async (t) => {
  const fixture = await withFixture(t);
  await fixture.write("docs/public/leak.txt", `token: ghp_${"A".repeat(36)}\n`);
  const result = await run(fixture);
  assert.ok(codes(result).has("SECRET_FOUND"));
});

test("an unreachable document is detected", async (t) => {
  const fixture = await withFixture(t);
  await fixture.write("docs/public/ORPHAN.md", "# Orphan\n");
  await appendManifestRow(fixture, "docs/public", "| `ORPHAN.md` | Orphan | Documentation audit |");
  const result = await run(fixture);
  assert.ok(codes(result).has("DOC_UNREACHABLE"));
});

test("a duplicate manifest entry is detected", async (t) => {
  const fixture = await withFixture(t);
  await appendManifestRow(fixture, "docs/public", "| `README.md` | Duplicate | Documentation audit |");
  const result = await run(fixture);
  assert.ok(codes(result).has("MANIFEST_DUPLICATE_ENTRY"));
});

test("an ADR filename that disagrees with its heading is detected", async (t) => {
  const fixture = await withFixture(t);
  await fixture.rename("docs/public/adr/0001-example.md", "docs/public/adr/0002-example.md");
  const result = await run(fixture);
  assert.ok(codes(result).has("ADR_FILENAME_MISMATCH"));
});

test("an invalid requirement ID is detected", async (t) => {
  const fixture = await withFixture(t);
  const requirements = await fixture.read("docs/public/REQUIREMENTS.md");
  await fixture.write(
    "docs/public/REQUIREMENTS.md",
    `${requirements}| REQ-X-1 | Invalid | Fixture test | M1 |\n`,
  );
  const result = await run(fixture);
  assert.ok(codes(result).has("ID_INVALID"));
});

test("an incomplete issue section is detected", async (t) => {
  const fixture = await withFixture(t);
  const catalog = await fixture.read("docs/internal/ISSUE-CATALOG.md");
  const mutated = catalog.replace(
    /(### ISS-M2-001[\s\S]*?)- Aceptación:\n(?: {2}- \[ \].*\n)+/,
    "$1- Aceptación:\n",
  );
  assert.notEqual(mutated, catalog);
  await fixture.write("docs/internal/ISSUE-CATALOG.md", mutated);
  const result = await run(fixture);
  assert.ok(codes(result).has("ISSUE_SECTION_INCOMPLETE"));
});

test("a manifest row without purpose or verification is detected", async (t) => {
  const fixture = await withFixture(t);
  await fixture.write("docs/public/NEW.md", "# New\n");
  await appendManifestRow(fixture, "docs/public", "| `NEW.md` |  |  |");
  const result = await run(fixture);
  assert.ok(codes(result).has("MANIFEST_BAD_ROW"));
});

test("a reference to an undefined requirement is detected", async (t) => {
  const fixture = await withFixture(t);
  const architecture = await fixture.read("docs/public/ARCHITECTURE.md");
  await fixture.write("docs/public/ARCHITECTURE.md", `${architecture}\nSee REQ-F-999.\n`);
  const result = await run(fixture);
  assert.ok(codes(result).has("ID_UNKNOWN_REFERENCE"));
});

test("CRLF issue catalogs do not produce false missing-section errors", async (t) => {
  const fixture = await withFixture(t);
  const catalog = await fixture.read("docs/internal/ISSUE-CATALOG.md");
  await fixture.write("docs/internal/ISSUE-CATALOG.md", catalog.replace(/\n/g, "\r\n"));
  const result = await run(fixture);
  assert.deepEqual(result.errors, []);
});

test("reference-style links are followed for reachability", async (t) => {
  const fixture = await withFixture(t);
  await fixture.write("docs/public/REFERENCE-ONLY.md", "# Reference only\n");
  await appendManifestRow(fixture, "docs/public", "| `REFERENCE-ONLY.md` | Reference-only document | Documentation audit |");
  const readme = await fixture.read("docs/public/README.md");
  await fixture.write("docs/public/README.md", `${readme}\n[See the reference][ref]\n\n[ref]: REFERENCE-ONLY.md\n`);
  const result = await run(fixture);
  assert.deepEqual(result.errors, []);
});

test("a broken reference-style target is detected", async (t) => {
  const fixture = await withFixture(t);
  const readme = await fixture.read("docs/public/README.md");
  await fixture.write("docs/public/README.md", `${readme}\n[broken][missing-ref]\n\n[missing-ref]: MISSING.md\n`);
  const result = await run(fixture);
  assert.ok(codes(result).has("LINK_BROKEN"));
});

test("undefined references, ordinary brackets and checkboxes are not links", async (t) => {
  const fixture = await withFixture(t);
  const readme = await fixture.read("docs/public/README.md");
  await fixture.write(
    "docs/public/README.md",
    `${readme}\n[ordinary text][undefined]\n[not a link]\n\n- [ ] open task\n- [x] done task\n`,
  );
  const result = await run(fixture);
  assert.ok(!codes(result).has("LINK_BROKEN"));
});

test("a shortcut reference resolves when its label is defined", async (t) => {
  const fixture = await withFixture(t);
  const readme = await fixture.read("docs/public/README.md");
  await fixture.write("docs/public/README.md", `${readme}\n[shortcut]\n\n[shortcut]: ARCHITECTURE.md\n`);
  const result = await run(fixture);
  assert.deepEqual(result.errors, []);
});

test("high-confidence secret patterns are all detected", async (t) => {
  const fixture = await withFixture(t);
  const secrets = [
    "-----BEGIN " + "ENCRYPTED PRIVATE KEY-----",
    "-----BEGIN " + "PGP PRIVATE KEY BLOCK-----",
    "-----BEGIN " + "SSH2 ENCRYPTED PRIVATE KEY-----",
    "ASIA" + "A".repeat(16),
    "glpat-" + "A".repeat(20),
    "sk_live_" + "A".repeat(20),
    "AIza" + "A".repeat(35),
  ].join("\n");
  await fixture.write("docs/public/secrets.txt", `${secrets}\n`);
  const result = await run(fixture);
  const found = result.errors.filter((error) => error.code === "SECRET_FOUND");
  assert.equal(found.length, 7);
});

test("near-miss secret patterns do not produce false positives", async (t) => {
  const fixture = await withFixture(t);
  const nearMisses = [
    "-----BEGIN PUBLIC KEY-----",
    "-----BEGIN PGP PUBLIC KEY BLOCK-----",
    "-----BEGIN SSH2 PUBLIC KEY-----",
    "ASIA" + "A".repeat(15),
    "glpat-" + "A".repeat(19),
    "sk_test_" + "A".repeat(20),
    "AIza" + "A".repeat(34),
  ].join("\n");
  await fixture.write("docs/public/near-misses.txt", `${nearMisses}\n`);
  const result = await run(fixture);
  assert.ok(!codes(result).has("SECRET_FOUND"));
});

test("oversized files fail deterministically instead of being skipped", async (t) => {
  const fixture = await withFixture(t);
  await fixture.write("docs/public/BIG.md", `# Big\n${"x".repeat(6000)}\n`);
  await appendManifestRow(fixture, "docs/public", "| `BIG.md` | Oversized fixture | Documentation audit |");
  const result = await run(fixture, { maxFileBytes: 5000 });
  assert.ok(codes(result).has("FILE_TOO_LARGE"));
});

test("oversized non-markdown files are not silently skipped", async (t) => {
  const fixture = await withFixture(t);
  await fixture.write("docs/public/BIG.txt", "y".repeat(6000));
  await appendManifestRow(fixture, "docs/public", "| `BIG.txt` | Oversized text fixture | Documentation audit |");
  const result = await run(fixture, { maxFileBytes: 5000 });
  assert.ok(codes(result).has("FILE_TOO_LARGE"));
});

test("manifest paths escaping the repository root are rejected", async (t) => {
  const fixture = await withFixture(t);
  await appendManifestRow(fixture, "docs/public", "| `../../../outside.md` | Escape attempt | Documentation audit |");
  const result = await run(fixture);
  assert.ok(codes(result).has("MANIFEST_PATH_OUTSIDE"));
});

test("local links escaping the repository root are rejected", async (t) => {
  const fixture = await withFixture(t);
  const readme = await fixture.read("docs/public/README.md");
  await fixture.write("docs/public/README.md", `${readme}\n[escape](../../../outside.md)\n`);
  const result = await run(fixture);
  assert.ok(codes(result).has("LINK_OUTSIDE_ROOT"));
});

test("a planned file without a delivering issue is detected", async (t) => {
  const fixture = await withFixture(t);
  const plan = await fixture.read("docs/internal/FILE-PLAN.md");
  await fixture.write(
    "docs/internal/FILE-PLAN.md",
    `${plan}| \`src/orphan.ts\` | Orphan file | core | Fixture test | low |\n`,
  );
  const result = await run(fixture);
  assert.ok(codes(result).has("PLAN_FILE_UNOWNED"));
});

test("an issue requirement that is not defined publicly is detected", async (t) => {
  const fixture = await withFixture(t);
  const catalog = await fixture.read("docs/internal/ISSUE-CATALOG.md");
  await fixture.write("docs/internal/ISSUE-CATALOG.md", catalog.replace("Requisitos: REQ-F-001", "Requisitos: REQ-F-999"));
  const result = await run(fixture);
  assert.ok(codes(result).has("ISSUE_REQUIREMENT_UNKNOWN"));
});

test("requirement cross-check is skipped when public docs are unavailable", async (t) => {
  const fixture = await withFixture(t);
  await fixture.remove("docs/public");
  const catalog = await fixture.read("docs/internal/ISSUE-CATALOG.md");
  await fixture.write("docs/internal/ISSUE-CATALOG.md", catalog.replace("Requisitos: REQ-F-001", "Requisitos: REQ-F-999"));
  const result = await run(fixture, { requireInternal: true });
  assert.ok(!codes(result).has("ISSUE_REQUIREMENT_UNKNOWN"));
});

test("a malformed ISS heading is detected even when it is never referenced", async (t) => {
  const fixture = await withFixture(t);
  const catalog = await fixture.read("docs/internal/ISSUE-CATALOG.md");
  await fixture.write("docs/internal/ISSUE-CATALOG.md", `${catalog}\n### ISS-M7-001 · Unsupported milestone\n`);
  const result = await run(fixture);
  assert.ok(codes(result).has("ISSUE_HEADING_INVALID"));
});

test("an H1 hardening issue heading is accepted", async (t) => {
  const fixture = await withFixture(t);
  const catalog = await fixture.read("docs/internal/ISSUE-CATALOG.md");
  await fixture.write(
    "docs/internal/ISSUE-CATALOG.md",
    `${catalog}\n### ISS-H1-001 · Hardening\n\n- Fase: H1\n- Depende: ninguna\n- Requisitos: REQ-NF-001\n- Alcance: x\n- Entregables: \`src/hardening.ts\`\n- Aceptación:\n  - [ ] uno\n  - [ ] dos\n`,
  );
  const result = await run(fixture);
  assert.ok(!codes(result).has("ISSUE_HEADING_INVALID"));
  assert.ok(!codes(result).has("ISSUE_PHASE_MISMATCH"));
});

function git(args, cwd) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

test("a missing gitlink is detected in a git-backed fixture", async (t) => {
  const fixture = await withFixture(t);
  git(["init", "-q"], fixture.dir);
  git(["add", ".gitmodules"], fixture.dir);
  const result = await run(fixture, { checkGit: true, scope: "public", requireInternal: false });
  assert.ok(codes(result).has("SUBMODULE_GITLINK_MISSING"));
});

test("a non-gitlink index entry is detected", async (t) => {
  const fixture = await withFixture(t);
  await fixture.remove("docs/public");
  await fixture.write("docs/public", "not a submodule\n");
  git(["init", "-q"], fixture.dir);
  git(["add", ".gitmodules", "docs/public"], fixture.dir);
  const result = await run(fixture, { checkGit: true, scope: "public", requireInternal: false });
  assert.ok(codes(result).has("SUBMODULE_GITLINK_MISSING"));
});

test("a submodule origin mismatch is detected", async (t) => {
  const fixture = await withFixture(t);
  git(["init", "-q"], fixture.dir);
  git(["add", ".gitmodules"], fixture.dir);
  const sha = "1".repeat(40);
  git(["update-index", "--add", "--cacheinfo", `160000,${sha},docs/public`], fixture.dir);
  git(["update-index", "--add", "--cacheinfo", `160000,${sha},docs/internal`], fixture.dir);
  git(["init", "-q"], fixture.path("docs/public"));
  git(["remote", "add", "origin", "https://wrong.example/docs.git"], fixture.path("docs/public"));
  const result = await run(fixture, { checkGit: true, scope: "public", requireInternal: false });
  assert.ok(codes(result).has("SUBMODULE_ORIGIN_MISMATCH"));
});
test("a release-critical input created after its consumer is rejected", async (t) => {
  const fixture = await withFixture(t);
  const plan = await fixture.read("docs/internal/FILE-PLAN.md");
  await fixture.write(
    "docs/internal/FILE-PLAN.md",
    plan.replace("| `src/owned.ts` | ISS-M0-001 | ISS-M1-001 |", "| `src/owned.ts` | ISS-M5-001 | ISS-M1-001 |"),
  );
  const result = await run(fixture);
  assert.ok(codes(result).has("PLAN_FILE_OWNER_ORDER"));
});

test("a release input not delivered by its creator is rejected", async (t) => {
  const fixture = await withFixture(t);
  const catalog = await fixture.read("docs/internal/ISSUE-CATALOG.md");
  await fixture.write(
    "docs/internal/ISSUE-CATALOG.md",
    catalog.replace("- Entregables: `fixture.txt`, `src/owned.ts`.", "- Entregables: `fixture.txt`."),
  );
  const result = await run(fixture);
  assert.ok(codes(result).has("PLAN_FILE_NOT_DELIVERED"));
});

test("manifest directory entries need a trailing slash", async (t) => {
  const fixture = await withFixture(t);
  await appendManifestRow(fixture, ".", "| `docs/public` | Submodule without slash | Documentation audit |");
  const result = await run(fixture);
  assert.ok(codes(result).has("MANIFEST_DIRECTORY_WITHOUT_SLASH"));
});

test("fenced ISS examples are not parsed as issues", async (t) => {
  const fixture = await withFixture(t);
  const catalog = await fixture.read("docs/internal/ISSUE-CATALOG.md");
  await fixture.write(
    "docs/internal/ISSUE-CATALOG.md",
    `${catalog}\n\`\`\`text\n### ISS-M7-001 · Example only\n\`\`\`\n`,
  );
  const result = await run(fixture);
  assert.ok(!codes(result).has("ISSUE_HEADING_INVALID"));
  assert.equal(result.summary.internal.issues, 6);
});

test("ALL is a valid requirement set", async (t) => {
  const fixture = await withFixture(t);
  const catalog = await fixture.read("docs/internal/ISSUE-CATALOG.md");
  await fixture.write("docs/internal/ISSUE-CATALOG.md", catalog.replace("Requisitos: REQ-F-001", "Requisitos: ALL"));
  const result = await run(fixture);
  assert.deepEqual(result.errors, []);
});

test("ALL requires a non-empty public requirement set", async (t) => {
  const fixture = await withFixture(t);
  const requirements = await fixture.read("docs/public/REQUIREMENTS.md");
  await fixture.write(
    "docs/public/REQUIREMENTS.md",
    requirements.split("\n").filter((line) => !line.startsWith("| REQ-")).join("\n"),
  );
  const catalog = await fixture.read("docs/internal/ISSUE-CATALOG.md");
  await fixture.write("docs/internal/ISSUE-CATALOG.md", catalog.replace("Requisitos: REQ-F-001", "Requisitos: ALL"));
  const result = await run(fixture);
  assert.ok(codes(result).has("ISSUE_REQUIREMENT_UNKNOWN"));
});

test("a prose requirement field is rejected", async (t) => {
  const fixture = await withFixture(t);
  const catalog = await fixture.read("docs/internal/ISSUE-CATALOG.md");
  await fixture.write("docs/internal/ISSUE-CATALOG.md", catalog.replace("Requisitos: REQ-F-001", "Requisitos: todos los del MVP"));
  const result = await run(fixture);
  assert.ok(codes(result).has("ISSUE_REQUIREMENT_INVALID"));
});

test("double-backtick code spans hide link syntax", async (t) => {
  const fixture = await withFixture(t);
  const architecture = await fixture.read("docs/public/ARCHITECTURE.md");
  await fixture.write("docs/public/ARCHITECTURE.md", `${architecture}\n\`\`[broken](MISSING.md)\`\`\n`);
  const result = await run(fixture);
  assert.ok(!codes(result).has("LINK_BROKEN"));
});

test("escaped link syntax is not a link", async (t) => {
  const fixture = await withFixture(t);
  const architecture = await fixture.read("docs/public/ARCHITECTURE.md");
  await fixture.write("docs/public/ARCHITECTURE.md", `${architecture}\n\\[broken](MISSING.md)\n`);
  const result = await run(fixture);
  assert.ok(!codes(result).has("LINK_BROKEN"));
});

test("anchors resolve against heading slugs in the same and another document", async (t) => {
  const fixture = await withFixture(t);
  const readme = await fixture.read("docs/public/README.md");
  await fixture.write(
    "docs/public/README.md",
    readme +
      "\n[architecture section](ARCHITECTURE.md#architecture)\n[self](#fixture-public-docs)\n",
  );
  const result = await run(fixture);
  assert.deepEqual(result.errors, []);
});

test("a link to a renamed section anchor is detected", async (t) => {
  const fixture = await withFixture(t);
  const readme = await fixture.read("docs/public/README.md");
  await fixture.write("docs/public/README.md", readme + "\n[renamed](ARCHITECTURE.md#renamed-section)\n");
  const result = await run(fixture);
  const broken = result.errors.filter((error) => error.code === "LINK_ANCHOR_BROKEN");
  assert.equal(broken.length, 1);
  assert.match(broken[0].message, /#renamed-section/);
  assert.match(broken[0].message, /ARCHITECTURE\.md/);
});

test("a same-document anchor that no heading defines is detected", async (t) => {
  const fixture = await withFixture(t);
  const architecture = await fixture.read("docs/public/ARCHITECTURE.md");
  await fixture.write("docs/public/ARCHITECTURE.md", architecture + "\n[missing](#no-such-heading)\n");
  const result = await run(fixture);
  assert.ok(codes(result).has("LINK_ANCHOR_BROKEN"));
});

test("GitHub slugification covers punctuation, inline code, duplicates and percent-encoding", async (t) => {
  const fixture = await withFixture(t);
  await fixture.write(
    "docs/public/ANCHORS.md",
    [
      "# Anchors",
      "",
      "## Hello, world!",
      "",
      "## `code()`",
      "",
      "## Duplicate",
      "",
      "## Duplicate",
      "",
      "## Café",
      "",
      "[hello](ANCHORS.md#hello-world) [code](ANCHORS.md#code)",
      "[dup-1](ANCHORS.md#duplicate-1) [cafe](ANCHORS.md#caf%C3%A9)",
      "",
    ].join("\n"),
  );
  await appendManifestRow(fixture, "docs/public", "| `ANCHORS.md` | Anchor fixture | Documentation audit |");
  const readme = await fixture.read("docs/public/README.md");
  await fixture.write("docs/public/README.md", readme + "\n[anchors](ANCHORS.md)\n");
  const result = await run(fixture);
  assert.deepEqual(result.errors, []);
});

test("an anchor on a non-Markdown target is ignored", async (t) => {
  const fixture = await withFixture(t);
  await fixture.write("docs/public/notes.txt", "plain notes\n");
  await appendManifestRow(fixture, "docs/public", "| `notes.txt` | Plain notes | Documentation audit |");
  const readme = await fixture.read("docs/public/README.md");
  await fixture.write("docs/public/README.md", readme + "\n[notes](notes.txt#anything)\n");
  const result = await run(fixture);
  assert.deepEqual(result.errors, []);
});

test("headings inside fenced code define no anchor", async (t) => {
  const fixture = await withFixture(t);
  const architecture = await fixture.read("docs/public/ARCHITECTURE.md");
  await fixture.write(
    "docs/public/ARCHITECTURE.md",
    architecture + "\n```md\n## Not a heading\n```\n\n[code heading](#not-a-heading)\n",
  );
  const result = await run(fixture);
  assert.ok(codes(result).has("LINK_ANCHOR_BROKEN"));
});
