# File manifest

Every tracked file in the main repository, with its purpose and verification.
The documentation audit (`npm run docs:audit`) fails if a file is missing here
or an entry does not exist. Submodule contents are inventoried by their own
`FILE-MANIFEST.md`.

| Path | Purpose | Verification |
| --- | --- | --- |
| `.editorconfig` | UTF-8, LF and final-newline defaults for editors | `test/toolchain.test.mjs` asserts the normalization settings |
| `.gitattributes` | Repository-wide LF normalization and binary/lockfile treatment | `test/toolchain.test.mjs`; `git diff --check` |
| `.gitignore` | Excludes generated snapshots, builds, reports and local state | `git status --short` stays clean after a build |
| `.gitmodules` | Pins the public (HTTPS) and private (SSH) documentation submodules | Audit: submodule mapping; `git submodule status` |
| `.npmrc` | Reproducible, engine-strict, script-free installs | `test/toolchain.test.mjs`; `npm ci` |
| `.github/ISSUE_TEMPLATE/issue.md` | Issue template: canonical ID, scope, dependencies, acceptance, evidence, risks and out-of-scope | Governance-template tests in `test/repo-docs.test.mjs`; issue creation reviewed |
| `.github/pull_request_template.md` | PR template: linked issue, scope, repos, manifests, exact commands, functional evidence, limits, handoffs, gitlink order, privacy, rollback | Governance-template tests in `test/repo-docs.test.mjs`; checklist reviewed by the orchestrator |
| `.github/workflows/docs.yml` | Documentation and toolchain CI: Node 22, public submodule only, `npm ci`, build, test, typecheck, lint and the public audit | Workflow-policy tests in `test/repo-docs.test.mjs`; remote `docs` check after rollout |
| `AGENTS.md` | Development rules for agents: canonical vs generated, commands, workflow, DoD | Audit: link and reachability; reviewed with each workflow change |
| `CODEOWNERS` | Default code owner for every path | GitHub review routing; static test in `test/repo-docs.test.mjs` |
| `CONTRIBUTING.md` | Environment setup, public/private docs, branches, worktrees, commits, docs order, tests, dev/eval loop and definition of done | Audit: link and reachability; governance tests in `test/repo-docs.test.mjs` |
| `SECURITY.md` | Private reporting through GitHub Security Advisories, information to provide, coordinated disclosure, scope and safe harbor | Governance tests in `test/repo-docs.test.mjs`; remote reporting availability verified by the orchestrator |
| `LICENSE` | MIT licence for the main repository | Referenced from README; reviewed by maintainers |
| `README.md` | Current reality, architecture brief, repository map and links | Audit: link and reachability |
| `FILE-MANIFEST.md` | This inventory | Audit: every file listed exactly once |
| `package.json` | npm workspace, root scripts, Node engine and pinned development dependencies | `npm ci`; `npm test`; `test/toolchain.test.mjs` |
| `package-lock.json` | Reproducible dependency tree with no production dependency | `npm ci`; `test/toolchain.test.mjs` lockfile policy |
| `tsconfig.base.json` | Shared strict TypeScript options (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`) | `npm run typecheck`; `test/toolchain.test.mjs` strict-flag policy |
| `eslint.config.js` | ESLint flat config covering JS/MJS and TypeScript source | `npm run lint`; `test/toolchain.test.mjs` checks real coverage with the ESLint API |
| `packages/core/package.json` | Core package metadata, exports, engine and build/test scripts | `npm run build -w @nuxt-skills/core`; `test/toolchain.test.mjs` |
| `packages/core/tsconfig.json` | Core build config extending the shared strict base | `npx tsc -p packages/core --noEmit` |
| `packages/core/src/index.ts` | Public schema/version and content-model API of `@nuxt-skills/core` | `packages/core/test/public-api.test.mjs` and `packages/core/test/content.test.mjs` against the built JS |
| `packages/core/src/types.ts` | Typed domain model for parsed skills, references, ownership and corpora | `npm run typecheck`; consumed by `packages/core/test/content.test.mjs` |
| `packages/core/src/errors.ts` | Stable content error codes and the typed `ContentError` | `packages/core/test/content.test.mjs` asserts codes, fields and the frozen code tuple |
| `packages/core/src/content.ts` | Strict frontmatter subset parser, skill/reference validation, ownership checks and confined corpus loader | `packages/core/test/content.test.mjs` |
| `packages/core/test/content.test.mjs` | Behavioral content-model tests against the built JS: parsing, stable errors, limits, encoding, paths, symlinks, ownership, determinism and inert hostile content | `npm test -w @nuxt-skills/core` |
| `packages/core/test/fixtures/corpus/skills/SKILL.md` | Router fixture with a dispatch table and deliberately overlapping trigger hints | Loaded by `packages/core/test/content.test.mjs` |
| `packages/core/test/fixtures/corpus/skills/nuxt-routing/SKILL.md` | Nuxt routing domain fixture with English/Spanish triggers and topic ownership | Loaded by `packages/core/test/content.test.mjs` |
| `packages/core/test/fixtures/corpus/references/nuxt-routing/pages.md` | Nuxt pages reference fixture with provenance, licence and verification date | Loaded by `packages/core/test/content.test.mjs` |
| `packages/core/test/public-api.test.mjs` | Behavioral test of the built core public API | `npm test` |
| `docs/README.md` | Submodule access, initialisation, update and ownership rules | Audit: link check; manual review of commands |
| `docs/public/` | Public documentation submodule (`enerBydev/Nuxt-Super-Skills-docs`) | `git submodule status`; origin is HTTPS; audit of its own manifest |
| `docs/internal/` | Private documentation submodule (`enerBydev/Nuxt-Super-Skills-docs-internal`) | `git submodule status`; origin is SSH; optional for public work |
| `scripts/audit-docs.mjs` | Node-stdlib documentation audit: manifests, links, IDs, placeholders, submodules, secrets | `npm run docs:audit`; malformed-fixture tests |
| `scripts/verify-engines.mjs` | Verifies `engines.node >=22`, the running Node major and `engine-strict` | `node scripts/verify-engines.mjs`; unit and mutation tests in `test/toolchain.test.mjs`; required by the CI policy |
| `test/audit-docs.test.mjs` | Unit tests that mutate a valid fixture and assert each audit error code | `npm test` |
| `test/repo-docs.test.mjs` | Integration tests against the real repository, the audit CLI, the CI policy and the governance documents/templates | `npm test` |
| `test/toolchain.test.mjs` | Workspace, lockfile, strict-config, npm-policy and ESLint-coverage policy tests with mutations | `npm test` |
| `test-support/fixture.mjs` | Builds a valid three-repository fixture and manifest mutation helpers | Exercised by `test/audit-docs.test.mjs` |
