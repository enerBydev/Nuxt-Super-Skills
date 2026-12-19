/**
 * `nuxt-skills://references/<path>` resources (docs/public/API.md §5.3).
 *
 * `<path>` is a document ID suffix: the resource addresses the manifest
 * document `references/<path>` of kind `reference`. The lookup only consults
 * the verified document catalogue, which was derived from the snapshot
 * manifest, so a URI can never name a file outside the snapshot.
 */
import type { ToolRuntime } from "../tools/context.js";
import {
  type ParsedResourceUri,
  type ResourceContent,
  type ResourceLimits,
  readTextDocumentResource,
  requireResourceContext,
  resourceNotFound,
} from "./context.js";

/** Resolve one reference resource against the pinned snapshot. */
export function resolveReferenceResource(
  parsed: ParsedResourceUri,
  runtime: ToolRuntime,
  limits: ResourceLimits,
): ResourceContent {
  const context = requireResourceContext(runtime, parsed.raw);
  const document = context.byId.get(`references/${parsed.path}`);
  if (document === undefined || document.kind !== "reference") {
    throw resourceNotFound(parsed.raw, `no reference document matches ${JSON.stringify(parsed.path)}`);
  }
  return readTextDocumentResource({ parsed, document, runtime, limits });
}
