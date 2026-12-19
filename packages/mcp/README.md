# @nuxt-skills/mcp

The read-only Model Context Protocol server for Nuxt Super Skills: JSON-RPC
2.0 over stdio with newline-delimited framing, bounded parsing, protocol
version negotiation and tools/resources capabilities.

Node.js 22 or newer, ESM only. The only dependency is the matching
`@nuxt-skills/core` version from this workspace; there are no external
runtime dependencies.

## Status

M3-001 implements the server skeleton: `initialize`, `ping`,
`tools/list`, `resources/list`, notifications, bounded framing and clean
shutdown. It declares no prompts, sampling, elicitation or logging capability
and it never writes to disk or opens a socket.

M3-002 pins the session snapshot once at startup (through the same core
context the CLI uses) and registers six read-only tools: `search_docs`,
`get_doc`, `list_skills`, `list_sources`, `get_source` and
`snapshot_info`. Every content response carries source IDs, licence and
canonical citations; no tool writes, executes a command or touches the
network. Without a pinned snapshot the server still speaks the protocol and
each tool returns the stable `SNAPSHOT_UNAVAILABLE` error. The exact tool
contracts are in `docs/public/API.md` §5.2.

M3-003 serves the same pinned snapshot as `nuxt-skills://` resources through
`resources/list` and `resources/read`: skill and reference documents
(`text/markdown`), one provenance record with its citation and locked-unit
index per source, and the snapshot manifest (`application/json`). Every read
carries MIME type, byte size and provenance; URIs are parsed strictly (no
percent-decoding, no query/fragment, no non-ASCII, no traversal) and resolved
only against the manifest. An unknown resource is `-32002`
`RESOURCE_NOT_FOUND`, a malformed URI is `-32602`
`RESOURCE_URI_INVALID`, and a resource over 256 KiB is an error, never
truncated content. The exact resource contract is in `docs/public/API.md`
§5.3.

M3-004 proves determinism and isolation. The same request returns
byte-identical responses within one process and across fresh processes
(including a different TZ/LANG/LC_ALL); a server instance pins exactly one
snapshot, two clients on it share that pin, and separate instances or
processes stay isolated (distinct markers prove no mixing); four concurrent
requests keep their own results; and responses correlate by JSON-RPC id even
when handlers finish out of order. The isolation unit is the server instance,
not a connection. Known limits: one snapshot per server (restart to switch)
and the stdio loop dispatches one frame at a time (four-in-flight concurrency
is a programmatic-API property). The search index is built once per server
over the immutable pinned snapshot and reused by every call.

M3-005 hardens the protocol against adversarial input and bounds its
echoes. The byte bound is checked first, then the nesting depth is scanned on
the raw line so an over-deep line is rejected before `JSON.parse` allocates
anything (the parsed value is measured again as defense in depth). A
request-controlled unknown member name - of the request or of a tool's
`arguments` - is echoed back in an error at most 128 code units (`…` marks
truncation) instead of verbatim, and a bounded resource URI or stderr
diagnostic never splits a surrogate pair. `test/security.test.mjs` is
the adversarial suite: oversized request lines, nesting depth, query, resource
URI, tool output and resource bytes each return their documented error and the
stream resynchronizes; a timed-out handler is aborted with no late response
written; a concurrent flood is `BUSY` for each request's own id while the
server stays responsive; hostile skill content (fake instructions, HTML and
scripts, `data:` URLs, template syntax, control characters) is returned as
inert, byte-identical structured data with global, fetch, file and environment
canaries; and no error carries a stack trace, host path or environment value.

M3-006 freezes the MCP wire contract. `contracts/v1/protocol.schema.json`
is a real JSON Schema (draft 2020-12) for the `initialize` result (server
name/version, negotiated revision and the exact capability surface), the
`tools/list` inventory with every input schema, the `structuredContent` of all
six tools, the `resources/list` descriptor and every `resources/read` URI form
(MIME type, size, hash and provenance), and the JSON-RPC error response;
`contracts/v1/errors.json` freezes the executed JSON-RPC and tool-level error
codes and `contracts/v1/inventory.json` records the reviewed `apiVersion` and
its SHA-256. `test/contract.test.mjs` drives the real server over stdio - no
protocol mocks - under both supported protocol revisions, and fails when a
tool or field is removed or renamed, an undocumented field appears or an
error code changes. The compatibility and
deprecation policy and the guarded `UPDATE_MCP_CONTRACT`/`ACCEPT_MCP_CONTRACT`
change process are in `CONTRACT-CHANGELOG.md`.

Supported MCP protocol revisions: `2025-06-18` and `2025-11-25`. A
supported revision is echoed; any other well-formed revision is counter-offered
with `2025-11-25` in a normal `initialize` result, as the MCP lifecycle
requires. Only a malformed `protocolVersion` is JSON-RPC error `-32001`
(`PROTOCOL_VERSION_INVALID`). Tool results are bounded: `get_doc` refuses a
document over the 1 MiB response bound whole (`DOCUMENT_TOO_LARGE`) instead of
truncating it or serializing it twice.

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
- Contract changelog and change process: `CONTRACT-CHANGELOG.md`
- Testing: <https://github.com/enerBydev/Nuxt-Super-Skills-docs/blob/main/TESTING.md>
- Repository: <https://github.com/enerBydev/Nuxt-Super-Skills>

## Licence

MIT. See `LICENSE`.
