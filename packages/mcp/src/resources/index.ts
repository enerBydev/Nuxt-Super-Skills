/**
 * Registry, listing and dispatch of the `nuxt-skills://` MCP resources
 * (docs/public/API.md §5.3).
 *
 * `listResources` is derived only from the pinned snapshot manifest and its
 * document catalogue: one resource per skill document, reference document,
 * declared source and the snapshot manifest itself, sorted by URI (UTF-16
 * code unit order) so the listing is deterministic. Without a pinned snapshot
 * the listing is empty; a read then reports `SNAPSHOT_UNAVAILABLE`.
 *
 * `readResource` parses the URI strictly and dispatches by authority; each
 * resolver looks the path up in the verified snapshot. Nothing here writes a
 * file, executes a command or touches the network.
 */
import type { ToolRuntime } from "../tools/context.js";
import {
  RESOURCE_MIME_TYPES,
  RESOURCE_URI_PREFIX,
  compareStrings,
  parseResourceUri,
  type ResourceContent,
  type ResourceDescriptor,
  type ResourceLimits,
  type ResourceReadResult,
} from "./context.js";
import { resolveReferenceResource } from "./references.js";
import { resolveSkillResource } from "./skills.js";
import { resolveSnapshotResource, resolveSourceResource } from "./sources.js";

/** List the resources of the pinned snapshot, sorted by URI. */
export function listResources(runtime: ToolRuntime): readonly ResourceDescriptor[] {
  const session = runtime.session;
  if (!session.ok) return Object.freeze([]);
  const context = session.context;
  const resources: ResourceDescriptor[] = [];
  for (const document of context.documents) {
    if (document.kind === "skill") {
      resources.push(
        Object.freeze({
          uri: `${RESOURCE_URI_PREFIX}skills/${document.id.slice("skills/".length)}`,
          name: document.id,
          mimeType: RESOURCE_MIME_TYPES.skill,
          description: `Skill document ${document.skill ?? document.id}`,
        }),
      );
    } else if (document.kind === "reference") {
      resources.push(
        Object.freeze({
          uri: `${RESOURCE_URI_PREFIX}references/${document.id.slice("references/".length)}`,
          name: document.id,
          mimeType: RESOURCE_MIME_TYPES.reference,
          description: `Reference document ${document.id}`,
        }),
      );
    }
  }
  for (const source of context.manifest.sources) {
    resources.push(
      Object.freeze({
        uri: `${RESOURCE_URI_PREFIX}sources/${source.id}`,
        name: `source:${source.id}`,
        mimeType: RESOURCE_MIME_TYPES.source,
        description: `Provenance record and pinned units of source ${source.id}`,
      }),
    );
  }
  resources.push(
    Object.freeze({
      uri: `${RESOURCE_URI_PREFIX}snapshots/${context.snapshotId}`,
      name: `snapshot:${context.snapshotId}`,
      mimeType: RESOURCE_MIME_TYPES.snapshot,
      description: "Read-only manifest of the pinned snapshot",
    }),
  );
  resources.sort((left, right) => compareStrings(left.uri, right.uri));
  return Object.freeze(resources);
}

/** Read one resource by URI; every failure is a stable `ResourceError`. */
export function readResource(
  uri: string,
  runtime: ToolRuntime,
  limits: ResourceLimits,
): ResourceReadResult {
  const parsed = parseResourceUri(uri);
  let content: ResourceContent;
  switch (parsed.authority) {
    case "skills":
      content = resolveSkillResource(parsed, runtime, limits);
      break;
    case "references":
      content = resolveReferenceResource(parsed, runtime, limits);
      break;
    case "sources":
      content = resolveSourceResource(parsed, runtime, limits);
      break;
    case "snapshots":
      content = resolveSnapshotResource(parsed, runtime, limits);
      break;
  }
  return Object.freeze({ contents: Object.freeze([content]) });
}
