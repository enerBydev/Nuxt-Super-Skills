# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Package versions and content snapshot IDs are independent: a release names
both, and the installed session records both.

## [Unreleased]

Current package version: `0.0.0` (unreleased). Nothing has been published to
the npm registry yet; the release workflow runs as a dry run by default.

### Added

- Manual release workflow (`.github/workflows/release.yml`) with SemVer and
  package-version validation, a clean-tree guard, workspace packing,
  `SHA256SUMS`, a dependency-ordered `PUBLISH-ORDER`, SLSA-style build
  provenance and a protected, OIDC-only publish job.
- Offline release check (`scripts/release-check.mjs`) and its tests: it
  validates the version and package metadata, refuses a dirty worktree, packs
  every publishable package into a temporary directory, writes `SHA256SUMS`
  and proves the checksum file matches the tarballs byte for byte.
- `CHANGELOG.md` (this file) with the release snapshot, limitations and
  rollback procedure.
- Publishable package metadata: `@nuxt-skills/core` is no longer private and
  every published package declares `files`, `exports`, `engines.node` and
  `publishConfig.access: public`.

### Release information

Release version: `0.0.0` (unreleased; the first real release is planned as
`v0.1.0` in ISS-M4-008).

- Snapshot ID: `sha256:5fe2ea3927b5c7563a9aa03800bbaceb9551356b46ac97f6ee423c25eb8e9578`
  (the verified fixture-corpus snapshot; package and snapshot versions are
  independent).
- Rollback: `nuxt-skills snapshot activate <previous-id>`

Known limitations (summary):

- `0.0.0` is not a release: no package is on the npm registry and no tag
  exists. The workflow has not run on GitHub Actions yet.
- The packaged content is the initial six-domain skill pack plus the fixture
  corpus snapshot, not a complete upstream Nuxt documentation corpus.
- Host support is limited: Claude Code is recorded at L2; the other hosts stay
  at L0/L1; no host is claimed at L3.
- Only Linux is a support claim. The advisory macOS and Windows CI legs are
  currently red (65 and 82 failures) and have not been triaged.
- `docs/internal` is private; the strict documentation audit needs SSH access.
- A real publish needs the npm trusted publisher configured per package and
  the `npm-release` environment protection; those are remote settings, not
  repository files. npm has no transactional multi-package publish, so a
  partial publish is recovered by publishing a fixed version or following the
  npm unpublish policy.
