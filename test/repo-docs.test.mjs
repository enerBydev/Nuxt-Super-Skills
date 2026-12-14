import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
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