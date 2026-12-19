/**
 * `search`: rank the pinned snapshot for a query and optionally pack it.
 *
 * Contract (docs/public/API.md §4.3):
 *
 * - the query is every positional token joined with one space, so quoting is
 *   optional; it is parsed by the core MVP grammar (512 code points,
 *   `skill:`/`source:` filters);
 * - `--limit` is 1-50 (default 10), `--max-tokens` is 64-32000 and packs the
 *   limited hits, `--skill` and `--source` are ANDed with the query filters;
 * - ranking and packing are the core pipeline: this command only builds the
 *   index from the snapshot documents, maps provenance metadata and renders.
 *
 * One snapshot document is one chunk (ordinal 0) until the core exposes
 * heading-aware chunking, so `--max-tokens` operates on whole documents.
 */
import {
  PACK_LIMITS,
  RANKING_LIMITS,
  buildInvertedIndex,
  packHits,
  parseQuery,
  rankIndex,
  type PackResult,
} from "@nuxt-skills/core";
import { quoteForDisplay, type ParsedArgs } from "../args.js";
import { IntegrityError, UsageError } from "../exit-codes.js";
import {
  mapSnapshotError,
  openSnapshotContext,
  readDocumentText,
  requireFilter,
  type SnapshotContext,
  type SnapshotDocument,
  type SnapshotDocumentKind,
} from "./snapshot-context.js";

/** Smallest accepted `--max-tokens` (the core packer accepts 1). */
export const SEARCH_MIN_TOKENS = 64;

/**
 * Caller-assigned ranking priority: authored skills first, then references,
 * then raw upstream excerpts. Ranking never guesses this from an ID.
 */
export const SOURCE_PRIORITY: Readonly<Record<SnapshotDocumentKind, number>> = Object.freeze({
  skill: 200,
  reference: 100,
  source: 0,
});

/** CLI filters echoed in the result. */
export interface SearchFilters {
  readonly skill: string | null;
  readonly source: string | null;
}

/** One ranked hit with the provenance metadata of its document. */
export interface SearchHitRecord {
  readonly chunkId: string;
  readonly documentId: string;
  readonly ordinal: number;
  readonly score: number;
  readonly skill: string | null;
  readonly source: string | null;
  readonly sourcePriority: number;
  readonly sourceIds: readonly string[];
  readonly licence: string;
}

/** JSON payload of a successful `search`. */
export interface SearchData {
  readonly query: string;
  readonly filters: SearchFilters;
  readonly rankingVersion: string;
  readonly totalHits: number;
  readonly limit: number;
  readonly hits: readonly SearchHitRecord[];
  readonly pack: PackResult | null;
}

/** Rendered outcome of a successful `search`. */
export interface SearchOutcome {
  readonly data: SearchData;
  readonly snapshotId: string;
  readonly human: string;
}

const UNSIGNED_INTEGER = /^(?:0|[1-9][0-9]*)$/;

/** Validate `--limit`: positive integer, 1-50, default 10. */
export function parseSearchLimit(value: string | null): number {
  if (value === null) return RANKING_LIMITS.defaultLimit;
  if (!UNSIGNED_INTEGER.test(value)) {
    throw new UsageError(
      "USAGE_INVALID_LIMIT",
      `--limit must be an integer between 1 and ${RANKING_LIMITS.maxLimit}`,
    );
  }
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > RANKING_LIMITS.maxLimit) {
    throw new UsageError(
      "USAGE_INVALID_LIMIT",
      `--limit must be an integer between 1 and ${RANKING_LIMITS.maxLimit}`,
    );
  }
  return limit;
}

/** Validate `--max-tokens`: integer, 64-32000, absent means no packing. */
export function parseSearchMaxTokens(value: string | null): number | null {
  if (value === null) return null;
  if (!UNSIGNED_INTEGER.test(value)) {
    throw new UsageError(
      "USAGE_INVALID_MAX_TOKENS",
      `--max-tokens must be an integer between ${SEARCH_MIN_TOKENS} and ${PACK_LIMITS.maxTokens}`,
    );
  }
  const maxTokens = Number(value);
  if (
    !Number.isSafeInteger(maxTokens) ||
    maxTokens < SEARCH_MIN_TOKENS ||
    maxTokens > PACK_LIMITS.maxTokens
  ) {
    throw new UsageError(
      "USAGE_INVALID_MAX_TOKENS",
      `--max-tokens must be an integer between ${SEARCH_MIN_TOKENS} and ${PACK_LIMITS.maxTokens}`,
    );
  }
  return maxTokens;
}

function primarySource(document: SnapshotDocument): string | null {
  return document.sourceIds[0] ?? null;
}

/**
 * Ranking carries at most one source label per document. When `--source` is
 * given, every document attributed to it is labelled with it so the core
 * filter is exact (before scoring and limiting, with complete-index
 * statistics); otherwise the primary source is the label shown.
 */
function documentsMetadata(
  context: SnapshotContext,
  requiredSources: readonly string[],
): readonly { documentId: string; skill: string | null; source: string | null; sourcePriority: number }[] {
  if (requiredSources.length === 0) {
    return context.documents.map((document) => ({
      documentId: document.id,
      skill: document.skill,
      source: primarySource(document),
      sourcePriority: SOURCE_PRIORITY[document.kind],
    }));
  }
  const label = requiredSources[0] as string;
  // A document that does not cite every required source is left out of the
  // metadata; with the source filter below its default label (null) cannot
  // match, so it is excluded before scoring and limiting.
  return context.documents
    .filter((document) => requiredSources.every((source) => document.sourceIds.includes(source)))
    .map((document) => ({
      documentId: document.id,
      skill: document.skill,
      source: label,
      sourcePriority: SOURCE_PRIORITY[document.kind],
    }));
}

function requireHitLicence(document: SnapshotDocument): string {
  if (document.licence === null || document.licence.trim().length === 0) {
    throw new IntegrityError(
      "PROVENANCE_LICENCE_MISSING",
      `document ${quoteForDisplay(document.id)} has no licence`,
    );
  }
  return document.licence;
}

function renderLabels(values: readonly string[]): string {
  return values.length === 0 ? "-" : values.join(",");
}

function renderSearch(data: SearchData): string {
  const lines = [
    `query: ${data.query}`,
    `ranking: ${data.rankingVersion}  total: ${data.totalHits}  limit: ${data.limit}`,
  ];
  for (const [position, hit] of data.hits.entries()) {
    lines.push(
      `${position + 1}. ${hit.score.toFixed(6)}  ${hit.chunkId}  skill=${hit.skill ?? "-"}  sources=${renderLabels(hit.sourceIds)}  licence=${hit.licence}`,
    );
  }
  if (data.pack !== null) {
    const pack = data.pack;
    lines.push(
      `pack: ${pack.packVersion}  max=${pack.maxTokens}  used=${pack.usedTokens}  remaining=${pack.remainingTokens}  reason=${pack.reason}`,
    );
    for (const chunk of pack.packed) {
      lines.push(
        `packed: ${chunk.chunkId}  tokens=${chunk.totalTokens}  sources=${renderLabels(chunk.sourceIds)}  licence=${chunk.licence}`,
      );
      lines.push(chunk.text);
    }
  }
  return `${lines.join("\n")}\n`;
}

/** Run `search` for one parsed invocation. */
export function runSearchCommand(parsed: ParsedArgs): SearchOutcome {
  try {
    if (parsed.positionals.length < 2) {
      throw new UsageError("USAGE_QUERY_REQUIRED", "search requires a query");
    }
    const query = parsed.positionals.slice(1).join(" ");
    const limit = parseSearchLimit(parsed.options.limit);
    const maxTokens = parseSearchMaxTokens(parsed.options.maxTokens);
    const skill = requireFilter(parsed.options.skill, "skill");
    const source = requireFilter(parsed.options.source, "source");
    const parsedQuery = parseQuery(query);
    const requiredSources = [
      ...new Set(
        [parsedQuery.filters.source, source].filter(
          (value): value is string => value !== null,
        ),
      ),
    ];
    // The ranking layer carries one source label per document. The source
    // dimension is therefore resolved here for both the `source:` query
    // filter and the `--source` flag: documents must cite every required
    // source, and they are labelled with the first one for the core filter.
    // Skill filters stay in the core, which already ANDs them.
    const rankQuery =
      requiredSources.length === 0
        ? parsedQuery
        : Object.freeze({
            ...parsedQuery,
            filters: Object.freeze({ ...parsedQuery.filters, source: null }),
          });

    const context = openSnapshotContext(parsed);
    const contentByChunkId = new Map<string, { document: SnapshotDocument; text: string }>();
    const chunks: { documentId: string; chunkId: string; ordinal: number; text: string }[] = [];
    for (const document of context.documents) {
      const text = readDocumentText(context, document);
      const chunkId = `${document.id}#0`;
      contentByChunkId.set(chunkId, { document, text });
      chunks.push({ documentId: document.id, chunkId, ordinal: 0, text });
    }
    const index = buildInvertedIndex({ chunks });
    const ranked = rankIndex(index, rankQuery, {
      documents: documentsMetadata(context, requiredSources),
      skill,
      source: requiredSources[0] ?? null,
      limit,
    });

    const contentOf = (chunkId: string): { document: SnapshotDocument; text: string } => {
      const content = contentByChunkId.get(chunkId);
      if (content === undefined) {
        throw new IntegrityError(
          "SNAPSHOT_DOCUMENT_MISSING",
          `ranked chunk is not catalogued: ${quoteForDisplay(chunkId)}`,
        );
      }
      return content;
    };

    const hits: SearchHitRecord[] = ranked.hits.map((hit) => {
      const { document } = contentOf(hit.chunkId);
      return Object.freeze({
        chunkId: hit.chunkId,
        documentId: hit.documentId,
        ordinal: hit.ordinal,
        score: hit.score,
        skill: hit.skill,
        source: primarySource(document),
        sourcePriority: hit.sourcePriority,
        sourceIds: document.sourceIds,
        licence: requireHitLicence(document),
      });
    });

    let pack: PackResult | null = null;
    if (maxTokens !== null) {
      // The packer accepts exactly the core hit shape; the enriched
      // output records are rendered afterwards.
      const packed = packHits(ranked.hits, {
        maxTokens,
        contents: ranked.hits.map((hit) => {
          const { document, text } = contentOf(hit.chunkId);
          return {
            chunkId: hit.chunkId,
            text,
            sourceIds: document.sourceIds,
            licence: requireHitLicence(document),
          };
        }),
      });
      pack = Object.freeze({
        ...packed,
        packed: Object.freeze(
          packed.packed.map((chunk) => {
            const content = contentByChunkId.get(chunk.chunkId);
            return Object.freeze({
              ...chunk,
              source: content === undefined ? null : primarySource(content.document),
            });
          }),
        ),
      });
    }

    const data: SearchData = Object.freeze({
      query,
      filters: Object.freeze({ skill, source }),
      rankingVersion: ranked.rankingVersion,
      totalHits: ranked.totalHits,
      limit,
      hits: Object.freeze(hits),
      pack,
    });
    return Object.freeze({ data, snapshotId: context.snapshotId, human: renderSearch(data) });
  } catch (error) {
    throw mapSnapshotError(error);
  }
}
