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
| `packages/core/src/index.ts` | Public schema/version, content-model, source-registry, snapshot, config, session, tokenizer and index API of `@nuxt-skills/core` | `packages/core/test/public-api.test.mjs`, `packages/core/test/content.test.mjs`, `packages/core/test/registry.test.mjs`, `packages/core/test/snapshot.test.mjs`, `packages/core/test/session.test.mjs` and `packages/core/test/tokenizer.test.mjs` against the built JS |
| `packages/core/src/types.ts` | Typed domain model for parsed skills, references, ownership and corpora | `npm run typecheck`; consumed by `packages/core/test/content.test.mjs` |
| `packages/core/src/errors.ts` | Stable content error codes and the typed `ContentError` | `packages/core/test/content.test.mjs` asserts codes, fields and the frozen code tuple |
| `packages/core/src/content.ts` | Strict frontmatter subset parser, skill/reference validation, ownership checks and confined corpus loader | `packages/core/test/content.test.mjs` |
| `packages/core/src/hash.ts` | SHA-256 of exact bytes and of normalized text, text/binary classification and content hashing | `packages/core/test/registry.test.mjs`; `npm run typecheck` |
| `packages/core/src/registry.ts` | Documented TOML subset parser, typed source registry and lockfile validation, canonical lock serialization, corpus source resolution and confined locked-content verification | `packages/core/test/registry.test.mjs`; `npm run typecheck` |
| `packages/core/src/json.ts` | Canonical JSON (sorted object keys, explicit array order, finite numbers, prototype-safe keys) and strict duplicate-aware parsing with depth/size limits | `packages/core/test/snapshot.test.mjs`; `npm run typecheck` |
| `packages/core/src/fs-safe.ts` | Confined POSIX-relative paths with an explicit hidden-segment opt-in, symlink refusal, non-blocking bounded no-follow reads, exclusive fsync'd writes that never remove pre-existing files, and atomic no-replace renames | `packages/core/test/snapshot.test.mjs` path, symlink and interruption cases; `packages/core/test/session.test.mjs` hidden-segment cases; `npm run typecheck` |
| `packages/core/src/snapshot.ts` | Canonical snapshot manifest and `sha256:` ID, staging/commit atomicity with pre-publish re-verification, full unit and registry provenance verification, and fixture-corpus builds | `packages/core/test/snapshot.test.mjs`; `scripts/build-snapshot.mjs` and `scripts/verify-snapshot.mjs` |
| `packages/core/src/config.ts` | Deterministic configuration precedence (flags > environment > project > user > defaults), documented default paths, strict TOML subset, confined store paths, origins and the storage-identity hash | `packages/core/test/session.test.mjs`; `npm run typecheck` |
| `packages/core/src/session.ts` | Canonical session document, verified snapshot pinning, strict loading, atomic activation with rollback and the frozen error-to-exit-code mapping | `packages/core/test/session.test.mjs`; `npm run typecheck` |
| `packages/core/src/tokenizer.ts` | Deterministic, locale-independent tokenizer: NFKC normalization, Unicode default case mapping, code-aware identifier splitting with original-token offsets, versioned English stopwords and query-mode filtering | `packages/core/test/tokenizer.test.mjs`; `npm run typecheck` |
| `packages/core/src/index-builder.ts` | Content-addressed inverted index over chunks: sorted documents, terms and postings with per-chunk term frequencies and positions, canonical envelope serialization, strict parsing, limits, ID verification, reconstruction and term lookup | `packages/core/test/tokenizer.test.mjs`; `npm run typecheck` |
| `packages/core/test/content.test.mjs` | Behavioral content-model tests against the built JS: parsing, stable errors, limits, encoding, paths, symlinks, ownership, determinism and inert hostile content | `npm test -w @nuxt-skills/core` |
| `packages/core/test/registry.test.mjs` | Behavioral registry and lockfile tests against the built JS: known SHA-256 vectors, text/binary normalization (LF/CRLF/CR), full schemas, stable error codes, limits, prototype-pollution resistance, path confinement, symlinks, integrity failures and corpus source resolution | `npm test -w @nuxt-skills/core` |
| `packages/core/test/snapshot.test.mjs` | Behavioral snapshot tests against the built JS: canonical JSON vectors, insertion-order invariance with explicit array order, meta independence and exact timestamps, FIFO manifests under a bounded timeout, forged staging, exclusive-write preservation, interrupted staging, concurrent builders, altered bytes and rebuilt IDs, missing/extra units, malformed manifests, symlinks and special files, path attacks, deterministic repeats and real script exit codes | `npm test -w @nuxt-skills/core` |
| `packages/core/test/fixtures/corpus/skills/SKILL.md` | Router fixture with a dispatch table and deliberately overlapping trigger hints | Loaded by `packages/core/test/content.test.mjs` |
| `packages/core/test/fixtures/corpus/skills/nuxt-routing/SKILL.md` | Nuxt routing domain fixture with English/Spanish triggers and topic ownership | Loaded by `packages/core/test/content.test.mjs` |
| `packages/core/test/fixtures/corpus/references/nuxt-routing/pages.md` | Nuxt pages reference fixture with provenance, licence and verification date | Loaded by `packages/core/test/content.test.mjs` |
| `packages/core/test/fixtures/corpus/sources/registry.toml` | Registry fixture: five official Nuxt, Nuxt source, Vue core, Vue docs and Vue Router docs sources | Loaded and validated by `packages/core/test/registry.test.mjs` |
| `packages/core/test/fixtures/corpus/sources/registry.lock.json` | Lockfile fixture generated from the actual fixture content | Re-read, canonicalized and verified by `packages/core/test/registry.test.mjs` |
| `packages/core/test/fixtures/corpus/sources/content/nuxt-docs/docs/getting-started.md` | Locked Nuxt documentation excerpt | Hash verified by the registry suite |
| `packages/core/test/fixtures/corpus/sources/content/nuxt-docs/docs/routing.md` | Locked Nuxt routing excerpt; the suite derives CRLF and CR variants to prove line-ending normalization | Hash verified by the registry suite |
| `packages/core/test/fixtures/corpus/sources/content/nuxt-docs/docs/logo.png` | Locked binary PNG fixture to prove byte-stable binary hashing | Hash verified by the registry suite |
| `packages/core/test/fixtures/corpus/sources/content/nuxt-source/packages/nuxt/src/app/nuxt.ts.txt` | Locked Nuxt core source excerpt (non-runnable extension so the test runner never executes fixtures) | Hash verified by the registry suite |
| `packages/core/test/fixtures/corpus/sources/content/vue-core/packages/runtime-core/src/ref.ts.txt` | Locked Vue core source excerpt (non-runnable extension) | Hash verified by the registry suite |
| `packages/core/test/fixtures/corpus/sources/content/vue-docs/guide/reactivity.md` | Locked Vue documentation excerpt | Hash verified by the registry suite |
| `packages/core/test/fixtures/corpus/sources/content/vue-router-docs/guide/essentials.md` | Locked Vue Router documentation excerpt | Hash verified by the registry suite |
| `packages/core/test/session.test.mjs` | Behavioral config/session tests against the built JS: every precedence layer and override, environment isolation, strict TOML subset, unsafe and symlinked paths, verified pinning, corrupt-session fail-closed, missing snapshot, immutable sessions, rollback, interleaved isolation, concurrent activation convergence and real process exit codes | `npm test -w @nuxt-skills/core` |
| `packages/core/test/tokenizer.test.mjs` | Behavioral tokenizer and index tests against the built JS: cross-process locale/time-zone determinism, identifier-separator equivalence with preserved originals, acronym/digit/Unicode/path/URL cases, stopword policy, empty/huge/hostile inputs, stable posting order, byte-identical rebuilds, file-order independence, canonical serialization, duplicate documents, malformed payloads, limits, ID verification, reconstruction and lookups | `npm test -w @nuxt-skills/core` |
| `packages/core/test/public-api.test.mjs` | Behavioral test of the built core public API | `npm test` |
| `docs/README.md` | Submodule access, initialisation, update and ownership rules | Audit: link check; manual review of commands |
| `docs/public/` | Public documentation submodule (`enerBydev/Nuxt-Super-Skills-docs`) | `git submodule status`; origin is HTTPS; audit of its own manifest |
| `docs/internal/` | Private documentation submodule (`enerBydev/Nuxt-Super-Skills-docs-internal`) | `git submodule status`; origin is SSH; optional for public work |
| `scripts/audit-docs.mjs` | Node-stdlib documentation audit: manifests, links, IDs, placeholders, submodules, secrets | `npm run docs:audit`; malformed-fixture tests |
| `scripts/verify-engines.mjs` | Verifies `engines.node >=22`, the running Node major and `engine-strict` | `node scripts/verify-engines.mjs`; unit and mutation tests in `test/toolchain.test.mjs`; required by the CI policy |
| `scripts/build-snapshot.mjs` | Builds an immutable snapshot from the fixture corpus and registry with JSON output, `node:path` directory naming, safe defaults and stable exit codes (no network) | Executed by `packages/core/test/snapshot.test.mjs`; `node scripts/build-snapshot.mjs --help` |
| `scripts/verify-snapshot.mjs` | Verifies one or every stored snapshot and exits 4 on any integrity failure | Executed by `packages/core/test/snapshot.test.mjs`; `node scripts/verify-snapshot.mjs --help` |
| `test/audit-docs.test.mjs` | Unit tests that mutate a valid fixture and assert each audit error code | `npm test` |
| `test/repo-docs.test.mjs` | Integration tests against the real repository, the audit CLI, the CI policy and the governance documents/templates | `npm test` |
| `test/toolchain.test.mjs` | Workspace, lockfile, strict-config, npm-policy and ESLint-coverage policy tests with mutations | `npm test` |
| `test-support/fixture.mjs` | Builds a valid three-repository fixture and manifest mutation helpers | Exercised by `test/audit-docs.test.mjs` |
