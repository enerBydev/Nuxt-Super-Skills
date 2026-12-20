# CLI contract changelog

The frozen CLI contract is machine-readable: `contracts/v1/envelope.schema.json`
defines the JSON envelope, the data shape and field order of every command, and
`contracts/v1/errors.json` defines the error-class table. `contracts/v1/inventory.json`
records the reviewed `apiVersion` and a SHA-256 over both documents; the contract
test recomputes it. This file is the human history and the change process.

## Versioning

`apiVersion` follows SemVer and is independent from the CLI package version and
from the envelope `schemaVersion` field.

- **Patch (1.0.x):** documentation or wording only; no shape, field, code or
  exit code changes.
- **Minor (1.x.0):** backward-compatible additions: a new command, a new
  optional field in an existing object, a new error code inside an existing
  exit class, or a new enum value a consumer can ignore.
- **Major (2.0.0):** removing or renaming a field, changing a field type or its
  position, making an optional field required, changing an exit code or an
  existing error code, or changing the meaning of an existing value. A
  breaking envelope change also bumps the envelope `schemaVersion`.

Adding a required field is major: an existing consumer's schema would reject
it. The envelope `schemaVersion` (`"1"`) travels in every document and changes
only on a breaking envelope shape change.

## Change process

1. Change the implementation and the schema/error table in the same commit.
2. Bump `apiVersion` in `contracts/v1/inventory.json` (minor or major).
3. Add a section here for the new version: what changed and why.
4. Run `UPDATE_CLI_CONTRACT=1 npm test -w @nuxt-skills/cli`. The test writes
   `reports/contract-review/cli-contract-v1.diff` and
   `cli-contract-v1.proposed.json` (ignored), changes no tracked file and
   fails.
5. Review the diff. Only then run
   `UPDATE_CLI_CONTRACT=1 ACCEPT_CLI_CONTRACT=1 npm test -w @nuxt-skills/cli`
   to rewrite `inventory.json`.
6. `ACCEPT_CLI_CONTRACT=1` alone is a usage error.
7. The code change, the schema change, this entry and the regenerated
   inventory ship in the same pull request.

The hash is recomputed from the edited documents, so it cannot by itself
detect a **loosened** schema (for example dropping `additionalProperties:
false` or an enum value) once the new inventory is accepted. After
`UPDATE_CLI_CONTRACT=1 ACCEPT_CLI_CONTRACT=1`, the reviewed
`reports/contract-review/cli-contract-v1.diff` and the schema diff in the
pull request are the only control. The versioning rules above say what a
reviewer must expect: a minor change may only add, a major change is the only
one allowed to remove or relax.

The contract test also proves the guard works: an in-suite mutation removes a
field, renames one, adds an undocumented one and changes a code; each must be
rejected. The error table requires every exit class 2-6 of every command to be
either executed or documented as unreachable.

## History

### 1.5.0 - 2026-12-19

- `doctor.data.docs[].state` gains the `not-applicable` value: the docs
  submodule check only applies to the Nuxt Super Skills checkout (package
  name plus `.gitmodules`), and an end user's project reports both entries
  as `not-applicable` instead of being warned about submodules it never had.
  The array still holds exactly two entries and no existing value, field,
  type, order, exit code or error code changed; a consumer that does not know
  the new value can ignore it.
- No problem ID was added or removed: `DOCS_*` entries still exist, but only
  in the product checkout.

### 1.4.0 - 2026-12-19

- `init` accepts `--bundle <path>` and, when no snapshot is pinned, installs
  the bundled `@nuxt-skills/content` snapshot before pinning it. `update`
  uses the same bundled snapshot when `--bundle` is omitted. Both are
  backward-compatible additions: the envelope data shape and field order do
  not change.
- The `init` error table adds exit 2 `USAGE_BUNDLE_INVALID` and
  `USAGE_SNAPSHOT_CONFLICT`, and exit 3 `NOT_FOUND_BUNDLE`; `init:3` is no
  longer documented as unreachable. No existing error code or exit code
  changed.

### 1.3.1 - 2026-12-19

- Wording only: the `global:6` unreachable reason now states that no CLI
  path throws `ProtocolError` and that the MCP server reports protocol errors
  in-band and exits 0/1. No schema, field, code or exit code changed.

### 1.3.0 - 2026-12-17

- `adapter` joins the contract (API §4.10): `adapter detect|plan|install|uninstall`
  emits one success envelope whose data carries the action, the host, the
  exact plan (paths, action per path, before/after SHA-256 and unified diff),
  collisions, the capability level of every detected host and the result
  flags. It is a new command, so this is a minor change; no existing field,
  type, order, exit code or error code changed.
- The adapter error table adds exit 2 (argument and collision classes), 3
  (not installed), 4 (install drift, uninstall drift, unsafe host state) and
  documents 5 and 6 as unreachable.

### 1.2.0 - 2026-12-17

- `help.data.commands` gains the `mcp` value: `nuxt-skills mcp` is now a
  registered command (API §4.11). It is a new enum value a consumer can
  ignore, so this is a minor change.
- No other field, type, order, exit code or error code changed. `mcp` has no
  success envelope: while the server runs, stdout carries JSON-RPC messages
  (§5), and `--json` is rejected with exit 2.

### 1.1.0 - 2026-12-17

- `error.message` encodes the documented printable single-line rule directly
  in the schema: no C0/C1 controls, line/paragraph separators or bidi
  overrides (API §4.0 already required this of every message).
- No field, type, order, exit code or error code changed; every real CLI
  output already satisfied the stricter pattern.

### 1.0.0 - 2026-12-16

- Initial frozen contract for envelope `schemaVersion` `"1"`: the success and
  error envelopes, the data shape and field order of `help`, `version`,
  `init`, `list`, `get`, `search`, `source`, `snapshot`
  (list/show/verify/activate), `update`, `verify` and `doctor`, and the
  error-class table for exit codes 2-6.
