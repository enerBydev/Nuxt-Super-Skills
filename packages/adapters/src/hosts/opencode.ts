/**
 * OpenCode host adapter.
 *
 * Documented conventions (OpenCode configuration):
 * - user configuration lives in `$XDG_CONFIG_HOME/opencode` (default
 *   `~/.config/opencode`) as `opencode.json`;
 * - global instructions are `AGENTS.md` in that directory;
 * - skills are Agent Skills directories under `skills/<name>/SKILL.md`;
 * - MCP servers are entries of `mcp.servers` (OpenCode V2) with
 *   `type: "local"` and a `command` array; a server connects unless
 *   `disabled` is `true`, so an enabled entry carries no flag at all
 *   (matching what the host itself writes).
 *
 * Only the user-level files are managed; project files are never touched.
 */
import { capabilityFor, createHostAdapter, type HostAdapter } from "../capabilities.js";

export const opencode: HostAdapter = createHostAdapter({
  capability: capabilityFor("opencode"),
  mcpServerName: "nuxt-skills",
  // OpenCode V2 has no `enabled` field: a server connects unless
  // `disabled` is true. The host's own output omits the flag when enabled,
  // so the managed entry does too and detection can compare it exactly.
  mcpServerJson: Object.freeze({
    type: "local",
    command: Object.freeze(["nuxt-skills", "mcp"]),
  }),
  mcpServerToml: null,
});
