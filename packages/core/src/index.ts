/**
 * Public schema and version contract for the Nuxt Skills knowledge format.
 *
 * The package is the single source of truth for the schema version shared by
 * the CLI, the MCP server and any host adapter. Every consumer validates the
 * version it receives through this API before reading a document, so an
 * incompatible snapshot fails with a stable error code instead of being
 * interpreted with the wrong shape.
 *
 * This file is the only public entry point of `@nuxt-skills/core`. It
 * re-exports an explicit, frozen list of names from the internal modules; no
 * module is exported wholesale and no subpath is importable. The machine
 * readable contract is `api/public-api.json` (checked in, versioned with
 * SemVer) and `test/public-api.test.mjs` fails when the built package, the
 * contract and the version history disagree. Add, remove or change an export
 * only through the process documented in `API-CHANGELOG.md` and
 * `docs/public/API.md`.
 */

// @public-api-group schema
/** Stable name of the knowledge schema family. */
export const SCHEMA_NAME = "nuxt-skills" as const;

/** Schema version understood by this build. Bump only with a migration. */
export const SCHEMA_VERSION = 1 as const;

/** Literal type of the supported schema version. */
export type SchemaVersion = typeof SCHEMA_VERSION;

/** Machine-readable descriptor published with every compatible artifact. */
export interface SchemaDescriptor {
  readonly name: typeof SCHEMA_NAME;
  readonly version: SchemaVersion;
}

/** The descriptor for the schema version supported by this build. */
export const SCHEMA: SchemaDescriptor = Object.freeze({
  name: SCHEMA_NAME,
  version: SCHEMA_VERSION,
});

/** Error raised when a caller supplies a schema version this build cannot read. */
export class UnsupportedSchemaVersionError extends Error {
  readonly code = "UNSUPPORTED_SCHEMA_VERSION" as const;
  readonly received: unknown;

  constructor(received: unknown) {
    super(`Unsupported schema version: ${String(received)} (supported: ${SCHEMA_VERSION})`);
    this.name = "UnsupportedSchemaVersionError";
    this.received = received;
  }
}

/** Narrow an unknown value to the supported schema version. */
export function isSupportedSchemaVersion(value: unknown): value is SchemaVersion {
  return value === SCHEMA_VERSION;
}

/** Throw a typed error unless the value is the supported schema version. */
export function assertSupportedSchemaVersion(value: unknown): asserts value is SchemaVersion {
  if (!isSupportedSchemaVersion(value)) {
    throw new UnsupportedSchemaVersionError(value);
  }
}

function assertSchemaVersionNumber(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(
      `Schema version must be a non-negative safe integer, received: ${String(value)}`,
    );
  }
}

/**
 * Total order used when sorting or upgrading schema versions.
 *
 * Both operands must be non-negative safe integers. `NaN`, infinities,
 * fractions and negative values are rejected with a `TypeError` so an invalid
 * version can never compare equal to a valid one.
 */
export function compareSchemaVersions(left: number, right: number): -1 | 0 | 1 {
  assertSchemaVersionNumber(left);
  assertSchemaVersionNumber(right);
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

// ---------------------------------------------------------------------------
// Content model domain types: skills, references, corpus ownership and limits.
// ---------------------------------------------------------------------------
// @public-api-group content-types
export type {
  ContentDocument,
  ContentLimits,
  Corpus,
  Reference,
  Skill,
  SkillRole,
  TopicOwner,
} from "./types.js";

// ---------------------------------------------------------------------------
// Content error taxonomy: stable codes, typed error and narrowing helper.
// ---------------------------------------------------------------------------
// @public-api-group content-errors
export {
  CONTENT_ERROR_CODES,
  ContentError,
  isContentError,
} from "./errors.js";
export type {
  ContentErrorCode,
  ContentErrorContext,
  ContentErrorDetailValue,
  ContentErrorDetails,
} from "./errors.js";

// ---------------------------------------------------------------------------
// Content parsing and confined corpus loading.
// ---------------------------------------------------------------------------
// @public-api-group content
export {
  CONTENT_LIMITS,
  loadCorpus,
  parseReference,
  parseSkill,
} from "./content.js";

// ---------------------------------------------------------------------------
// SHA-256 hashing and text-normalization primitives.
// ---------------------------------------------------------------------------
// @public-api-group hash
export {
  SHA256_HEX_PATTERN,
  decodeTextBytes,
  hashContent,
  isSha256Hex,
  isTextBytes,
  normalizeText,
  sha256,
  sha256Text,
} from "./hash.js";
export type {
  ContentHash,
} from "./hash.js";

// ---------------------------------------------------------------------------
// Source registry, lockfile, licence policy and locked-content verification.
// ---------------------------------------------------------------------------
// @public-api-group registry
export {
  INGEST_MODES,
  REF_POLICIES,
  REGISTRY_ERROR_CODES,
  REGISTRY_LIMITS,
  RegistryError,
  SOURCE_KINDS,
  TRUST_LEVELS,
  aggregateContentSha256,
  classifyLicense,
  getSource,
  isRegistryError,
  loadLockfileFile,
  loadRegistryFile,
  loadSourceRegistry,
  parseLockfile,
  parseRegistry,
  resolveCorpusSources,
  serializeLock,
  verifyLockedContent,
} from "./registry.js";
export type {
  IngestMode,
  LicenseClassification,
  LockEntry,
  LockVerification,
  LockedFile,
  RefPolicy,
  RegistryErrorCode,
  RegistryErrorContext,
  RegistryErrorDetailValue,
  RegistryErrorDetails,
  RegistryLimits,
  SourceDeclaration,
  SourceKind,
  SourceLock,
  SourceRegistry,
  SourceRegistryBundle,
  TrustLevel,
  VerifiedSource,
} from "./registry.js";

// ---------------------------------------------------------------------------
// Canonical JSON serialization and strict JSON parsing.
// ---------------------------------------------------------------------------
// @public-api-group json
export {
  JSON_ERROR_CODES,
  JSON_LIMITS,
  JsonError,
  canonicalJson,
  compareJsonKeys,
  isJsonError,
  parseJsonStrict,
} from "./json.js";
export type {
  JsonArray,
  JsonErrorCode,
  JsonObject,
  JsonOptions,
  JsonPrimitive,
  JsonValue,
  ParseJsonOptions,
} from "./json.js";

// ---------------------------------------------------------------------------
// Confined filesystem access, durable writes and path safety.
// ---------------------------------------------------------------------------
// @public-api-group fs-safe
export {
  FS_SAFE_ERROR_CODES,
  FS_SAFE_LIMITS,
  FsSafeError,
  SAFE_HIDDEN_PATH_SEGMENT_PATTERN,
  SAFE_PATH_SEGMENT_PATTERN,
  assertPosixRelativePath,
  createPrivateDirectory,
  displaySafePath,
  ensureDirectory,
  fsyncDirectory,
  hasControlCharacter,
  inspectConfinedPath,
  isFsSafeError,
  listDirectorySorted,
  readFileNoFollow,
  realpathRoot,
  removeTreeNoFollow,
  renameDirectoryNoReplace,
  resolveConfined,
  writeFileExclusive,
} from "./fs-safe.js";
export type {
  ConfinedEntryKind,
  FsSafeErrorCode,
  FsSafeErrorDetails,
  RelativePathOptions,
} from "./fs-safe.js";

// ---------------------------------------------------------------------------
// Immutable content-addressed snapshot store.
// ---------------------------------------------------------------------------
// @public-api-group snapshot
export {
  SNAPSHOT_CONTENT_DIR,
  SNAPSHOT_ERROR_CODES,
  SNAPSHOT_ID_PATTERN,
  SNAPSHOT_ID_PREFIX,
  SNAPSHOT_LIMITS,
  SNAPSHOT_LOCK_UNIT,
  SNAPSHOT_MANIFEST_FILE,
  SNAPSHOT_META_FILE,
  SNAPSHOT_REGISTRY_UNIT,
  SNAPSHOT_SCHEMA_NAME,
  SNAPSHOT_SCHEMA_VERSION,
  SNAPSHOT_SOURCES_DIR,
  SNAPSHOT_STAGING_DIR,
  SNAPSHOT_UNIT_KINDS,
  SnapshotError,
  buildSnapshot,
  commitSnapshot,
  createSnapshotManifest,
  createSnapshotMeta,
  discardStagedSnapshot,
  isSnapshotError,
  listSnapshots,
  parseSnapshotManifest,
  readSnapshotManifest,
  resolveSnapshotDirectory,
  serializeSnapshotManifest,
  snapshotDirectoryName,
  snapshotId,
  snapshotIdFromDirectoryName,
  stageSnapshot,
  validateSnapshotManifest,
  verifySnapshot,
} from "./snapshot.js";
export type {
  BuildSnapshotOptions,
  SnapshotBuildResult,
  SnapshotCommitResult,
  SnapshotErrorCode,
  SnapshotErrorContext,
  SnapshotErrorDetailValue,
  SnapshotErrorDetails,
  SnapshotManifest,
  SnapshotManifestInput,
  SnapshotMeta,
  SnapshotMetaInput,
  SnapshotSourcePin,
  SnapshotSourcePinInput,
  SnapshotUnit,
  SnapshotUnitInput,
  SnapshotUnitKind,
  SnapshotVerification,
  StageSnapshotOptions,
  StagedSnapshot,
  StoredSnapshot,
  VerifySnapshotOptions,
} from "./snapshot.js";

// ---------------------------------------------------------------------------
// Configuration resolution and storage-identity hashing.
// ---------------------------------------------------------------------------
// @public-api-group config
export {
  CONFIG_ERROR_CODES,
  CONFIG_EXIT_CODE,
  CONFIG_LIMITS,
  CONFIG_SCHEMA_VERSION,
  ConfigError,
  DEFAULT_HOME_DIRECTORY,
  DEFAULT_SNAPSHOT_STORE,
  PROJECT_CONFIG_FILE,
  SESSION_DIRECTORY_NAME,
  SESSION_FILE_NAME,
  SESSION_RELATIVE_PATH,
  USER_CONFIG_FILE,
  configHash,
  isConfigError,
  parseConfigToml,
  resolveConfig,
  serializeConfig,
  toPosixPath,
} from "./config.js";
export type {
  ConfigErrorCode,
  ConfigErrorContext,
  ConfigErrorDetailValue,
  ConfigErrorDetails,
  ConfigFileValues,
  ConfigHashInput,
  ConfigOrigins,
  ConfigOverrides,
  ConfigSource,
  ResolveConfigOptions,
  ResolvedConfig,
} from "./config.js";

// ---------------------------------------------------------------------------
// Project-local session pinning and atomic activation.
// ---------------------------------------------------------------------------
// @public-api-group session
export {
  DEFAULT_TOOL_VERSION,
  SESSION_ERROR_CODES,
  SESSION_ERROR_EXIT_CODES,
  SESSION_EXIT_CODES,
  SESSION_LIMITS,
  SESSION_SCHEMA_VERSION,
  SessionError,
  activateSession,
  createSession,
  isSessionError,
  loadSession,
  serializeSession,
  sessionExitCode,
} from "./session.js";
export type {
  ActivateSessionResult,
  CreateSessionOptions,
  Session,
  SessionErrorCode,
  SessionErrorContext,
  SessionErrorDetailValue,
  SessionErrorDetails,
  SessionExitCode,
} from "./session.js";

// ---------------------------------------------------------------------------
// Deterministic code-aware tokenization.
// ---------------------------------------------------------------------------
// @public-api-group tokenizer
export {
  ENGLISH_STOPWORDS,
  TOKENIZER_ERROR_CODES,
  TOKENIZER_LIMITS,
  TOKENIZER_VERSION,
  TokenizerError,
  isStopword,
  isTokenizerError,
  tokenize,
} from "./tokenizer.js";
export type {
  Token,
  TokenKind,
  TokenizeMode,
  TokenizeOptions,
  TokenizerErrorCode,
  TokenizerErrorDetails,
} from "./tokenizer.js";

// ---------------------------------------------------------------------------
// Content-addressed inverted index.
// ---------------------------------------------------------------------------
// @public-api-group index
export {
  INDEX_ERROR_CODES,
  INDEX_LIMITS,
  INDEX_SCHEMA,
  INDEX_SCHEMA_VERSION,
  IndexError,
  buildInvertedIndex,
  indexId,
  indexPayload,
  isIndexError,
  lookupTerm,
  lookupText,
  parseIndex,
  reconstructIndex,
  serializeIndex,
  verifyIndex,
} from "./index-builder.js";
export type {
  BuildIndexOptions,
  IndexChunkInput,
  IndexErrorCode,
  IndexErrorContext,
  IndexErrorDetailValue,
  IndexErrorDetails,
  IndexPayload,
  IndexPosting,
  IndexStats,
  IndexTerm,
  IndexVerification,
  IndexedChunk,
  IndexedDocument,
  InvertedIndex,
  TermLookup,
} from "./index-builder.js";

// ---------------------------------------------------------------------------
// Strict MVP query parsing.
// ---------------------------------------------------------------------------
// @public-api-group query
export {
  QUERY_ERROR_CODES,
  QUERY_ERROR_EXIT_CODES,
  QUERY_LIMITS,
  QueryError,
  isQueryError,
  parseQuery,
  queryExitCode,
} from "./query.js";
export type {
  ParsedQuery,
  QueryErrorCode,
  QueryErrorContext,
  QueryErrorDetailValue,
  QueryErrorDetails,
  QueryFilters,
} from "./query.js";

// ---------------------------------------------------------------------------
// Versioned BM25 ranking over the index.
// ---------------------------------------------------------------------------
// @public-api-group ranking
export {
  BM25_B,
  BM25_K1,
  RANKING_ERROR_CODES,
  RANKING_LIMITS,
  RANKING_VERSION,
  RankingError,
  isRankingError,
  rankIndex,
  roundScore,
} from "./ranking.js";
export type {
  QueryHit,
  QueryResult,
  RankOptions,
  RankingDocument,
  RankingErrorCode,
  RankingErrorContext,
  RankingErrorDetailValue,
  RankingErrorDetails,
} from "./ranking.js";

// ---------------------------------------------------------------------------
// Deterministic token-budget packing with provenance.
// ---------------------------------------------------------------------------
// @public-api-group pack
export {
  PACK_ERROR_CODES,
  PACK_LIMITS,
  PACK_POLICY,
  PACK_SEPARATOR_TOKENS,
  PACK_VERSION,
  PackError,
  isPackError,
  packHits,
} from "./pack.js";
export type {
  PackContent,
  PackErrorCode,
  PackErrorContext,
  PackErrorDetailValue,
  PackErrorDetails,
  PackOptions,
  PackOverhead,
  PackReason,
  PackResult,
  PackSkipReason,
  PackSkipped,
  PackedChunk,
} from "./pack.js";

// ---------------------------------------------------------------------------
// Source provenance resolution and stable citations.
// ---------------------------------------------------------------------------
// @public-api-group provenance
export {
  PROVENANCE_CITATION_FIELDS,
  PROVENANCE_CITATION_VERSION,
  PROVENANCE_ERROR_CODES,
  PROVENANCE_ERROR_EXIT_CODES,
  PROVENANCE_EXIT_CODES,
  PROVENANCE_LIMITS,
  PROVENANCE_RECORD_FIELDS,
  ProvenanceError,
  formatCitedContent,
  formatSourceCitation,
  isProvenanceError,
  parseSourceCitation,
  provenanceExitCode,
  resolveSource,
  serializeSourceProvenance,
} from "./provenance.js";
export type {
  CitedContent,
  ProvenanceErrorCode,
  ProvenanceErrorContext,
  ProvenanceErrorDetailValue,
  ProvenanceErrorDetails,
  ProvenanceExitCode,
  ProvenanceInput,
  ProvenancePin,
  SourceProvenance,
} from "./provenance.js";

// ---------------------------------------------------------------------------
// Session-pinned snapshot context shared by the CLI and the MCP server.
// ---------------------------------------------------------------------------
// @public-api-group snapshot-context
export {
  SNAPSHOT_CONTEXT_ERROR_CODES,
  SNAPSHOT_DOCUMENT_ID_MAX_LENGTH,
  SnapshotContextError,
  catalogueSnapshot,
  documentIdOf,
  isSnapshotContextError,
  loadSnapshotRegistry,
  openPinnedSnapshot,
  openSnapshotContext,
  parseSnapshotDocumentId,
  readDocumentText,
  readUnitText,
} from "./snapshot-context.js";
export type {
  OpenSnapshotOptions,
  ParsedSnapshotDocumentId,
  PinnedSnapshot,
  SnapshotCatalogue,
  SnapshotContext,
  SnapshotContextErrorCode,
  SnapshotContextErrorContext,
  SnapshotContextErrorDetailValue,
  SnapshotContextErrorDetails,
  SnapshotDocument,
  SnapshotDocumentKind,
} from "./snapshot-context.js";

// ---------------------------------------------------------------------------
// Shared retrieval pipeline: one chunk per document, product metadata and BM25
// ranking used by the CLI, the MCP server, the evaluation harness and the
// benchmark.
// ---------------------------------------------------------------------------
// @public-api-group retrieval
export {
  RETRIEVAL_SOURCE_PRIORITY,
  indexDocuments,
  searchDocuments,
} from "./retrieval.js";
export type {
  DocumentIndex,
  DocumentSearchOptions,
  DocumentSearchResult,
  IndexDocumentsOptions,
  IndexedDocumentContent,
} from "./retrieval.js";

// ---------------------------------------------------------------------------
// Local-first observability: structured logs, metrics, spans and redaction.
// ---------------------------------------------------------------------------
// @public-api-group observability
export {
  LOG_EVENT_CATALOG,
  LOG_LEVELS,
  METRIC_CATALOG,
  OBSERVABILITY_ERROR_CODES,
  OBSERVABILITY_LIMITS,
  OBSERVABILITY_SCHEMA_VERSION,
  OBSERVABILITY_SIGNALS,
  REDACTION_MARKER,
  SECRET_ENV_NAME_PATTERN,
  SECRET_KEY_PATTERN,
  SPAN_CATALOG,
  ObservabilityError,
  collectSecretEnvValues,
  createFileSink,
  createLogLineSink,
  createMemorySink,
  createObservability,
  isObservabilityError,
  redactAttributes,
  redactText,
  serializeLogRecord,
  validateLogRecord,
  validateMetricRecord,
  validateSpanRecord,
} from "./observability.js";
export type {
  AttributeValue,
  Attributes,
  FileSink,
  FileSinkOptions,
  LogContext,
  LogEventDefinition,
  LogLevel,
  LogRecord,
  MemorySink,
  MetricDefinition,
  MetricRecord,
  MetricType,
  Observability,
  ObservabilityErrorCode,
  ObservabilityErrorDetails,
  ObservabilityOptions,
  ObservabilitySignal,
  ObservabilitySink,
  RedactionOptions,
  SpanDefinition,
  SpanHandle,
  SpanRecord,
  StartSpanOptions,
} from "./observability.js";
