# File manifest

Every tracked file in the main repository, with its purpose and verification.
The documentation audit (`npm run docs:audit`) fails if a file is missing here
or an entry does not exist. Submodule contents are inventoried by their own
`FILE-MANIFEST.md`.

| Path | Purpose | Verification |
| --- | --- | --- |
| `.gitignore` | Excludes generated snapshots, builds, reports and local state | `git status --short` stays clean after a build |
| `.gitmodules` | Pins the public (HTTPS) and private (SSH) documentation submodules | Audit: submodule mapping; `git submodule status` |
| `.github/workflows/docs.yml` | Documentation CI: Node 22, public submodule only, `npm test` and the public audit | Workflow-policy tests in `test/repo-docs.test.mjs`; remote `docs` check after rollout |
| `AGENTS.md` | Development rules for agents: canonical vs generated, commands, workflow, DoD | Audit: link and reachability; reviewed with each workflow change |
| `CODEOWNERS` | Default code owner for every path | GitHub review routing; static test in `test/repo-docs.test.mjs` |
| `LICENSE` | MIT licence for the main repository | Referenced from README; reviewed by maintainers |
| `README.md` | Current reality, architecture brief, repository map and links | Audit: link and reachability |
| `FILE-MANIFEST.md` | This inventory | Audit: every file listed exactly once |
| `package.json` | No-dependency scripts for tests and documentation audit | `npm test`; `npm run docs:audit` |
| `docs/README.md` | Submodule access, initialisation, update and ownership rules | Audit: link check; manual review of commands |
| `docs/public/` | Public documentation submodule (`enerBydev/Nuxt-Super-Skills-docs`) | `git submodule status`; origin is HTTPS; audit of its own manifest |
| `docs/internal/` | Private documentation submodule (`enerBydev/Nuxt-Super-Skills-docs-internal`) | `git submodule status`; origin is SSH; optional for public work |
| `scripts/audit-docs.mjs` | Node-stdlib documentation audit: manifests, links, IDs, placeholders, submodules, secrets | `npm run docs:audit`; malformed-fixture tests |
| `test/audit-docs.test.mjs` | Unit tests that mutate a valid fixture and assert each audit error code | `npm test` |
| `test/repo-docs.test.mjs` | Integration tests against the real repository and the audit CLI | `npm test` |
| `test-support/fixture.mjs` | Builds a valid three-repository fixture and manifest mutation helpers | Exercised by `test/audit-docs.test.mjs` |