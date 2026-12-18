/**
 * Gemini CLI host adapter.
 *
 * Documented conventions (Gemini CLI):
 * - user state lives under `~/.gemini`;
 * - global instructions are `GEMINI.md`;
 * - MCP servers are entries of the `mcpServers` object in
 *   `settings.json`, each with `command` and `args`;
 * - no Agent Skills directory is verified (extensions are a different
 *   format), so the skills surface is unsupported.
 *
 * Only `~/.gemini` is managed; project `GEMINI.md` is never touched.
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
