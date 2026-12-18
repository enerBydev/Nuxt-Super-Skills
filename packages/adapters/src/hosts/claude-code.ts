/**
 * Claude Code host adapter.
 *
 * Documented conventions (Claude Code):
 * - global instructions and skills live under `~/.claude`
 *   (`CLAUDE.md`, `skills/<name>/SKILL.md`);
 * - user-scope MCP servers are entries of `mcpServers` in `~/.claude.json`
 *   (a JSON document at the home root, outside the `~/.claude` directory);
 * - stdio servers declare `type: "stdio"`, `command` and `args`.
 *
 * Only the user-level files are managed; project `CLAUDE.md` and `.mcp.json`
 * are never touched.
 */
import { capabilityFor, createHostAdapter, type HostAdapter } from "../capabilities.js";

export const claudeCode: HostAdapter = createHostAdapter({
  capability: capabilityFor("claude-code"),
  mcpServerName: "nuxt-skills",
  mcpServerJson: Object.freeze({
    type: "stdio",
    command: "nuxt-skills",
    args: Object.freeze(["mcp"]),
  }),
  mcpServerToml: null,
});
