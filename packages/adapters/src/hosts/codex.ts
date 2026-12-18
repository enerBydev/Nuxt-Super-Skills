/**
 * Codex CLI host adapter.
 *
 * Documented conventions (Codex CLI):
 * - user state lives under `~/.codex`;
 * - global instructions are `AGENTS.md`;
 * - MCP servers are TOML tables `[mcp_servers.<name>]` in `config.toml`
 *   with `command` and an `args` array;
 * - no Agent Skills directory is verified, so the skills surface is
 *   unsupported and the instruction block carries the signpost.
 *
 * Only `~/.codex` is managed; project `AGENTS.md` is never touched.
 */
import { capabilityFor, createHostAdapter, type HostAdapter } from "../capabilities.js";

export const codex: HostAdapter = createHostAdapter({
  capability: capabilityFor("codex"),
  mcpServerName: "nuxt-skills",
  mcpServerJson: null,
  mcpServerToml: Object.freeze(['command = "nuxt-skills"', 'args = ["mcp"]']),
});
