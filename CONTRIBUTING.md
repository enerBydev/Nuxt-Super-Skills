# Contributing

Thanks for contributing to Nuxt Super Skills. This guide covers the current M5
repository state: documentation, the documentation audit, repository
governance, the npm workspace toolchain, the canonical skill pack and the
offline runtime (core, CLI, MCP server and host adapters). The packages are
built from this repository; nothing is published to npm yet, so do not
document planned commands as if they worked.

## Before you start

- Read [README.md](README.md), [AGENTS.md](AGENTS.md) and the public
  architecture and requirements:
  <https://github.com/enerBydev/Nuxt-Super-Skills-docs>.
- Search open and closed issues before opening a new one.
- One issue per change. Use the [issue template](.github/ISSUE_TEMPLATE/issue.md)
  and keep the canonical `ISS-M<phase>-<NNN>` ID in the title and body.
- Security problems never go in a public issue: follow [SECURITY.md](SECURITY.md).

## Environment

- Node.js 22 or newer (`node --version`) and npm.
- Git with submodule support. SSH is only needed for the private documentation.
- The workspace has pinned development dependencies (TypeScript and ESLint) and
  zero runtime dependencies. Run `npm ci` from the lockfile; do not use
  `npm install` and never add a runtime dependency without an ADR.

Clone and initialize only the public documentation (no private credentials):

```bash
git clone https://github.com/enerBydev/Nuxt-Super-Skills.git
cd Nuxt-Super-Skills
git submodule update --init docs/public
```

Maintainers with access to the private documentation initialize it over SSH:

```bash
git submodule update --init docs/internal
```

Public work must never require `docs/internal`: `npm test`,
`npm run docs:audit:public` and the public CI workflow run without it. See
[docs/README.md](docs/README.md) for submodule access and pinning. Never put a
token, key or private content in `.gitmodules`, a document, a test or a log.

## Dependencies, licences and secrets

The workspace has **zero runtime dependencies**, and the documentation audit
reports zero external production dependencies. That is the default, not a
temporary state:

- **Adding a runtime dependency requires all of**: an ADR (public, under
  `docs/public/adr/`), an SPDX licence that the allowlist accepts, a written
  size and security justification in the PR, and a pinned exact version
  (`save-exact`, committed lockfile). A dependency without an ADR is rejected
  even if it is small.
- **Development dependencies** are pinned exact and locked. Adding, removing
  or updating one is a reviewed change with `npm ci`, the licence check and
  the `npm audit` output in the PR.
- **Licence check.** `npm run licenses:check` (`scripts/check-licenses.mjs`)
  reads every entry in `package-lock.json`, development dependencies included,
  and blocks on anything outside the allowlist: MIT, ISC, BSD-2-Clause,
  BSD-3-Clause, Apache-2.0, CC0-1.0, CC-BY-4.0 (documentation) and
  BlueOak-1.0.0 (permissive, OSI-approved, transitive ESLint dependency).
  MPL-2.0 needs a recorded justification. Unknown, missing or disallowed is a
  failure, never a warning.
- **Secrets.** No token, key, password or private content in any repository,
  workflow, lockfile, test or log. The documentation audit scans tracked files
  for high-confidence patterns; a finding blocks and is reported by path and
  line, never by value.

## One issue, one branch, one worktree, one PR

Work is never committed directly to `main` or `develop`. Both are protected:
changes enter through a pull request, the `docs` check must pass, and
force-pushes and branch deletion are rejected.

1. Create `issue-<github-number>-<slug>` from the current `develop`.
2. Use a dedicated worktree; never use the maintainer's main worktree.

```bash
git fetch origin
git worktree add ../Nuxt-Super-Skills-worktrees/issue-<n>-<slug> \
  -b issue-<n>-<slug> origin/develop
cd ../Nuxt-Super-Skills-worktrees/issue-<n>-<slug>
git submodule update --init docs/public
```

3. One issue owns the branch. Do not reuse it for another issue.
4. Each documentation submodule gets its own `issue-<n>-<slug>` branch and PR.
5. `staging` is temporary and on demand: it is created from a release
   candidate, receives no feature work and is deleted after promotion or
   rejection. There is no permanent `staging` branch.

## Commits

Use [Conventional Commits](https://www.conventionalcommits.org/) in English:
`feat`, `fix`, `docs`, `test`, `ci`, `chore`, `refactor`, `build`. Keep one
logical change per commit and do not mix public docs, private docs and code when
they can be separated.

Add OMC trailers when they carry real context:

```text
docs(governance): add contribution and security policies

Constraint: Public work must not require the private documentation repository
Rejected: Publish the security policy only after M4 | reporters need a channel now
Directive: Repin submodule gitlinks only after the docs PR is merged
Confidence: high
Scope-risk: narrow
Not-tested: GitHub private vulnerability reporting is enabled on the remote
```

`Not-tested` is mandatory when something was not verified. Never omit it to
look green, and never claim a result you did not execute.

## Documentation changes and gitlink order

Public docs live in `docs/public`; private engineering docs live in
`docs/internal`. Each document has exactly one home. Never edit a submodule
file from the main repository.

1. Change the documentation repository on its issue branch, commit, push and
   open its PR.
2. Merge the documentation PR.
3. In the main repository, update the gitlink to the merged commit.
4. Commit the gitlink with the related main-repository change and open the main
   PR.

A gitlink must not point at an unmerged branch tip in a PR that will be
integrated. The orchestrator repins gitlinks to merged documentation commits
before promotion.

## Pull requests

Open the PR against `develop`. `main` receives release PRs only. Fill in the
[pull request template](.github/pull_request_template.md); a PR without evidence
is not reviewed. It must include:

- the linked issue and canonical `ISS-M...` ID;
- scope and affected repositories (main, `docs/public`, `docs/internal`);
- new or changed files and manifest updates;
- exact commands and their results;
- functional evidence, not only a green test count;
- limitations and `Not-tested`;
- developer/evaluator handoff;
- documentation PR and gitlink order;
- privacy/security notes and rollout/rollback when relevant.

## Independent SubQ developer/evaluator loop

Every issue runs an independent SubQ developer/evaluator loop:

- The developer implements, tests and records evidence.
- The evaluator reproduces the work, attacks it against the issue contract and
  does not edit the implementation.
- The same agent cannot be developer and evaluator in the same cycle.
- Findings carry a severity: blocking, critical, high, medium or low. A cycle
  does not close with an open blocking, critical or high finding.
- Repeat developer → evaluator until no blocking finding remains, then open the
  PR.
- Evidence, limitations and exact commands go to the PR and to the internal
  evaluation log.

## Tests and audits

Run from the worktree root:

```bash
npm ci                         # install the locked development toolchain
npm run build                  # build core, MCP, adapters and CLI into packages/*/dist
npm test                       # build, then node --test
npm run typecheck              # tsc --noEmit for core, MCP, adapters and CLI
npm run lint                   # eslint .
npm run docs:audit             # main + public + internal when present
npm run docs:audit:public      # public-only; never reads docs/internal
npm run docs:audit:strict      # requires docs/internal
node scripts/audit-docs.mjs --json
git diff --check
git status --short
git submodule status
```

In a public-only checkout exactly one test is skipped: the integration test that
requires `docs/internal`. The skip is explicit and expected, and
`docs:audit:strict` cannot run there. Report the exact commands and output in
the PR.

## Manifests and documentation

Every tracked file appears exactly once in its repository's
`FILE-MANIFEST.md`, and every manifest entry exists. Add or remove manifest rows
in the same change as the file. Documentation must be reachable from the README
and must not contain a pending-work marker or a planned feature presented as
available. User-facing behavior goes to `docs/public`; evidence and operating
detail go to `docs/internal`.

## Labels

Work is classified with M0–M5 milestone labels, `type:*` and `priority:*`;
existing `phase-*`, `orchestration`, `quality`, `documentation` and
`security` labels remain. The internal operations protocol holds the exact
catalog and rollout commands.

## Definition of done

- [ ] Issue acceptance criteria are met with executed evidence.
- [ ] `npm test` passes.
- [ ] `npm run docs:audit` passes; `--require-internal` when internal docs changed.
- [ ] `git diff --check` is clean.
- [ ] Every added or changed file is reflected in the manifest.
- [ ] No pending-work marker, stub or planned feature presented as available.
- [ ] No secret or private content in a public repository.
- [ ] Documentation submodule commits are pushed and gitlinks are repinned after merge.
- [ ] The independent evaluator has no open blocking, critical or high finding.
- [ ] Evidence, limitations and exact commands are in the PR and `EVALUATION-LOG.md`.

## Honest limitations

- The runtime exists as source and built workspace packages
  (`@nuxt-skills/core`, the `nuxt-skills` CLI, the read-only MCP server and the
  host adapters) with zero runtime dependencies, but nothing is published to
  npm: the `0.1.0` release candidate still needs the remote release steps and
  `v0.1.0` is not tagged.
- `docs/internal` is private and optional; only maintainers can run the strict audit.
- With a single GitHub identity, GitHub cannot enforce an independent approval.
  The developer/evaluator loop is procedural and recorded in the internal
  evaluation log.
- Branch protection, labels and private vulnerability reporting are remote
  settings applied and verified by the orchestrator, not repository files.
- Local evidence is Linux. The `ci` matrix runs Linux (blocking) plus macOS
  and Windows (advisory); the advisory legs are currently red until triaged, so
  only Linux is a support claim.
