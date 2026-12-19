# MCP contract changelog

The frozen MCP contract is machine-readable: `contracts/v1/protocol.schema.json`
defines the wire shapes, `contracts/v1/errors.json` the executed error table and
`contracts/v1/inventory.json` the reviewed `apiVersion` plus a SHA-256 over both
documents. The contract test (`test/contract.test.mjs`) spawns the real built
server over stdio and recomputes the hash. This file is the human history, the
compatibility and deprecation policy and the change process.

## What the contract covers

- `initialize`: negotiated `protocolVersion`, the exact capability surface
  (`tools` and `resources` with `listChanged: false`, `resources.subscribe:
  false` and nothing else) and `serverInfo` (`name: nuxt-skills`, the package
  version).
- `tools/list`: the six read-only tools, their order, annotations and every
  input schema property, bound and required list.
- `tools/call`: the `structuredContent` of every tool, including the pack
  accounting of `search_docs` and the provenance records of `get_source`.
- `resources/list` and `resources/read`: the descriptor shape and the content
  of every URI form (`skills/`, `references/`, `sources/`, `snapshots/`) with
  MIME type, byte size, hash and provenance metadata.
- The JSON-RPC error response and the tool-level error result; the exact code,
  message, `data.code` and `data` key set of each frozen case.

## Versioning

`apiVersion` follows SemVer and is independent from the `@nuxt-skills/mcp`
package version and from the negotiated MCP protocol revision.

- **Patch (1.0.x):** documentation or wording only; no shape, field, tool,
  resource, code or protocol revision changes.
- **Minor (1.x.0):** backward-compatible additions: a new tool, a new optional
  field in an existing object, a new resource authority, a new error code
  inside an existing class, a new enum value a consumer can ignore, or support
  for a new MCP protocol revision. A consumer written against the previous
  minor keeps working.
- **Major (2.0.0):** removing or renaming a tool, resource form or field;
  changing a field type, its requiredness or the meaning of an existing value;
  removing an enum value; changing a JSON-RPC code, an existing error code or
  the capability surface; or dropping support for a protocol revision. A major
  change needs a migration note in this file.

Adding a required field is major: an existing consumer's schema would reject
it. Input schemas may only gain optional properties in a minor; `required`
only grows in a major.

## MCP protocol revisions

Supported revisions are `2025-06-18` and `2025-11-25`. The server negotiates
per connection: `initialize` echoes the requested revision when supported and
otherwise returns a normal result carrying `2025-11-25` (the latest supported
revision), as the MCP lifecycle requires. Only a malformed `protocolVersion`
(not a string, empty, over 32 characters, or with control/non-ASCII
characters) is `-32001` `PROTOCOL_VERSION_INVALID`. The two revisions share the lifecycle, capability, list
and read methods used here, so the same contract is promised for both: under
each revision the contract suite executes `initialize`, `tools/list`, every
`tools/call` (all six tools), `resources/list` and `resources/read` of every
URI form. The schema's `x-revision-coverage` extension records that claim and
the suite asserts its executed coverage equals it, so the prose cannot drift
from the tests. Supporting a new revision is minor; dropping one is major. A revision-specific shape
difference would need its own schema branch and changelog entry.

## Deprecation policy

1. Nothing is removed or renamed without a major contract release.
2. Deprecation starts in a minor release: the changelog entry and
   `docs/public/API.md` §5.6 announce the deprecated tool, resource form, field
   or error code, its replacement and its removal release. The item keeps
   working, byte for byte, through at least one minor release.
3. Removal happens only in the next major release, with a migration note
   naming the replacement and the affected versions.
4. Error codes are never repurposed: a changed meaning is a new code and the
   old one is deprecated and later removed as above.
5. A deprecated tool stays in `tools/list` until it is removed, so a host
   discovers the deprecation instead of losing the tool silently.
6. Protocol revisions: a new revision is announced as minor; a removed
   revision is announced as deprecated in a minor and dropped in a major.

v1 has no deprecated tool, resource form, field or error code.

## Change process

1. Change the implementation and the schema/error table in the same commit.
2. Bump `apiVersion` in `contracts/v1/inventory.json` (minor or major) and add
   the fields, tools or resource forms the change introduces.
3. Add a section here for the new version: what changed, why and the migration.
4. Run `UPDATE_MCP_CONTRACT=1 npm test -w @nuxt-skills/mcp`. The contract test
   writes `reports/contract-review/mcp-contract-v1.diff` and
   `mcp-contract-v1.proposed.json` (ignored), changes no tracked file and
   fails.
5. Review the diff. Only then run
   `UPDATE_MCP_CONTRACT=1 ACCEPT_MCP_CONTRACT=1 npm test -w @nuxt-skills/mcp`
   to rewrite `inventory.json`.
6. `ACCEPT_MCP_CONTRACT=1` alone is a usage error.
7. The code change, the schema change, this entry and the regenerated
   inventory ship in the same pull request.

The hash is recomputed from the edited documents, so it cannot by itself detect
a **loosened** schema (for example dropping `additionalProperties: false` or an
enum value) once the new inventory is accepted. After the accepted update, the
reviewed `reports/contract-review/mcp-contract-v1.diff` and the schema diff in
the pull request are the only control. The versioning rules above say what a
reviewer must expect: a minor change may only add, and only a major change may
remove or relax.

The contract test also proves the guard works: in-suite mutations remove a
tool, remove a field, rename a field, add an undocumented field and change an
error code; each must be rejected. Removing a tool or field from the server is
separately verified by the documented mutation protocol (the contract suite
fails against the mutated build).

## History

### 2.0.0 - 2026-12-19

- **Version negotiation follows the MCP lifecycle.** `initialize` with a
  well-formed revision the server does not implement now returns a normal
  result whose `protocolVersion` is the latest supported revision
  (`2025-11-25`) instead of the JSON-RPC error `-32001`. The lifecycle
  requires a server that does not support the requested version to answer
  with another version it supports; the previous error was a spec violation.
  A supported revision is still echoed exactly.
- **`-32001` is reserved for a malformed `protocolVersion`**: a value that is
  not a string, is empty, is longer than 32 characters, or contains
  control/non-ASCII characters. Its `data` is
  `{ code: "PROTOCOL_VERSION_INVALID", field: "protocolVersion", detail,
  supported }`. The former `PROTOCOL_VERSION_UNSUPPORTED` data code and its
  `requested` member are removed.
- **`get_doc` responses are bounded.** `MAX_RESPONSE_BYTES` (1 MiB, the same
  envelope as a request) bounds the serialized `tools/call` result. A document
  that would exceed it is refused whole with `DOCUMENT_TOO_LARGE`
  (`data: { id, bytes, limit }`), never truncated, whether or not
  `maxTokens` is given. The full text is returned once, in
  `structuredContent.content`; the text block is a summary (id, chunk, kind,
  licence, size, citations), so one document is never serialized twice. The
  error schema gains the optional `bytes` detail.
- The executed error table freezes the three `DOCUMENT_TOO_LARGE` variants of
  `get_doc`: the token budget (`contentTokens`, `maxTokens`), the response
  bound (`bytes`, `limit`) and the tokenizer input limit (`cause`,
  `maxTokens`).
- Not a contract change (same wire shapes): `notifications/cancelled` now
  aborts the matching in-flight request and suppresses its response, the
  search index is built once per server instead of per call, and the
  documented timeout limitation is now exact (it bounds asynchronous handlers
  only; a synchronous handler cannot be preempted).

**Migration (1.x to 2.0.0):** a client that relied on `-32001` for an unknown
revision must handle the normal `initialize` result and decide whether it can
speak the offered `protocolVersion`, which the MCP lifecycle already requires
of every client. `-32001` keeps its numeric code but now only reports a
malformed value, with `data.code` `PROTOCOL_VERSION_INVALID` and no
`data.requested`.

The contract family stays `contracts/v1` (`contractVersion` 1 describes the
document layout); `apiVersion` versions the host-facing surface
independently, so a major surface release does not move the directory.

### 1.0.1 - 2026-12-17

- Documentation metadata only: the schema gains the `x-revision-coverage`
  extension naming the operations the contract suite executes under each
  supported revision (`initialize`, `tools/list`, `tools/call`,
  `resources/list` and `resources/read`). No wire shape, tool, resource,
  field or error code changed.
- The suite now loops the tool and resource contract tests over both
  revisions and asserts the executed coverage equals the extension, so the
  documented promise cannot drift from the tests.

### 1.0.0 - 2026-12-17

- Initial frozen contract of the `nuxt-skills` MCP server for protocol
  revisions `2025-06-18` and `2025-11-25`: the `initialize` result with the
  exact capability surface and server info, the `tools/list` inventory of the
  six read-only tools with every input schema, the `structuredContent` of
  `search_docs`, `get_doc`, `list_skills`, `list_sources`, `get_source` and
  `snapshot_info`, the `resources/list` descriptor and the
  `resources/read` content of every URI form (MIME type, size, hash and
  provenance), and the executed error table of JSON-RPC and tool-level
  failures.