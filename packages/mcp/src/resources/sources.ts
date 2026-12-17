/**
 * `nuxt-skills://sources/<id>` and `nuxt-skills://snapshots/<id>` resources
 * (docs/public/API.md §5.3).
 *
 * - A source resource is the provenance record of one declared and pinned
 *   source (the canonical eight fields), its one-line citation and the
 *   manifest units attributed to it (path, kind, bytes, hash and text flag,
 *   sorted by path): the locked units are described by the snapshot's own
 *   registry and manifest pins, never by the network or the host.
 * - A snapshot resource is the canonical manifest of the pinned snapshot.
 *   `<id>` must be exactly the session's snapshot ID; any other ID names no
 *   available resource.
 *
 * Both are JSON text. Their size is bounded like every other resource and a
 * larger one is an error, never a truncated document.
 */
import {
  isProvenanceError,
  serializeSnapshotManifest,
  sha256Text,
} from "@nuxt-skills/core";
import type { SnapshotContext, SourceProvenance } from "@nuxt-skills/core";
import type { JsonValue } from "../protocol.js";
import type { ToolRuntime } from "../tools/context.js";
import {
  RESOURCE_ERROR_CODES,
  RESOURCE_MIME_TYPES,
  ResourceError,
  assertResourceSize,
  compareStrings,
  type ParsedResourceUri,
  type ResourceContent,
  type ResourceLimits,
  provenanceFailure,
  requireResourceContext,
  resourceCitations,
  resourceContent,
  resourceNotFound,
} from "./context.js";

function sourceUnits(context: SnapshotContext, sourceId: string): JsonValue[] {
  return context.manifest.units
    .filter((unit) => unit.sourceIds.includes(sourceId))
    .sort((left, right) => compareStrings(left.path, right.path))
    .map((unit) =>
      Object.freeze({
        path: unit.path,
        kind: unit.kind,
        bytes: unit.bytes,
        sha256: unit.sha256,
        text: unit.text,
      }),
    );
}

/** Resolve one source provenance resource. */
export function resolveSourceResource(
  parsed: ParsedResourceUri,
  runtime: ToolRuntime,
  limits: ResourceLimits,
): ResourceContent {
  const context = requireResourceContext(runtime, parsed.raw);
  let provenance: SourceProvenance;
  try {
    provenance = runtime.provenance(parsed.path);
  } catch (error) {
    if (isProvenanceError(error) && error.code === "PROVENANCE_SOURCE_UNKNOWN") {
      throw resourceNotFound(parsed.raw, `unknown source ${JSON.stringify(parsed.path)}`);
    }
    // Any other provenance, snapshot-context or filesystem failure (for
    // example a registry unit changed after startup) is the documented
    // RESOURCE_READ_FAILED with its cause, never a bare INTERNAL_ERROR.
    throw provenanceFailure(error, parsed.raw);
  }
  const citation = resourceCitations(runtime, [parsed.path], parsed.raw)[0] ?? "";
  const units = sourceUnits(context, parsed.path);
  const payload = Object.freeze({
    snapshotId: context.snapshotId,
    provenance: Object.freeze({
      id: provenance.id,
      title: provenance.title,
      url: provenance.url,
      version: provenance.version,
      commit: provenance.commit,
      licence: provenance.licence,
      retrievedAt: provenance.retrievedAt,
      contentSha256: provenance.contentSha256,
    }),
    citation,
    units: Object.freeze(units),
  });
  const text = JSON.stringify(payload, null, 2);
  assertResourceSize(Buffer.byteLength(text, "utf8"), limits, parsed.raw);
  return resourceContent({
    uri: parsed.raw,
    mimeType: RESOURCE_MIME_TYPES.source,
    text,
    sha256: sha256Text(text),
    snapshotId: context.snapshotId,
    provenance: {
      kind: "source",
      id: parsed.path,
      sourceIds: [parsed.path],
      licence: provenance.licence,
      citations: [citation],
    },
  });
}

/** Resolve the pinned snapshot's manifest resource. */
export function resolveSnapshotResource(
  parsed: ParsedResourceUri,
  runtime: ToolRuntime,
  limits: ResourceLimits,
): ResourceContent {
  const context = requireResourceContext(runtime, parsed.raw);
  if (parsed.path !== context.snapshotId) {
    throw resourceNotFound(parsed.raw, `unknown snapshot ${JSON.stringify(parsed.path)}`);
  }
  let text: string;
  try {
    text = serializeSnapshotManifest(context.manifest);
  } catch (error) {
    throw new ResourceError(
      RESOURCE_ERROR_CODES.RESOURCE_READ_FAILED,
      "the snapshot manifest could not be serialized",
      parsed.raw,
      { cause: error instanceof Error ? error.name : "UNKNOWN" },
    );
  }
  assertResourceSize(Buffer.byteLength(text, "utf8"), limits, parsed.raw);
  const sourceIds = context.manifest.sources
    .map((source) => source.id)
    .sort(compareStrings);
  return resourceContent({
    uri: parsed.raw,
    mimeType: RESOURCE_MIME_TYPES.snapshot,
    text,
    sha256: sha256Text(text),
    snapshotId: context.snapshotId,
    provenance: {
      kind: "snapshot",
      id: context.snapshotId,
      sourceIds,
      licence: null,
      citations: [],
    },
  });
}
