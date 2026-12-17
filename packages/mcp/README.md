# @nuxt-skills/mcp

The read-only Model Context Protocol server for Nuxt Super Skills: JSON-RPC
2.0 over stdio with newline-delimited framing, bounded parsing, protocol
version negotiation and tools/resources capabilities.

Node.js 22 or newer, ESM only. There are no production dependencies in the
M3-001 skeleton; the read-only tools and resources of M3-002/003 will consume
the matching `@nuxt-skills/core` version from this workspace.

## Status

M3-001 implements the server skeleton: `initialize`, `ping`, `tools/list`
and `resources/list` (both empty until M3-002/003), notifications, bounded
framing and clean shutdown. It declares no prompts, sampling, elicitation or
logging capability and it never writes to disk or opens a socket.

Supported MCP protocol revisions: `2025-06-18` and `2025-11-25`. An
`initialize` for any other revision receives a stable JSON-RPC error
(`-32001`, `PROTOCOL_VERSION_UNSUPPORTED`) instead of an exception.

## Use

Through the CLI (the documented entry point):

```bash
nuxt-skills mcp            # stdio server, read-only
nuxt-skills mcp --read-only
```

Or run the package entry directly:

```bash
node packages/mcp/dist/index.js
```

A host configures it as a stdio MCP server with the `nuxt-skills mcp`
command. One JSON-RPC message per line, UTF-8, LF terminated.

## Documentation

- Protocol contract, versions, error mapping and limits: <https://github.com/enerBydev/Nuxt-Super-Skills-docs/blob/main/API.md>
- Architecture and trust boundaries: <https://github.com/enerBydev/Nuxt-Super-Skills-docs/blob/main/ARCHITECTURE.md>
- Testing: <https://github.com/enerBydev/Nuxt-Super-Skills-docs/blob/main/TESTING.md>
- Repository: <https://github.com/enerBydev/Nuxt-Super-Skills>

## Licence

MIT. See `LICENSE`.
