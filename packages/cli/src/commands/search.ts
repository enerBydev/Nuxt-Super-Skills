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
 * - ranking and packing are the core pipeline: this command opens the pinned
 *   snapshot, indexes its documents with the shared retrieval pipeline, maps
 *   provenance metadata and renders.
 *
 * The shared pipeline indexes one snapshot document as one chunk (ordinal 0),
 * exactly like the MCP server and the evaluation harness, so `--max-tokens`
 * operates on whole documents.
 */
import {
  PACK_LIMITS,
  RANKING_LIMITS,
  indexDocuments,
  packHits,
  parseQuery,
  searchDocuments,
  type PackResult,
} from "@nuxt-skills/core";
import { quoteForDisplay, type ParsedArgs } from "../args.js";
import { IntegrityError, UsageError } from "../exit-codes.js";
import {
  mapSnapshotError,
  openSnapshotContext,
  readDocumentText,
  requireFilter,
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
    // The ranking layer carries one source label per document. The source
    // dimension is resolved by the shared retrieval pipeline for both the
    // `source:` query filter and the `--source` flag: documents must cite
    // every required source, and they are labelled with the first one for the
    // core filter. Skill filters stay in the core, which already ANDs them.
    const context = openSnapshotContext(parsed);
    const index = indexDocuments({
      documents: context.documents,
      readText: (document) => readDocumentText(context, document),
    });
    const { ranked } = searchDocuments(index, {
      query: parsedQuery,
      skill,
      source,
      limit,
    });

    const contentOf = (chunkId: string): { document: SnapshotDocument; text: string } => {
      const content = index.contentsByChunkId.get(chunkId);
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
            const content = index.contentsByChunkId.get(chunk.chunkId);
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
