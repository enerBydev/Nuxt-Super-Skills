/**
 * Standalone consumer of the packed @nuxt-skills/core tarball.
 *
 * The public API test copies this file outside the repository together with
 * the fixture corpus and runs it with only the packed package installed. It
 * must never import a workspace path, so it exercises the artifact exactly
 * as a downstream project would: import the entry point, run the documented
 * pipeline and print one JSON result.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import * as core from "@nuxt-skills/core";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const contract = JSON.parse(readFileSync(join(HERE, "contract.json"), "utf8"));
const resolved = import.meta.resolve("@nuxt-skills/core");

assert.ok(
  resolved.startsWith(new URL(".", import.meta.url).href),
  `the consumer must resolve its own node_modules copy, got: ${resolved}`,
);
assert.ok(
  !resolved.includes(process.env.REPO_ROOT),
  `the consumer resolved the workspace source: ${resolved}`,
);

const missing = Object.keys(contract.exports).filter(
  (name) => contract.exports[name].kind !== "type" && !Object.hasOwn(core, name),
);
assert.deepEqual(missing, [], `missing value exports: ${missing.join(", ")}`);
const extra = Object.keys(core).filter((name) => !(name in contract.exports));
assert.deepEqual(extra, [], `undeclared value exports: ${extra.join(", ")}`);

const packedContract = JSON.parse(
  readFileSync(
    fileURLToPath(import.meta.resolve("@nuxt-skills/core/public-api.json")),
    "utf8",
  ),
);
assert.deepEqual(
  packedContract,
  contract,
  "the packed contract differs from the checked-in contract",
);

for (const specifier of [
  "@nuxt-skills/core/dist/registry.js",
  "@nuxt-skills/core/dist/index.js",
  "@nuxt-skills/core/src/index.ts",
]) {
  assert.throws(
    () => import.meta.resolve(specifier),
    (error) => error.code === "ERR_PACKAGE_PATH_NOT_EXPORTED",
    `deep import ${specifier} must be rejected`,
  );
}

const corpusRoot = join(HERE, "corpus");
const storeDir = join(HERE, "store");

const corpus = core.loadCorpus(corpusRoot);
assert.equal(corpus.router.role, "router");
assert.ok(corpus.skills.length > 1);

const bundle = core.loadSourceRegistry(
  join(corpusRoot, "sources", "registry.toml"),
  join(corpusRoot, "sources", "registry.lock.json"),
);
const resolvedSourceIds = core.resolveCorpusSources(corpus, bundle.registry);
assert.ok(resolvedSourceIds.length > 0);
const locked = core.verifyLockedContent(corpusRoot, bundle.registry, bundle.lock);
assert.ok(locked.fileCount > 0);

const build = core.buildSnapshot({
  corpusRoot,
  storeDir,
  meta: { createdAt: "2026-01-01T00:00:00.000Z", toolVersion: "0.0.0" },
});
assert.match(build.id, /^sha256:[0-9a-f]{64}$/);
const verification = core.verifySnapshot({
  directory: build.directory,
  expectedId: build.id,
});
assert.equal(verification.id, build.id);
assert.equal(verification.unitCount, build.unitCount);
assert.equal(core.snapshotId(verification.manifest), build.id);
assert.equal(core.snapshotDirectoryName(build.id), verification.directoryName);
assert.equal(
  core.snapshotIdFromDirectoryName(verification.directoryName),
  build.id,
);
assert.deepEqual(
  core.parseSnapshotManifest(
    core.serializeSnapshotManifest(verification.manifest),
  ),
  verification.manifest,
);
const stored = core.listSnapshots(storeDir);
assert.equal(stored.length, 1);
assert.equal(stored[0].id, build.id);

const chunks = [];
const contents = [];
const documents = [];
const indexedKinds = new Set(["skill", "reference", "source"]);
for (const unit of verification.manifest.units) {
  if (!indexedKinds.has(unit.kind) || !unit.text) continue;
  assert.ok(unit.license, `unit ${unit.path} has no licence`);
  const text = readFileSync(
    join(verification.directory, ...unit.path.split("/")),
    "utf8",
  );
  const paragraphs = text
    .split(/\n\s*\n/u)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph.length > 0);
  documents.push({
    documentId: unit.path,
    skill: null,
    source: unit.sourceIds[0] ?? null,
    sourcePriority: unit.kind === "skill" ? 200 : unit.kind === "reference" ? 100 : 50,
  });
  paragraphs.forEach((paragraph, ordinal) => {
    const chunkId = `${unit.path}#${ordinal}`;
    chunks.push({ documentId: unit.path, chunkId, ordinal, text: paragraph });
    contents.push({
      chunkId,
      text: paragraph,
      sourceIds: [...unit.sourceIds],
      licence: unit.license,
    });
  });
}
assert.ok(chunks.length > 0);

const index = core.buildInvertedIndex({ chunks });
assert.match(index.id, /^sha256:[0-9a-f]{64}$/);
const serialized = core.serializeIndex(index);
const parsed = core.parseIndex(serialized);
assert.equal(core.indexId(parsed), index.id);
assert.equal(core.verifyIndex(parsed).id, index.id);
assert.equal(core.serializeIndex(core.reconstructIndex(parsed, chunks)), serialized);

const query = core.parseQuery("route middleware");
assert.ok(query.terms.length > 0);
const ranking = core.rankIndex(index, query, { documents, limit: 10 });
assert.ok(ranking.totalHits > 0);
assert.equal(ranking.rankingVersion, "bm25-v1");

const packed = core.packHits(ranking.hits, { maxTokens: 256, contents });
assert.ok(packed.packedCount > 0);
assert.ok(packed.usedTokens <= 256);
assert.equal(packed.remainingTokens, 256 - packed.usedTokens);

const sourceId = bundle.lock.sources[0].id;
const record = core.resolveSource(sourceId, {
  registry: bundle.registry,
  pins: bundle.lock.sources,
});
const citation = core.formatSourceCitation(record);
assert.deepEqual(core.parseSourceCitation(citation), record);
assert.equal(
  core.serializeSourceProvenance(core.parseSourceCitation(citation)),
  core.serializeSourceProvenance(record),
);
const sourceUnit = verification.manifest.units.find(
  (unit) => unit.kind === "source" && unit.text && unit.sourceIds.includes(sourceId),
);
assert.ok(sourceUnit, `no source unit for ${sourceId}`);
const cited = core.formatCitedContent(
  record,
  readFileSync(join(verification.directory, ...sourceUnit.path.split("/")), "utf8"),
);
assert.equal(cited.licence, record.licence);
assert.ok(cited.text.startsWith(`${citation}\n`));

const meta = core.createSnapshotMeta({
  createdAt: "2026-01-01T00:00:00.000Z",
  toolVersion: "0.0.0",
});
assert.equal(meta.toolVersion, "0.0.0");

console.log(
  JSON.stringify(
    {
      resolved,
      corpus: {
        router: corpus.router.path,
        skills: corpus.skills.length,
        references: corpus.references.length,
      },
      sourceIds: resolvedSourceIds.length,
      lockedFiles: locked.fileCount,
      snapshotId: build.id,
      snapshotUnits: verification.unitCount,
      indexId: index.id,
      queryHits: ranking.totalHits,
      packedChunks: packed.packedCount,
      citation,
    },
    null,
    2,
  ),
);
