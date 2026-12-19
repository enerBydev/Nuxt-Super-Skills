/**
 * Shared retrieval pipeline: the chunking, document metadata and ranking
 * used by the CLI, the MCP server, the evaluation harness and the benchmark.
 *
 * The product indexes one chunk per snapshot document (ordinal 0, chunk ID
 * `<documentId>#0`): `search` and `search_docs` answer with whole documents,
 * so the harness that measures them must index the same unit. Keeping the
 * pipeline here makes a divergence between the shipped search and its
 * measurement a single import instead of a silent metric drift.
 *
 * ## Determinism
 *
 * Documents are processed in the order given (the snapshot catalogue is
 * already sorted by ID), chunks are validated and sorted by
 * `buildInvertedIndex`, and the ranking metadata is sorted by document ID.
 * No clock, locale, environment variable or random source is read.
 */
import { buildInvertedIndex } from "./index-builder.js";
import type { IndexChunkInput, InvertedIndex } from "./index-builder.js";
import { parseQuery } from "./query.js";
import type { ParsedQuery } from "./query.js";
import { rankIndex } from "./ranking.js";
import type { QueryResult, RankingDocument } from "./ranking.js";
import type { SnapshotDocument, SnapshotDocumentKind } from "./snapshot-context.js";

/** Caller-assigned ranking priority: authored skills first, then references, then upstream excerpts. */
export const RETRIEVAL_SOURCE_PRIORITY: Readonly<Record<SnapshotDocumentKind, number>> = Object.freeze({
  skill: 200,
  reference: 100,
  source: 0,
});

/** One indexed document's chunk content, keyed by chunk ID in the index. */
export interface IndexedDocumentContent {
  readonly chunkId: string;
  readonly document: SnapshotDocument;
  readonly text: string;
}

/** A snapshot catalogue indexed for retrieval: chunks, index, contents and metadata. */
export interface DocumentIndex {
  /** The index input: one chunk per document, in catalogue order. */
  readonly chunks: readonly IndexChunkInput[];
  readonly index: InvertedIndex;
  /** Chunk content by chunk ID; every index chunk has exactly one entry. */
  readonly contentsByChunkId: ReadonlyMap<string, IndexedDocumentContent>;
  /** Ranking metadata, one entry per document, sorted by document ID. */
  readonly documents: readonly RankingDocument[];
  /** The catalogued documents by ID, for source-aware filtering. */
  readonly documentsById: ReadonlyMap<string, SnapshotDocument>;
}

/** Options for `indexDocuments`. */
export interface IndexDocumentsOptions {
  /** Retrievable documents, normally the catalogue of one snapshot. */
  readonly documents: readonly SnapshotDocument[];
  /** Read one document's exact text; the snapshot reader re-checks its hash. */
  readonly readText: (document: SnapshotDocument) => string;
}

/** Options for `searchDocuments`. */
export interface DocumentSearchOptions {
  /** Query text or an already parsed query. */
  readonly query: ParsedQuery | string;
  /** Additional skill filter, ANDed with the query's `skill:` filter. */
  readonly skill?: string | null;
  /** Additional source filter, ANDed with the query's `source:` filter. */
  readonly source?: string | null;
  /** Maximum hits, 1-50; defaults to 10. */
  readonly limit?: number;
}

/** One ranked query over a `DocumentIndex`. */
export interface DocumentSearchResult {
  /** The parsed query as given by the caller. */
  readonly query: ParsedQuery;
  /** The query actually ranked: the source filter is resolved into metadata. */
  readonly rankQuery: ParsedQuery;
  /** Distinct source filters (query + option), in first-seen order. */
  readonly requiredSources: readonly string[];
  readonly ranked: QueryResult;
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * Index one snapshot catalogue with the product's chunking: exactly one
 * chunk per document (ordinal 0, ID `<documentId>#0`).
 */
export function indexDocuments(options: IndexDocumentsOptions): DocumentIndex {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new TypeError("indexDocuments options must be an object");
  }
  const { documents, readText } = options;
  if (!Array.isArray(documents)) throw new TypeError("indexDocuments documents must be an array");
  if (typeof readText !== "function") throw new TypeError("indexDocuments readText must be a function");

  const chunks: IndexChunkInput[] = [];
  const contentsByChunkId = new Map<string, IndexedDocumentContent>();
  const documentsById = new Map<string, SnapshotDocument>();
  const metadata: RankingDocument[] = [];
  for (const document of documents as readonly SnapshotDocument[]) {
    if (typeof document?.id !== "string" || document.id.length === 0) {
      throw new TypeError("indexDocuments documents must have a non-empty id");
    }
    const text = readText(document);
    if (typeof text !== "string") {
      throw new TypeError("indexDocuments readText must return a string for " + document.id);
    }
    const chunkId = document.id + "#0";
    chunks.push({ documentId: document.id, chunkId, ordinal: 0, text });
    contentsByChunkId.set(chunkId, Object.freeze({ chunkId, document, text }));
    documentsById.set(document.id, document);
    metadata.push(
      Object.freeze({
        documentId: document.id,
        skill: document.skill,
        source: document.sourceIds[0] ?? null,
        sourcePriority: RETRIEVAL_SOURCE_PRIORITY[document.kind],
      }),
    );
  }
  metadata.sort((left, right) => compareStrings(left.documentId, right.documentId));
  return Object.freeze({
    chunks: Object.freeze(chunks),
    index: buildInvertedIndex({ chunks }),
    contentsByChunkId,
    documents: Object.freeze(metadata),
    documentsById,
  });
}

/**
 * Rank one query over a `DocumentIndex` exactly like the CLI and the MCP
 * server: the source dimension is resolved into metadata (documents must cite
 * every required source and are labelled with the first one), skill filters
 * stay in the core, and the index statistics are always the complete index.
 */
export function searchDocuments(index: DocumentIndex, options: DocumentSearchOptions): DocumentSearchResult {
  if (typeof index !== "object" || index === null || Array.isArray(index)) {
    throw new TypeError("searchDocuments index must be a DocumentIndex");
  }
  if (!Array.isArray(index.documents) || index.index === undefined || !(index.documentsById instanceof Map)) {
    throw new TypeError("searchDocuments index must be a DocumentIndex");
  }
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new TypeError("searchDocuments options must be an object");
  }
  const query = typeof options.query === "string" ? parseQuery(options.query) : options.query;
  if (typeof query !== "object" || query === null || !Array.isArray(query.terms) || typeof query.filters !== "object") {
    throw new TypeError("searchDocuments query must be a string or a parsed query");
  }
  const skill = options.skill ?? null;
  const source = options.source ?? null;
  const requiredSources = [
    ...new Set([query.filters.source, source].filter((value): value is string => value !== null)),
  ];
  const rankQuery: ParsedQuery =
    requiredSources.length === 0
      ? query
      : Object.freeze({
          ...query,
          filters: Object.freeze({ ...query.filters, source: null }),
        });
  let documents: readonly RankingDocument[] = index.documents;
  if (requiredSources.length > 0) {
    const label = requiredSources[0] as string;
    documents = index.documents
      .filter((entry) => {
        const document = index.documentsById.get(entry.documentId);
        return document !== undefined && requiredSources.every((wanted) => document.sourceIds.includes(wanted));
      })
      .map((entry) =>
        Object.freeze({
          documentId: entry.documentId,
          skill: entry.skill ?? null,
          source: label,
          sourcePriority: entry.sourcePriority ?? 0,
        }),
      );
  }
  const ranked = rankIndex(index.index, rankQuery, {
    documents,
    skill,
    source: requiredSources[0] ?? null,
    ...(options.limit === undefined ? {} : { limit: options.limit }),
  });
  return Object.freeze({ query, rankQuery, requiredSources: Object.freeze(requiredSources), ranked });
}
