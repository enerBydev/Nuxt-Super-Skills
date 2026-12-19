# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Package versions and content snapshot IDs are independent: a release names
both, and the installed session records both.

## [Unreleased]

- MCP contract `apiVersion` 2.0.0 (major): `-32001` now only reports a
  malformed `protocolVersion` as `PROTOCOL_VERSION_INVALID` (the
  unsupported-revision error and `data.requested` were removed; unknown
  revisions are counter-offered with `2025-11-25`, as the MCP lifecycle
  requires), and `get_doc` responses are bounded at 1 MiB
  (`DOCUMENT_TOO_LARGE`) with the content returned once in
  `structuredContent`. The core public API (`1.3.0`) and the CLI contract
  (`1.4.0`) keep their own histories; this wave only moves the MCP contract.

## [0.1.0] - 2026-12-19

First release candidate of the MVP: the portable Nuxt fullstack skill pack,
the `nuxt-skills` CLI, the read-only MCP server and the host adapters, built
on `@nuxt-skills/core`.

Status: **release candidate**. The `v0.1.0` annotated tag and the npm
publication are created on `main` after the promotion decision; no package is
in the npm registry yet (ISS-M4-008). The five publishable packages and every
internal dependency range are `0.1.0`.

Release snapshot: `sha256:00803f06510ca7bc439da3c3031ca73d3235ca3e2728e40064d2ab175e7f0322`
(the canonical pack snapshot built from this repository's `skills/`,
`references/` and `sources/` and shipped by `@nuxt-skills/content`). The
snapshot is named by the release notes and pinned by the installed session;
it is independent of the package version. The fixture snapshot
`sha256:5fe2ea3927b5c7563a9aa03800bbaceb9551356b46ac97f6ee423c25eb8e9578` is
**test-only**: it belongs to the synthetic fixture corpus used by the core
suites and the ISS-M4-008 rollback drill, and it is never the release content.

Rollback: `nuxt-skills snapshot activate <previous-id>` (or reinstall the
previous package version with `npm install -g @nuxt-skills/cli@<previous>`).
`activate` writes the session pin but never rewrites `nuxt-skills.toml`: after
a rollback, realign the managed `snapshot` assignment (for example
`nuxt-skills init --force --snapshot <previous-id>`) before querying.
`0.1.0` is the first release, so there is no published previous snapshot ID to
name; the ISS-M4-008 drill builds a previous fixture and proves the rollback
against it.

Known limitations:

- The tag, the npm publication and the npm trusted-publisher configuration are
  remote steps that happen after promotion; the workflow has not run on GitHub
  Actions and the publish path is unexecuted.
- npm only lets a trusted publisher be configured for a package that already
  exists: the first publish of each of the five packages needs a maintainer
  credential once, outside the workflow, and then OIDC trusted publishing
  replaces it.
- The packaged content is the eight-domain skill pack of this repository,
  shipped as the verified canonical snapshot by `@nuxt-skills/content`, not a
  complete upstream Nuxt corpus. The fixture snapshot is test-only.
- Host support is L2 only for Claude Code; OpenCode is L1, Codex and Gemini
  are L0 and no host reaches L3.
- Only Linux is a support claim: the advisory macOS and Windows CI legs are
  red and untriaged.
- `docs/internal` is private and needs SSH for the strict documentation audit.
- npm has no transactional multi-package publish, so a partial publish is
  recovered with a fixed version, never a silent rebuild.

### Added

- `@nuxt-skills/content`: the verified canonical snapshot bundle (manifest,
  meta, units, sources registry/lock/content) plus the generated entry point
  exporting its ID and directory. `nuxt-skills init` installs it when no
  snapshot is configured and `nuxt-skills update` installs it when
  `--bundle` is omitted, so a clean `npm install` of the published tarballs is
  enough to query offline.
- `scripts/build-content-package.mjs` and its reproducibility check: the same
  version produces the same content tarball (checksum compared across two
  builds), and `test/content-distribution.test.mjs` proves it.
- `scripts/e2e-content-install.mjs`: packs every workspace, installs only the
  tarballs into a temporary prefix with a clean HOME and runs `init` +
  `search` offline (inside `unshare -rn` when available).
- The MVP surface across M1–M4: the content model and registry, immutable
  snapshots with session pinning, deterministic lexical retrieval, packing and
  provenance; the `nuxt-skills` CLI (init, list, get, search, source,
  snapshot, update, verify, doctor, adapter, mcp); the read-only MCP server;
  the OpenCode, Claude Code, Codex CLI and Gemini CLI adapters; local-first
  observability; the offline benchmark; the host matrix and the
  documentation federation.
- Manual release workflow (`.github/workflows/release.yml`) with SemVer and
  package-version validation, a clean-tree guard, workspace packing,
  `SHA256SUMS`, a dependency-ordered `PUBLISH-ORDER`, SLSA-style build
  provenance and a protected, OIDC-only publish job.
- Offline release check (`scripts/release-check.mjs`) and its tests: it
  validates the version, package metadata and packed entry points, refuses a
  dirty worktree, packs every publishable package into a temporary directory,
  writes `SHA256SUMS` and proves the checksum file matches the tarballs byte
  for byte.
- Scripted rollback drill (`scripts/rollback-drill.mjs`, `npm run release:drill`):
  install a previous fixture snapshot, upgrade to the verified candidate,
  query the new content, roll back with `snapshot activate`, prove the old
  content is served again byte for byte and record the session bytes at every
  step.
- `CHANGELOG.md` (this file) with the release snapshot, limitations and
  rollback procedure.
- Publishable package metadata: `@nuxt-skills/core` is no longer private and
  every published package declares `files`, `exports`, `engines.node` and
  `publishConfig.access: public`.
- `@nuxt-skills/adapters` ships its `README.md` and MIT `LICENSE`.

### Changed

- Root and workspace package versions, `package-lock.json` and every internal
  dependency range move from `0.0.0` to `0.1.0`. The CLI and MCP advertised
  versions follow their package version.
- Contract versions: core public API `1.3.0`, CLI contract `1.4.0` and
  MCP contract `2.0.0` (major: the post-review hardening wave described in
  [Unreleased]). The package versions they report move to `0.1.0`.

### Fixed

- The release check asserts that every tarball contains each declared export,
  main, types and bin entry, so a package.json-only tarball fails.
- Release tests resolve the npm shim on Windows instead of assuming `npm`.
- `init` no longer stops at `USAGE_SNAPSHOT_REQUIRED` on a clean install: it
  verifies, installs and pins the bundled canonical snapshot (or an explicit
  `--bundle`), and `update` resolves the same bundle offline instead of
  reporting that installing from the package is unavailable.
- The publish job verifies attestations with an explicit `GH_TOKEN` and
  `attestations: read`, requires an annotated tag, is gated at job level on
  `main`, and uses a per-run artifact name.

[Unreleased]: https://github.com/enerBydev/Nuxt-Super-Skills/commits/main
[0.1.0]: https://github.com/enerBydev/Nuxt-Super-Skills/releases/tag/v0.1.0
