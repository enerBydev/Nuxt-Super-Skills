/**
 * `nuxt-skills://skills/<path>` resources (docs/public/API.md §5.3).
 *
 * `<path>` is a document ID suffix: the resource addresses the manifest
 * document `skills/<path>` of kind `skill`. Nothing else is accepted - a
 * directory, a reference or a source unit is not a skill resource - and the
 * lookup only consults the verified document catalogue, so a URI can never
 * name a file outside the snapshot.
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

/** Resolve one skill resource against the pinned snapshot. */
export function resolveSkillResource(
  parsed: ParsedResourceUri,
  runtime: ToolRuntime,
  limits: ResourceLimits,
): ResourceContent {
  const context = requireResourceContext(runtime, parsed.raw);
  const document = context.byId.get(`skills/${parsed.path}`);
  if (document === undefined || document.kind !== "skill") {
    throw resourceNotFound(parsed.raw, `no skill document matches ${JSON.stringify(parsed.path)}`);
  }
  return readTextDocumentResource({ parsed, document, runtime, limits });
}
