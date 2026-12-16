/**
 * Public schema and version contract for the Nuxt Skills knowledge format.
 *
 * The package is the single source of truth for the schema version shared by
 * the CLI, the MCP server and any host adapter. Every consumer validates the
 * version it receives through this API before reading a document, so an
 * incompatible snapshot fails with a stable error code instead of being
 * interpreted with the wrong shape.
 */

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

// Content model: typed documents, stable errors and strict parsing/loading.
export * from "./types.js";
export * from "./errors.js";
export { CONTENT_LIMITS, loadCorpus, parseReference, parseSkill } from "./content.js";

// Source registry and lockfile: hashing, typed declarations, validation and
// integrity verification.
export * from "./hash.js";
export * from "./registry.js";

// Snapshot store: canonical JSON, confined filesystem access and
// content-addressed immutable snapshots.
export * from "./json.js";
export * from "./fs-safe.js";
export * from "./snapshot.js";

// Configuration resolution and project-local session pinning.
export * from "./config.js";
export * from "./session.js";

// Deterministic lexical retrieval: code-aware tokenization and the
// content-addressed inverted index.
export * from "./tokenizer.js";
export * from "./index-builder.js";

// Query parsing and versioned BM25 ranking over the index.
export * from "./query.js";
export * from "./ranking.js";

// Deterministic token-budget packing of ranked hits with provenance.
export * from "./pack.js";

// Provenance resolution and stable source citations.
export * from "./provenance.js";
