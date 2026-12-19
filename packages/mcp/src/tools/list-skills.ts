/**
 * `list_skills`: deterministic listing of the authored skills in the pinned
 * snapshot.
 *
 * Contract (docs/public/API.md section 5.2): takes no arguments and returns,
 * sorted by document ID, each skill's document ID, parsed name and
 * description, role, source IDs, licence and canonical citations. It reads
 * only the pinned snapshot and never touches the network or the disk beyond
 * the already verified units.
 */
import { parseSkill, readDocumentText } from "@nuxt-skills/core";
import type { JsonValue } from "../protocol.js";
import {
  READ_ONLY_ANNOTATIONS,
  TOOL_ERROR_CODES,
  guardTool,
  requireNoArguments,
  toolFailure,
  toolSuccess,
  type McpToolDefinition,
  type ToolArguments,
  type ToolCallResult,
  type ToolRuntime,
} from "./context.js";

function runListSkills(args: ToolArguments, runtime: ToolRuntime): ToolCallResult {
  requireNoArguments(args);
  const session = runtime.session;
  if (!session.ok) {
    return toolFailure(session.error.code, session.error.message, session.error.details ?? {});
  }
  const context = session.context;
  const skills: JsonValue[] = [];
  for (const document of context.documents) {
    if (document.kind !== "skill") continue;
    const skill = parseSkill(readDocumentText(context, document), document.id);
    if (skill.name.length === 0 || skill.description.length === 0) {
      return toolFailure(TOOL_ERROR_CODES.INTERNAL_ERROR, "a skill has no name or description", {
        id: document.id,
      });
    }
    skills.push(
      Object.freeze({
        id: document.id,
        name: skill.name,
        description: skill.description,
        role: skill.role,
        sourceIds: document.sourceIds,
        licence: document.licence,
        citations: runtime.citations(document.sourceIds),
      }),
    );
  }
  const structured: JsonValue = Object.freeze({
    snapshotId: context.snapshotId,
    total: skills.length,
    skills: Object.freeze(skills),
  });
  const lines = skills.map((entry) => {
    const item = entry as { id: string; name: string; role: string };
    return `${item.id}  ${item.name}  ${item.role}`;
  });
  return toolSuccess(structured, ["skills: " + String(skills.length), ...lines].join("\n"));
}

/** The `list_skills` tool definition. */
export const listSkillsTool: McpToolDefinition = Object.freeze({
  name: "list_skills",
  title: "List snapshot skills",
  description:
    "List the authored skills of the session-pinned snapshot: document ID, name, description, role, source IDs, licence and citations, sorted by document ID. Takes no arguments.",
  inputSchema: Object.freeze({
    type: "object",
    properties: Object.freeze({}),
    additionalProperties: false,
  }),
  annotations: READ_ONLY_ANNOTATIONS,
  call(args: ToolArguments, runtime: ToolRuntime): ToolCallResult {
    return guardTool(() => runListSkills(args, runtime));
  },
});
