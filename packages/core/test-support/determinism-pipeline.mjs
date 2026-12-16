/**
 * One deterministic, offline pipeline over the shared fixture corpus.
 *
 * Stages: content load -> registry/lockfile -> snapshot build -> snapshot
 * verification -> index build -> query/ranking -> token-budget packing ->
 * provenance citation. The corpus is the existing fixture corpus under
 * `fixtures/corpus`; this module adds no parallel fixture set.
 *
 * The artifact is canonical JSON plus a final LF. It contains no host path,
 * timestamp, environment value or process state: the snapshot store lives in
 * a caller-supplied temporary directory and only corpus-relative paths and
 * content-derived IDs are serialized.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildInvertedIndex,
  buildSnapshot,
  canonicalJson,
  formatCitedContent,
  formatSourceCitation,
  loadCorpus,
  loadSourceRegistry,
  packHits,
  rankIndex,
  resolveSource,
  serializeIndex,
  serializeLock,
  serializeSnapshotManifest,
  serializeSourceProvenance,
  sha256,
  snapshotDirectoryName,
  verifySnapshot,
} from "../dist/index.js";

/**
 * Fixed operational metadata so the snapshot directory is reproducible too.
 * It is never part of the snapshot ID; the ID is the manifest hash.
 */
export const FIXED_META = Object.freeze({
  createdAt: "2026-01-01T00:00:00.000Z",
  toolVersion: "0.0.0",
});

/** Queries shared with the search and pack goldens. */
export const PIPELINE_QUERIES = Object.freeze([
  "route middleware",
  "useFetch",
  "server route",
  "skill:nuxt-routing route",
  "source:nuxt-docs middleware",
  "the and of",
]);

/** Budget sweep applied to every query. */
export const PIPELINE_BUDGETS = Object.freeze([128, 64, 32, 1]);

/** Reviewable metadata stored at the top of the determinism golden. */
export const GOLDEN_PROVENANCE = Object.freeze({
  issue: "ISS-M1-010",
  schema: "nuxt-skills-determinism",
  schemaVersion: 1,
  generatedBy: "packages/core/test/determinism.test.mjs",
  corpus: "packages/core/test/fixtures/corpus",
  pipeline: Object.freeze([
    "content load",
    "registry/lock",
    "snapshot build",
    "snapshot verify",
    "index build",
    "query/rank",
    "pack",
    "provenance citation",
  ]),
  processMatrix: Object.freeze({
    processes: "each scenario runs in a separate child process",
    environments: Object.freeze([
      "TZ=UTC LANG=C LC_ALL=C",
      "TZ=America/Los_Angeles LANG=es_ES.UTF-8 LC_ALL=es_ES.UTF-8",
      "TZ=Asia/Tokyo LANG=ja_JP.UTF-8 LC_ALL=ja_JP.UTF-8",
      "TZ=Europe/Istanbul LANG=tr_TR.UTF-8 LC_ALL=tr_TR.UTF-8",
      "TZ=Pacific/Kiritimati LANG=tr_TR LC_ALL=",
    ]),
    fileOrder: "the corpus is copied to a temporary directory in SHA-256 path order",
  }),
  queries: PIPELINE_QUERIES,
  budgets: PIPELINE_BUDGETS,
  goldenUpdate:
    "UPDATE_GOLDEN=1 writes reports/golden-review/<label>.diff and .proposed.json and fails; UPDATE_GOLDEN=1 ACCEPT_GOLDEN=1 rewrites after review",
});

const INDEXED_UNIT_KINDS = new Set(["skill", "reference", "source"]);

function compareStrings(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function readUnitText(directory, unit) {
  return readFileSync(join(directory, ...unit.path.split("/")), "utf8");
}

/** Paragraph chunks, the same split used by the search and pack goldens. */
function chunksOfUnit(unit, text) {
  const paragraphs = text
    .split(/\n\s*\n/u)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph.length > 0);
  return paragraphs.map((paragraph, ordinal) => ({
    documentId: unit.path,
    chunkId: `${unit.path}#${ordinal}`,
    ordinal,
    text: paragraph,
  }));
}

/** Provenance metadata for ranking, derived from the corpus and unit kind. */
function metadataOfUnit(unit, corpus) {
  if (unit.kind === "skill") {
    const path = unit.path.slice("content/".length);
    const skill = corpus.skills.find((candidate) => candidate.path === path);
    return { skill: skill?.name ?? null, source: null, sourcePriority: 200 };
  }
  if (unit.kind === "reference") {
    const path = unit.path.slice("content/".length);
    const reference = corpus.references.find((candidate) => candidate.path === path);
    const domain = path.split("/")[1] ?? null;
    return { skill: domain, source: reference?.sources[0] ?? null, sourcePriority: 100 };
  }
  return { skill: null, source: unit.sourceIds[0] ?? null, sourcePriority: 50 };
}

/**
 * Run the whole pipeline and return the canonical artifact text.
 *
 * `corpusRoot` may be a copy of the fixture corpus; the output must not
 * depend on it. `storeDir` is created by the caller and never serialized.
 */
export function runPipeline(options) {
  const { corpusRoot, storeDir } = options ?? {};
  if (typeof corpusRoot !== "string" || typeof storeDir !== "string") {
    throw new TypeError("runPipeline needs corpusRoot and storeDir strings");
  }

  const corpus = loadCorpus(corpusRoot);
  const bundle = loadSourceRegistry(
    join(corpusRoot, "sources", "registry.toml"),
    join(corpusRoot, "sources", "registry.lock.json"),
  );

  const build = buildSnapshot({ corpusRoot, storeDir, meta: FIXED_META });
  const verification = verifySnapshot({ directory: build.directory, expectedId: build.id });
  const manifestText = serializeSnapshotManifest(verification.manifest);

  const chunks = [];
  const contentsByChunk = new Map();
  const metadataByDocument = new Map();
  for (const unit of verification.manifest.units) {
    if (!INDEXED_UNIT_KINDS.has(unit.kind) || !unit.text) continue;
    if (unit.license === null) {
      throw new Error(`unit ${unit.path} has no licence`);
    }
    const text = readUnitText(verification.directory, unit);
    const metadata = metadataOfUnit(unit, corpus);
    metadataByDocument.set(unit.path, { documentId: unit.path, ...metadata });
    for (const chunk of chunksOfUnit(unit, text)) {
      chunks.push(chunk);
      contentsByChunk.set(chunk.chunkId, {
        chunkId: chunk.chunkId,
        text: chunk.text,
        sourceIds: [...unit.sourceIds],
        licence: unit.license,
      });
    }
  }

  const index = buildInvertedIndex({ chunks });
  const serializedIndex = serializeIndex(index);
  const documents = [...metadataByDocument.values()].sort((left, right) =>
    compareStrings(left.documentId, right.documentId),
  );
  const contents = [...contentsByChunk.values()].sort((left, right) =>
    compareStrings(left.chunkId, right.chunkId),
  );

  const queries = PIPELINE_QUERIES.map((query) => {
    const ranking = rankIndex(index, query, { documents, limit: 50 });
    const packs = PIPELINE_BUDGETS.map((maxTokens) => ({
      maxTokens,
      result: packHits(ranking.hits, { maxTokens, contents }),
    }));
    return { query, ranking, packs };
  });

  const provenance = bundle.lock.sources.map((entry) => {
    const record = resolveSource(entry.id, { registry: bundle.registry, pins: bundle.lock.sources });
    const unit = verification.manifest.units.find(
      (candidate) => candidate.kind === "source" && candidate.text && candidate.sourceIds.includes(entry.id),
    );
    const sourceText = unit === undefined ? "(no text unit)" : readUnitText(verification.directory, unit);
    return {
      id: entry.id,
      record: serializeSourceProvenance(record),
      citation: formatSourceCitation(record),
      citedText: formatCitedContent(record, sourceText).text,
    };
  });

  const artifact = {
    schema: "nuxt-skills-determinism",
    schemaVersion: 1,
    corpus: {
      router: corpus.router.path,
      skills: corpus.skills.map((skill) => ({
        path: skill.path,
        name: skill.name,
        description: skill.description,
        role: skill.role,
        triggers: [...skill.triggers],
        sources: [...skill.sources],
        license: skill.license,
        owns: [...skill.owns],
        body: skill.body,
      })),
      references: corpus.references.map((reference) => ({
        path: reference.path,
        title: reference.title,
        sources: [...reference.sources],
        license: reference.license,
        lastVerified: reference.lastVerified,
        body: reference.body,
      })),
      ownership: corpus.ownership.map((owner) => ({ topic: owner.topic, skill: owner.skill })),
    },
    registry: {
      sources: bundle.registry.sources.map((source) => ({
        id: source.id,
        title: source.title,
        package: source.package,
        kind: source.kind,
        url: source.url,
        repo: source.repo,
        license: source.license,
        paths: [...source.paths],
        refPolicy: source.refPolicy,
        trust: source.trust,
        ingest: source.ingest,
      })),
      lock: serializeLock(bundle.lock),
    },
    snapshot: {
      id: build.id,
      directoryName: snapshotDirectoryName(build.id),
      unitCount: build.unitCount,
      sourceCount: build.sourceCount,
      byteCount: build.byteCount,
      manifest: manifestText,
      units: verification.manifest.units.map((unit) => ({
        path: unit.path,
        kind: unit.kind,
        sha256: unit.sha256,
        bytes: unit.bytes,
        text: unit.text,
        sourceIds: [...unit.sourceIds],
        license: unit.license,
      })),
      sources: verification.manifest.sources.map((pin) => ({
        id: pin.id,
        version: pin.version,
        commit: pin.commit,
        retrievedAt: pin.retrievedAt,
        contentSha256: pin.contentSha256,
        snapshotPath: pin.snapshotPath,
        url: pin.url,
        license: pin.license,
      })),
    },
    verification: {
      id: verification.id,
      directoryName: verification.directoryName,
      unitCount: verification.unitCount,
      sourceCount: verification.sourceCount,
      byteCount: verification.byteCount,
    },
    index: {
      id: index.id,
      schema: index.schema,
      schemaVersion: index.schemaVersion,
      tokenizerVersion: index.tokenizerVersion,
      stats: index.stats,
      documents: index.documents.map((document) => ({
        documentId: document.documentId,
        chunkCount: document.chunkCount,
        tokenCount: document.tokenCount,
      })),
      serialized: serializedIndex,
    },
    queries,
    provenance,
  };
  return `${canonicalJson(artifact)}\n`;
}

/**
 * Golden projection: the artifact with the full serialized index replaced by
 * its SHA-256. The index ID already commits to every payload byte, so the
 * projection keeps the golden reviewable without losing coverage.
 */
export function goldenProjection(artifactText) {
  const artifact = JSON.parse(artifactText);
  const { serialized, ...index } = artifact.index;
  return {
    provenance: GOLDEN_PROVENANCE,
    corpus: artifact.corpus,
    registry: artifact.registry,
    snapshot: artifact.snapshot,
    verification: artifact.verification,
    index: { ...index, serializedSha256: sha256(serialized) },
    queries: artifact.queries,
    citations: artifact.provenance,
  };
}

/** Golden file text: pretty JSON plus a final LF. */
export function goldenText(artifactText) {
  return `${JSON.stringify(goldenProjection(artifactText), null, 2)}\n`;
}
