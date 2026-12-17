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

The contract test also proves the guard works: an in-suite mutation removes a
field, renames one, adds an undocumented one and changes a code; each must be
rejected. The error table requires every exit class 2-6 of every command to be
either executed or documented as unreachable.

## History

### 1.0.0 - 2026-12-16

- Initial frozen contract for envelope `schemaVersion` `"1"`: the success and
  error envelopes, the data shape and field order of `help`, `version`,
  `init`, `list`, `get`, `search`, `source`, `snapshot`
  (list/show/verify/activate), `update`, `verify` and `doctor`, and the
  error-class table for exit codes 2-6.
