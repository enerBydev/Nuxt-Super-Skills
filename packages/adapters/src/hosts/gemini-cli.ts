/**
 * Gemini CLI host adapter.
 *
 * Documented conventions (Gemini CLI):
 * - user state lives under `$GEMINI_CLI_HOME/.gemini` (default `~/.gemini`);
 *   `GEMINI_CONFIG_DIR` names the directory directly in older releases;
 * - global instructions are `GEMINI.md`;
 * - MCP servers are entries of the `mcpServers` object in
 *   `settings.json`, each with `command` and `args`;
 * - Agent Skills are directories with a `SKILL.md` under `skills/`
 *   (`gemini-cli` `docs/cli/skills.md`; the `~/.agents/skills` alias takes
 *   precedence within the tier).
 *
 * Only the Gemini home is managed; project `GEMINI.md` is never touched.
 */
import { capabilityFor, createHostAdapter, type HostAdapter } from "../capabilities.js";

export const geminiCli: HostAdapter = createHostAdapter({
  capability: capabilityFor("gemini-cli"),
  mcpServerName: "nuxt-skills",
  mcpServerJson: Object.freeze({
    command: "nuxt-skills",
    args: Object.freeze(["mcp"]),
  }),
  mcpServerToml: null,
});
