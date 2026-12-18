# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Package versions and content snapshot IDs are independent: a release names
both, and the installed session records both.

## [Unreleased]

Current package version: `0.0.0` (unreleased). Nothing has been published to
the npm registry yet; the release workflow runs as a dry run by default.

Release snapshot: `sha256:5fe2ea3927b5c7563a9aa03800bbaceb9551356b46ac97f6ee423c25eb8e9578`
(the verified fixture-corpus snapshot). Rollback: there is no previous release
yet, so there is no previous snapshot ID to activate; once a release exists,
roll back with `nuxt-skills snapshot activate <previous-id>`.

Known limitations: `0.0.0` is not a release and no tag exists; the packaged
content is the initial six-domain skill pack plus the fixture snapshot, not a
complete upstream Nuxt corpus; host support is L2 only for Claude Code (L0/L1
elsewhere, no L3); only Linux is a support claim (the advisory macOS and
Windows CI legs are red and untriaged); `docs/internal` is private and needs
SSH for the strict audit; the first real publish must bootstrap each package
with a maintainer credential before npm trusted publishing can be configured
(planned for ISS-M4-008), and npm has no transactional multi-package publish.

### Added

- Manual release workflow (`.github/workflows/release.yml`) with SemVer and
  package-version validation, a clean-tree guard, workspace packing,
  `SHA256SUMS`, a dependency-ordered `PUBLISH-ORDER`, SLSA-style build
  provenance and a protected, OIDC-only publish job.
- Offline release check (`scripts/release-check.mjs`) and its tests: it
  validates the version, package metadata and packed entry points, refuses a
  dirty worktree, packs every publishable package into a temporary directory,
  writes `SHA256SUMS` and proves the checksum file matches the tarballs byte
  for byte.
- `CHANGELOG.md` (this file) with the release snapshot, limitations and
  rollback procedure.
- Publishable package metadata: `@nuxt-skills/core` is no longer private and
  every published package declares `files`, `exports`, `engines.node` and
  `publishConfig.access: public`.
- `@nuxt-skills/adapters` now ships its `README.md` and MIT `LICENSE`.

### Fixed

- The release check asserts that every tarball contains each declared export,
  main, types and bin entry, so a package.json-only tarball fails.
- Release tests resolve the npm shim on Windows instead of assuming `npm`.
- The publish job verifies attestations with an explicit `GH_TOKEN` and
  `attestations: read`, requires an annotated tag, is gated at job level on
  `main`, and uses a per-run artifact name.

[Unreleased]: https://github.com/enerBydev/Nuxt-Super-Skills/commits/main
