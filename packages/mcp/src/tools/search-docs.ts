/**
 * `search_docs`: rank the pinned snapshot for a query and optionally pack it.
 *
 * Contract (docs/public/API.md section 5.2):
 *
 * - `query` is required and parsed by the core MVP grammar (512 code points,
 *   `skill:`/`source:` filters); an empty query ranks nothing;
 * - `limit` is 1-50 (default 10), `maxTokens` is 64-32000 and packs the
 *   limited hits, `skill` and `source` are ANDed with the query filters;
 * - ranking and packing are the core pipeline; this tool builds the index
 *   from the pinned documents, attaches provenance to every hit and returns
 *   structured content plus a text summary.
 *
 * One snapshot document is one chunk (ordinal 0) until the core exposes
 * heading-aware chunking, so `maxTokens` operates on whole documents.
 */
import {
  buildInvertedIndex,
  isQueryError,
  packHits,
  parseQuery,
  rankIndex,
  readDocumentText,
  type PackResult,
  type PackedChunk,
  type ParsedQuery,
  type SnapshotDocument,
  type SnapshotDocumentKind,
} from "@nuxt-skills/core";
import type { JsonValue } from "../protocol.js";
import {
  READ_ONLY_ANNOTATIONS,
  TOOL_ERROR_CODES,
  TOOL_LIMITS,
  TOOL_PARAMS_ERROR_CODES,
  ToolInputError,
  guardTool,
  optionalInteger,
  optionalLabel,
  requireKnownFields,
  requireString,
  toolFailure,
  toolSuccess,
  type McpToolDefinition,
  type ToolArguments,
  type ToolCallResult,
  type ToolRuntime,
} from "./context.js";

/** Fields accepted by `search_docs`. */
export const SEARCH_DOCS_FIELDS = Object.freeze(["query", "limit", "maxTokens", "skill", "source"]);

/** Caller-assigned ranking priority: authored skills first, then references, then upstream excerpts. */
export const SEARCH_SOURCE_PRIORITY: Readonly<Record<SnapshotDocumentKind, number>> = Object.freeze({
  skill: 200,
  reference: 100,
  source: 0,
});

/** One packed chunk with its canonical source citations. */
export interface PackedSearchChunk extends PackedChunk {
  readonly citations: readonly string[];
}

/** Pack result enriched with citations; the core accounting fields are kept. */
export interface SearchPack extends Omit<PackResult, "packed"> {
  readonly packed: readonly PackedSearchChunk[];
}

function primarySource(document: SnapshotDocument): string | null {
  return document.sourceIds[0] ?? null;
}

function requireLicence(document: SnapshotDocument): string | null {
  const licence = document.licence;
  return licence === null || licence.trim().length === 0 ? null : licence;
}

/** Rank and pack one query over the pinned catalogue. */
function runSearch(args: ToolArguments, runtime: ToolRuntime): ToolCallResult {
  requireKnownFields(args, SEARCH_DOCS_FIELDS);
  const query = requireString(args, "query", {
    minLength: 0,
    maxLength: TOOL_LIMITS.maxQueryCodePoints,
    codePoints: true,
  });
  const limit =
    optionalInteger(args, "limit", { minimum: 1, maximum: TOOL_LIMITS.maxLimit }) ??
    TOOL_LIMITS.defaultLimit;
  const maxTokens = optionalInteger(args, "maxTokens", {
    minimum: TOOL_LIMITS.minPackTokens,
    maximum: TOOL_LIMITS.maxPackTokens,
  });
  const skillFlag = optionalLabel(args, "skill");
  const sourceFlag = optionalLabel(args, "source");

  let parsedQuery: ParsedQuery;
  try {
    parsedQuery = parseQuery(query);
  } catch (error) {
    if (isQueryError(error)) {
      throw new ToolInputError(TOOL_PARAMS_ERROR_CODES.TOOL_ARGUMENT_INVALID, error.code, "query");
    }
    throw error;
  }
  const requiredSources = [
    ...new Set(
      [parsedQuery.filters.source, sourceFlag].filter((value): value is string => value !== null),
    ),
  ];
  // Ranking carries one source label per document. The source dimension is
  // resolved here for both the query filter and the flag: documents must cite
  // every required source and are labelled with the first one for the core
  // filter. Skill filters stay in the core, which already ANDs them.
  const rankQuery: ParsedQuery =
    requiredSources.length === 0
      ? parsedQuery
      : Object.freeze({
          ...parsedQuery,
          filters: Object.freeze({ ...parsedQuery.filters, source: null }),
        });

  const session = runtime.session;
  if (!session.ok) {
    return toolFailure(session.error.code, session.error.message, session.error.details ?? {});
  }
  const context = session.context;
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
    documents:
      requiredSources.length === 0
        ? context.documents.map((document) => ({
            documentId: document.id,
            skill: document.skill,
            source: primarySource(document),
            sourcePriority: SEARCH_SOURCE_PRIORITY[document.kind],
          }))
        : context.documents
            .filter((document) =>
              requiredSources.every((source) => document.sourceIds.includes(source)),
            )
            .map((document) => ({
              documentId: document.id,
              skill: document.skill,
              source: requiredSources[0] as string,
              sourcePriority: SEARCH_SOURCE_PRIORITY[document.kind],
            })),
    skill: skillFlag,
    source: requiredSources[0] ?? null,
    limit,
  });

  const contentOf = (chunkId: string): { document: SnapshotDocument; text: string } => {
    const content = contentByChunkId.get(chunkId);
    if (content === undefined) {
      throw new Error(`ranked chunk is not catalogued: ${chunkId}`);
    }
    return content;
  };

  const hits: JsonValue[] = [];
  for (const hit of ranked.hits) {
    const { document } = contentOf(hit.chunkId);
    const licence = requireLicence(document);
    if (licence === null) {
      return toolFailure(
        TOOL_ERROR_CODES.PROVENANCE_LICENCE_MISSING,
        `document ${document.id} has no licence`,
        { id: document.id },
      );
    }
    hits.push(
      Object.freeze({
        chunkId: hit.chunkId,
        documentId: hit.documentId,
        ordinal: hit.ordinal,
        score: hit.score,
        skill: hit.skill,
        source: primarySource(document),
        sourcePriority: hit.sourcePriority,
        sourceIds: document.sourceIds,
        licence,
        citations: runtime.citations(document.sourceIds),
      }),
    );
  }

  let pack: SearchPack | null = null;
  if (maxTokens !== null) {
    const packed = packHits(ranked.hits, {
      maxTokens,
      contents: ranked.hits.map((hit) => {
        const { document, text } = contentOf(hit.chunkId);
        const licence = requireLicence(document);
        if (licence === null) throw new Error(`document ${document.id} has no licence`);
        return { chunkId: hit.chunkId, text, sourceIds: document.sourceIds, licence };
      }),
    });
    pack = Object.freeze({
      ...packed,
      packed: Object.freeze(
        packed.packed.map((chunk) =>
          Object.freeze({ ...chunk, citations: runtime.citations(chunk.sourceIds) }),
        ),
      ),
    });
  }

  const structured = Object.freeze({
    snapshotId: context.snapshotId,
    query,
    filters: Object.freeze({ skill: skillFlag, source: sourceFlag }),
    rankingVersion: ranked.rankingVersion,
    limit,
    maxTokens,
    totalHits: ranked.totalHits,
    hits: Object.freeze(hits),
    pack: pack as unknown as JsonValue,
  });
  const lines = [
    `query: ${query}`,
    `ranking: ${ranked.rankingVersion}  total: ${ranked.totalHits}  limit: ${limit}`,
  ];
  for (const [position, hit] of ranked.hits.entries()) {
    const sourceIds = contentByChunkId.get(hit.chunkId)?.document.sourceIds ?? [];
    lines.push(
      `${position + 1}. ${hit.score.toFixed(6)}  ${hit.chunkId}  sources=${sourceIds.length === 0 ? "-" : sourceIds.join(",")}`,
    );
  }
  if (pack !== null) {
    lines.push(
      `pack: ${pack.packVersion}  max=${pack.maxTokens}  used=${pack.usedTokens}  remaining=${pack.remainingTokens}  reason=${pack.reason}`,
    );
  }
  return toolSuccess(structured, lines.join("\n"));
}

/** The `search_docs` tool definition. */
export const searchDocsTool: McpToolDefinition = Object.freeze({
  name: "search_docs",
  title: "Search the pinned snapshot",
  description:
    "Rank the documents of the session-pinned snapshot for a query (MVP grammar with optional skill:/source: filters) and return ranked hits with provenance. When maxTokens is given, the limited hits are packed into that token budget without truncation.",
  inputSchema: Object.freeze({
    type: "object",
    properties: Object.freeze({
      query: Object.freeze({
        type: "string",
        maxLength: TOOL_LIMITS.maxQueryCodePoints,
        description: "Query text in the MVP grammar (skill: and source: filters allowed).",
      }),
      limit: Object.freeze({
        type: "integer",
        minimum: 1,
        maximum: TOOL_LIMITS.maxLimit,
        default: TOOL_LIMITS.defaultLimit,
        description: "Maximum ranked hits (1-50, default 10).",
      }),
      maxTokens: Object.freeze({
        type: "integer",
        minimum: TOOL_LIMITS.minPackTokens,
        maximum: TOOL_LIMITS.maxPackTokens,
        description: "Pack the limited hits into this token budget (64-32000).",
      }),
      skill: Object.freeze({
        type: "string",
        minLength: 1,
        maxLength: TOOL_LIMITS.maxFilterLength,
        description: "Additional skill filter, ANDed with the query.",
      }),
      source: Object.freeze({
        type: "string",
        minLength: 1,
        maxLength: TOOL_LIMITS.maxFilterLength,
        description: "Additional source filter, ANDed with the query.",
      }),
    }),
    required: Object.freeze(["query"]),
    additionalProperties: false,
  }),
  annotations: READ_ONLY_ANNOTATIONS,
  call(args: ToolArguments, runtime: ToolRuntime): ToolCallResult {
    return guardTool(() => runSearch(args, runtime));
  },
});
