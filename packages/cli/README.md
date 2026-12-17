# @nuxt-skills/cli

The `nuxt-skills` command line interface for Nuxt Super Skills. It parses
arguments, renders the versioned JSON envelope or human output, maps errors to
the frozen exit codes and runs the commands over `@nuxt-skills/core`.

Node.js 22 or newer, ESM only. The only runtime dependency is the matching
`@nuxt-skills/core` version; there are no external production dependencies.

## Status

The M2 CLI is implemented: `init`, `list`, `get`, `search`, `source`,
`snapshot`, `update`, `verify` and `doctor`, plus the global
`--help`/`--version` surface. The first npm release is planned with the M4
release; until then the tarball is built from the repository.

## Install

```bash
# From the repository: build both workspace packages and pack their tarballs
npm ci
npm run build
mkdir -p dist-pack
npm pack -w @nuxt-skills/core --pack-destination ./dist-pack
npm pack -w @nuxt-skills/cli --pack-destination ./dist-pack

# Install the two tarballs together into a prefix (a registry release
# resolves @nuxt-skills/core automatically)
npm install --prefix /tmp/nuxt-skills ./dist-pack/*.tgz
/tmp/nuxt-skills/node_modules/.bin/nuxt-skills --version
```

The CLI declares `@nuxt-skills/core` as its only runtime dependency. The
tarball is not bundled with core: core is a separately versioned release
artifact, so a registry install resolves the matching version and the local
smoke test installs both tarballs in one `npm install`.

## Use

```bash
nuxt-skills --help
nuxt-skills --version
nuxt-skills init
nuxt-skills list --kind skill
nuxt-skills search "routing"
nuxt-skills --json doctor
```

Every command accepts `--json` and emits the frozen envelope schema
version 1. Exit codes are `0` success, `2` usage, `3` not found,
`4` integrity, `5` unavailable and `6` protocol; `1` is an internal error.
Run `nuxt-skills --help` for the full global option list.

## What the package ships

The tarball contains only the compiled `dist/` JavaScript and declaration
files (no source maps), `README.md`, `LICENSE` and `package.json`. The
contract documents under `contracts/v1/` are not shipped: they are consumed
by the contract test suite, not by the runtime. Tests, fixtures, TypeScript
sources, `tsconfig.json` and internal documentation are never packed.

## Platform support

The runtime targets Linux, macOS and Windows on Node.js 22 or newer, and every
serialized path uses `/` on every platform (`toPosixPath` in the core).
Executed evidence in this repository is Linux-only. Windows path handling is
covered by a unit test of the normalization helper with `path.win32` inputs
and a static check that no serialization site interpolates native separators;
Windows and macOS runtime behavior is reasoned, not executed. See
`docs/public/TESTING.md` in the documentation repository.

## Documentation

- API and CLI contract: <https://github.com/enerBydev/Nuxt-Super-Skills-docs/blob/main/API.md>
- Testing and platform evidence: <https://github.com/enerBydev/Nuxt-Super-Skills-docs/blob/main/TESTING.md>
- Repository: <https://github.com/enerBydev/Nuxt-Super-Skills>

## Licence

MIT. See `LICENSE`.
