import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export const PUBLIC_URL = "https://github.com/enerBydev/Nuxt-Super-Skills-docs.git";
export const INTERNAL_URL = "git@github.com:enerBydev/Nuxt-Super-Skills-docs-internal.git";

function manifest(entries) {
  return [
    "# File manifest",
    "",
    "| Path | Purpose | Verification |",
    "| --- | --- | --- |",
    ...entries.map(([entryPath, purpose]) => `| \`${entryPath}\` | ${purpose} | Documentation audit |`),
    "",
  ].join("\n");
}

function issue(milestone, index, dependency) {
  const id = `ISS-M${milestone}-${String(index).padStart(3, "0")}`;
  return [
    `### ${id} · Fixture issue ${milestone}`,
    "",
    `- Fase: M${milestone}`,
    `- Depende: ${dependency}`,
    "- Requisitos: REQ-F-001",
    "- Alcance: Fixture scope for the audit.",
    `- Entregables: \`fixture.txt\`${milestone === 0 ? ", \`src/owned.ts\`" : ""}.`,
    "- Aceptación:",
    "  - [ ] Fixture acceptance one.",
    "  - [ ] Fixture acceptance two.",
    "",
  ].join("\n");
}

/**
 * Build a complete, valid three-repository fixture in a temporary directory.
 * The returned handle exposes path helpers; the caller removes `dir`.
 */
export async function createFixture() {
  const dir = await mkdtemp(path.join(tmpdir(), "nss-audit-"));
  const written = [];

  async function set(relative, content) {
    const absolute = path.join(dir, relative);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, content, "utf8");
    written.push(relative);
  }

  await set(
    ".gitmodules",
    [
      '[submodule "docs/public"]',
      "\tpath = docs/public",
      `\turl = ${PUBLIC_URL}`,
      '[submodule "docs/internal"]',
      "\tpath = docs/internal",
      `\turl = ${INTERNAL_URL}`,
      "",
    ].join("\n"),
  );

  await set("docs/public/README.md", [
    "# Fixture public docs",
    "",
    "- [Architecture](ARCHITECTURE.md)",
    "- [Requirements](REQUIREMENTS.md)",
    "- [ADR-0001](adr/0001-example.md)",
    "- [Manifest](FILE-MANIFEST.md)",
    "",
  ].join("\n"));
  await set("docs/public/ARCHITECTURE.md", "# Architecture\n\nSee [requirements](REQUIREMENTS.md).\n");
  await set("docs/public/REQUIREMENTS.md", [
    "# Requirements",
    "",
    "| ID | Requirement | Verification | Phase |",
    "| --- | --- | --- | --- |",
    "| REQ-F-001 | Fixture functional requirement | Fixture test | M1 |",
    "| REQ-NF-001 | Fixture non-functional requirement | Fixture test | M1 |",
    "",
  ].join("\n"));
  await set("docs/public/adr/0001-example.md", [
    "# ADR-0001: Fixture decision",
    "",
    "- Status: Accepted",
    "- Related requirements: `REQ-F-001`",
    "",
  ].join("\n"));
  await set(
    "docs/public/FILE-MANIFEST.md",
    manifest([
      ["README.md", "Fixture index"],
      ["ARCHITECTURE.md", "Fixture architecture"],
      ["REQUIREMENTS.md", "Fixture requirements"],
      ["adr/0001-example.md", "Fixture ADR"],
      ["FILE-MANIFEST.md", "Fixture manifest"],
    ]),
  );

  const catalog = ["# Issue catalog", "", ...Array.from({ length: 6 }, (_, milestone) =>
    issue(milestone, 1, milestone === 0 ? "ninguna" : `ISS-M${milestone - 1}-001`),
  )].join("\n");
  await set("docs/internal/README.md", [
    "# Fixture internal docs",
    "",
    "- [Issue catalog](ISSUE-CATALOG.md)",
    "- [File plan](FILE-PLAN.md)",
    "- [Decision log](DECISION-LOG.md)",
    "- [Risk register](RISK-REGISTER.md)",
    "- [Manifest](FILE-MANIFEST.md)",
    "",
  ].join("\n"));
  await set("docs/internal/ISSUE-CATALOG.md", catalog);
  await set("docs/internal/FILE-PLAN.md", [
    "# File plan",
    "",
    "| Archivo | Propósito | Dueño | Verificación | Riesgo |",
    "| --- | --- | --- | --- | --- |",
    "| `src/owned.ts` | Owned fixture file | core | Fixture test | low |",
    "",
    "## 9. Insumos críticos del release v0.1.0",
    "",
    "| Archivo | Creado en | Consumido por |",
    "| --- | --- | --- |",
    "| `src/owned.ts` | ISS-M0-001 | ISS-M1-001 |",
    "",
  ].join("\n"));
  await set("docs/internal/DECISION-LOG.md", "# Decisions\n\n### DEC-001 · Fixture decision\n\n- Status: accepted\n");
  await set("docs/internal/RISK-REGISTER.md", [
    "# Risks",
    "",
    "| ID | Risk | Mitigation |",
    "| --- | --- | --- |",
    "| RISK-001 | Fixture risk | Fixture mitigation |",
    "",
  ].join("\n"));
  await set(
    "docs/internal/FILE-MANIFEST.md",
    manifest([
      ["README.md", "Fixture index"],
      ["ISSUE-CATALOG.md", "Fixture catalog"],
      ["FILE-PLAN.md", "Fixture file plan"],
      ["DECISION-LOG.md", "Fixture decisions"],
      ["RISK-REGISTER.md", "Fixture risks"],
      ["FILE-MANIFEST.md", "Fixture manifest"],
    ]),
  );

  await set(
    "FILE-MANIFEST.md",
    manifest([
      [".gitmodules", "Fixture submodule mapping"],
      ["FILE-MANIFEST.md", "Fixture manifest"],
      ["docs/public/", "Public fixture submodule"],
      ["docs/internal/", "Internal fixture submodule"],
    ]),
  );

  return {
    dir,
    written,
    path: (relative) => path.join(dir, relative),
    read: (relative) => readFile(path.join(dir, relative), "utf8"),
    write: set,
    remove: (relative) => rm(path.join(dir, relative), { recursive: true, force: true }),
    rename: (from, to) => rename(path.join(dir, from), path.join(dir, to)),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

/** Append a manifest row to the root, public or internal manifest. */
export async function appendManifestRow(fixture, repository, row) {
  const relative = repository === "." ? "FILE-MANIFEST.md" : `${repository}/FILE-MANIFEST.md`;
  const file = fixture.path(relative);
  const text = await readFile(file, "utf8");
  await writeFile(file, `${text.replace(/\n*$/, "\n")}${row}\n`, "utf8");
}