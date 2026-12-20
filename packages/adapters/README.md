# @nuxt-skills/adapters

Host installation adapters for Nuxt Super Skills: the capability matrix,
read-only detection, idempotent managed-block merging, and reversible install
and uninstall for OpenCode, Claude Code, Codex CLI and Gemini CLI, including
each host's documented skills directory and its configuration environment
variables (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GEMINI_CLI_HOME`,
`GEMINI_CONFIG_DIR`, `OPENCODE_CONFIG_DIR`, `OPENCODE_CONFIG`).

This package is consumed by `@nuxt-skills/cli` through the
`nuxt-skills adapter detect|plan|install|uninstall` commands. It has no
runtime dependencies and performs no I/O on import.

## Usage

```js
import { capabilitiesMatrix, detectHosts, planAdapterInstall } from "@nuxt-skills/adapters";
```

The public surface is re-exported from `src/index.ts` and compiled to
`dist/`. Host support levels are evidence-led: a host is never claimed above
its recorded level.

## Requirements

Node.js 22 or newer.

## Licence

MIT. See [LICENSE](LICENSE).
