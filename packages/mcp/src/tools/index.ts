/**
 * Registry of the six read-only MCP tools of M3-002.
 *
 * The order is the documented order of docs/public/API.md section 5.2 and of
 * `tools/list`. Every tool is a pure handler over the pinned snapshot; the
 * registry itself holds no mutable state.
 */
import type { McpToolDefinition } from "./context.js";
import { getDocTool } from "./get-doc.js";
import { getSourceTool } from "./get-source.js";
import { listSkillsTool } from "./list-skills.js";
import { listSourcesTool } from "./list-sources.js";
import { searchDocsTool } from "./search-docs.js";
import { snapshotInfoTool } from "./snapshot-info.js";

/** Every tool this server registers, in documented order. */
export const MCP_TOOLS: readonly McpToolDefinition[] = Object.freeze([
  searchDocsTool,
  getDocTool,
  listSkillsTool,
  listSourcesTool,
  getSourceTool,
  snapshotInfoTool,
]);

/** Tool names in documented order. */
export const MCP_TOOL_NAMES: readonly string[] = Object.freeze(
  MCP_TOOLS.map((tool) => tool.name),
);

/** Look up one tool by exact name. */
export function findTool(name: string): McpToolDefinition | undefined {
  return MCP_TOOLS.find((tool) => tool.name === name);
}
