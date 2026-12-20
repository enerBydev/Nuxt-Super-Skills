/**
 * Codex CLI host adapter.
 *
 * Documented conventions (Codex CLI):
 * - user state lives under `$CODEX_HOME` (default `~/.codex`);
 * - global instructions are `AGENTS.md`;
 * - MCP servers are TOML tables `[mcp_servers.<name>]` in `config.toml`
 *   with `command` and an `args` array;
 * - Agent Skills are directories with a `SKILL.md` under `skills/`
 *   (`openai/codex` `docs/skills.md`; `~/.agents/skills` is also read).
 *
 * Only the Codex home is managed; project `AGENTS.md` is never touched.
 */
import { capabilityFor, createHostAdapter, type HostAdapter } from "../capabilities.js";

export const codex: HostAdapter = createHostAdapter({
  capability: capabilityFor("codex"),
  mcpServerName: "nuxt-skills",
  mcpServerJson: null,
  mcpServerToml: Object.freeze(['command = "nuxt-skills"', 'args = ["mcp"]']),
});
