# Nuxt Super Skills

Universal, versioned Nuxt fullstack knowledge skills, CLI and MCP for AI
agents.

## Status

**M5: v0.1.0 release candidate; v1.0 readiness review NO-GO.** The npm workspace, the strict TypeScript
and ESLint toolchain and `@nuxt-skills/core` exist. The core contains the
schema/version contract, the content model that parses and loads skills and
references, the source registry that validates provenance declarations,
lockfiles and locked content, the immutable snapshot store that
canonicalizes manifests, writes atomically and verifies content-addressed
snapshots, the configuration resolver and project-local session pinning
that verify a snapshot before activating it, the deterministic tokenizer
and content-addressed inverted index, the strict query parser with
versioned BM25 ranking, deterministic token-budget packing with
provenance, provenance resolution that turns a source ID into a
canonical record and a stable citation, and a determinism suite that runs the
full offline pipeline in separate processes under different locales, time
zones and file creation orders and compares raw output bytes. The Nuxt skill package (router, eight domain skills, eight references,
source registry and lockfile) is canonical content in this repository. The
runtime CLI has eleven commands: `init` (create the
project configuration and session pin offline; it installs the bundled
canonical snapshot when nothing is pinned), `list`, `get` and `search`
(consume the session-pinned snapshot), `source` (the pinned provenance
record and its derived units), `snapshot` (`list`, `show`, `verify` and
`activate`), `update` (install a verified snapshot from a local bundle or
the installed content package, optionally activating it), `verify` (check the pinned snapshot or every
installed one), `doctor` (read-only environment diagnosis with exact
remediation commands) and `adapter` (detect, plan, install and uninstall the
host integration surfaces) and `mcp` (start the read-only MCP server over
stdio); the ten non-protocol commands emit human or `--json` output. The CLI output
contract (envelope, per-command data shapes, field order and error classes)
is frozen and tested against checked-in JSON Schema documents. M3-001 adds
the read-only MCP server (`@nuxt-skills/mcp`, started by
`nuxt-skills mcp`): JSON-RPC 2.0 over stdio with newline-delimited framing,
bounded parsing, MCP version negotiation and tools/resources capabilities.
M3-002 pins the session snapshot at startup and registers six read-only
tools (`search_docs`, `get_doc`, `list_skills`, `list_sources`,
`get_source`, `snapshot_info`). M3-003 serves the pinned snapshot as
`nuxt-skills://` MCP resources (skill and reference documents, source
provenance records and the snapshot manifest). M3-004 proves determinism and
isolation: byte-identical repeats within and across processes, one pinned
snapshot per server with cross-process isolation, four concurrent requests
without mixing and JSON-RPC correlation by id. M3-005 hardens the protocol
against adversarial input: depth is scanned before parsing, request-controlled
names are echoed bounded, and an adversarial suite covers oversized lines,
queries, URIs and resources, timeouts, concurrent floods and prompt injection.
M4-005 adds the offline benchmark and its ratio gate: `scripts/benchmark.mjs`
measures the hot paths over the fixture corpus with two interleaved lanes,
records p50/p95/p99, the load average and a measured noise floor, registers a
baseline only after three valid runs, and fails CI on a p50 ratio at or above
1.20. The registered baseline is `benchmark/baseline.json`. M4-006 completes
the security review: the final threat model is in `SECURITY.md`, the lockfile
licence scan (`scripts/check-licenses.mjs`) runs in CI over development
dependencies too, and the secret scan of the three repositories and their
history is clean. M5-003 adds the offline retrieval evaluation harness
(`scripts/eval.mjs`): a reviewed golden query set, a separate holdout set
with its own baseline, recall@k, precision@k, nDCG@10 and MRR, three-run
determinism and a registered baseline that blocks a ranking change until a
review note accepts it. The harness indexes through the same shared
retrieval pipeline as the CLI and MCP server, `--accept` refuses a metric
below the previous baseline without a recorded `--override`, and the
`eval` CI job gates both sets on Linux. The registered baselines are
`eval/baseline.json` and `eval/baseline-holdout.json`. M5-004 adds the reproducible quality dashboard
(`scripts/coverage-report.mjs`): it aggregates the coverage artifact, the
evaluation baseline, the benchmark baseline and the CLI/MCP/adapter error-class
inventories into one deterministic Markdown and JSON report, with a `--check`
drift gate and an explicit ratchet decision that stays pending until three
consecutive green runs exist. The workspace still has zero runtime
dependencies. M5-005 expands the pack to eight domains; M5-006 and M5-007 record the no-go decisions for a cloud mirror (ADR-0013) and a runtime multi-agent orchestration (ADR-0014); the v1.0 readiness review concludes NO-GO with owner-assigned blockers, so v1.0 is not declared.

| Capability | State |
| --- | --- |
| Federated public/private documentation | Available in this repository |
| Architecture, requirements, API and testing contracts | Available (specified) |
| Executable documentation audit with `node:test` | Available |
| Strict TypeScript workspace and ESLint flat config | Available in this repository |
| `@nuxt-skills/core` schema/version contract | Available (compiled package) |
| `@nuxt-skills/core` content model and corpus loader | Available (compiled package) |
| `@nuxt-skills/core` source registry, lockfile and integrity verification | Available (compiled package) |
| `@nuxt-skills/core` canonical JSON, confined filesystem access and immutable snapshot store | Available (compiled package) |
| `@nuxt-skills/core` configuration resolution and session pinning | Available (compiled package) |
| `@nuxt-skills/core` deterministic tokenizer and inverted index | Available (compiled package) |
| `@nuxt-skills/core` query parser and versioned BM25 ranking | Available (compiled package) |
| `@nuxt-skills/core` deterministic token-budget packing | Available (compiled package) |
| `@nuxt-skills/core` provenance resolution and stable citations | Available (compiled package) |
| `@nuxt-skills/core` local observability: structured logs, metrics, spans, central redaction and memory/line/file sinks | Available (compiled package; opt-in CLI/MCP wiring via `NUXT_SKILLS_LOG_FORMAT` and `NUXT_SKILLS_OBSERVABILITY_DIR`) |
| `@nuxt-skills/core` frozen public API contract (`apiVersion` 1.3.0, 410 exports) | Available (`packages/core/api/public-api.json`) |
| Determinism suite over the full offline pipeline | Available (`packages/core/test/determinism.test.mjs`) |
| Adversarial security suite over the core surface | Available (`packages/core/test/security.test.mjs`) |
| Canonical router and domain skills | Available in this repository (`skills/`, `references/`) and shipped to consumers by `@nuxt-skills/content` |
| Deterministic offline retrieval | Available through the CLI read commands (M1 core: query, ranking, packing and provenance resolution; M2-003: `list`, `get`, `search`) |
| `nuxt-skills` CLI | Eleven commands available (M2-001: `--help`, `--version`, strict argument errors, JSON envelope; M2-002: `init`; M2-003: `list`, `get`, `search`; M2-004: `source`, `snapshot list/show/verify/activate`; M2-005: `update [--bundle] [--activate]`; M2-006: `verify [--all]`, `doctor`; M3-007: `adapter detect/plan/install/uninstall`; M3-001: `mcp`) |
| `nuxt-skills` CLI output contract (schema version 1) | Available (`packages/cli/contracts/v1/`, change process in `packages/cli/CONTRACT-CHANGELOG.md`) |
| MCP wire contract (`apiVersion` 2.0.0, revisions 2025-06-18 and 2025-11-25) | Available (`packages/mcp/contracts/v1/`, change process in `packages/mcp/CONTRACT-CHANGELOG.md`) |
| Read-only MCP server | Available (M3-001: `nuxt-skills mcp`, `initialize`/`ping`/`tools/list` over stdio; M3-002: the six read-only tools over the snapshot pinned at startup; M3-003: `nuxt-skills://` resources through `resources/list` and `resources/read`; M3-004: determinism and isolation suite; M3-005: adversarial security and limits suite; M3-006: frozen stdio contract suite) |
| Host adapters | Available (M3-007: `@nuxt-skills/adapters` and `nuxt-skills adapter detect/plan/install/uninstall` for OpenCode, Claude Code, Codex CLI and Gemini CLI; user-level configuration only. M3-008 records Claude Code at L2 after a real MCP handshake; every other host is L1 and no host is claimed at L3. ISS-H2-001 installs the canonical pack into every host's documented skills directory (`--skills-source`, defaulting to the product pack), honours the host configuration variables (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GEMINI_CLI_HOME`/`GEMINI_CONFIG_DIR`, `OPENCODE_CONFIG_DIR`/`OPENCODE_CONFIG`) and writes the OpenCode V2 `mcp.servers` shape) |
| Release packaging and provenance | Manual dry-run workflow available (`.github/workflows/release.yml`, M4-002); `0.1.0` release candidate prepared with a scripted rollback drill (M4-008). The `v0.1.0` tag and npm publication are still pending the remote steps in `docs/public/RELEASE.md` |
| Security review and dependency policy | Available (M4-006: threat model in `SECURITY.md`, offline SPDX licence check in CI, secret scan, zero runtime dependencies) |
| Performance baseline and ratio gate | Available (M4-005: `scripts/benchmark.mjs`, `benchmark/baseline.json` and the `benchmark` CI job). The baseline is provisional (six of seven rows exceed the noise ceiling and its workload predates the shared retrieval pipeline), so the gate is inconclusive until a quiet host re-registers it; p50 and p95 ratios share the 1.20 budget |
| Retrieval evaluation harness | Available (M5-003: `scripts/eval.mjs`, `eval/golden.json`, `eval/holdout.json`, `eval/baseline.json` and `eval/baseline-holdout.json`; the `eval` CI job gates both sets and `npm run eval` requires a reviewed decision for any ranking change) |
| Reproducible quality dashboard | Available (M5-004: `scripts/coverage-report.mjs` aggregates coverage, evaluation, benchmark and error-class artifacts into deterministic Markdown and JSON; `--check` gates drift). No ratchet is applied yet: it needs three consecutive green runs per gate |

Nothing is published to npm yet: the packages are built from this repository
and `v0.1.0` is tagged only after the remote steps in
[`docs/public/RELEASE.md`](docs/public/RELEASE.md).

## Architecture in brief

The intended MVP is a router skill plus one skill per Nuxt domain, backed by a
single TypeScript/Node core shared by a CLI and a read-only documentary MCP
server. Knowledge is distributed as immutable, content-addressed snapshots;
a session pins a snapshot, and updates never change an active session. Every
knowledge unit carries provenance: source URL, version, commit, hash and
licence. Retrieval is deterministic lexical search; no embeddings.

The full design is in the public documentation:
<https://github.com/enerBydev/Nuxt-Super-Skills-docs>

## Repository layout

```text
.
├── AGENTS.md            instructions for agents developing this repo
├── README.md            this file
├── FILE-MANIFEST.md     every file with purpose and verification
├── package.json         npm workspace, scripts and pinned dev dependencies
├── package-lock.json    reproducible dependency tree (no runtime dependencies)
├── CHANGELOG.md         release history: versions, snapshot ID, limits, rollback
├── tsconfig.base.json   shared strict TypeScript options
├── eslint.config.js     ESLint flat config for JS/MJS and TypeScript
├── skills/              router and eight Nuxt domain skills (canonical content)
├── references/           long-form reference per domain (canonical content)
├── sources/              source registry, lockfile and locked digest content
├── packages/
│   ├── core/            @nuxt-skills/core: schema, content model, source registry, snapshot store, config, session, tokenizer, index, query, ranking, packing, provenance
│   ├── content/         @nuxt-skills/content: the verified canonical snapshot bundle and its generated ID/directory entry point
│   │   ├── src/         canonical TypeScript source
│   │   ├── test/        node:test suite against the built package
│   │   ├── test-support/ shared pipeline and golden-review helpers
│   │   └── dist/        generated build output (never committed)
│   ├── cli/             @nuxt-skills/cli: nuxt-skills bin, argument parser, JSON envelope, human rendering, exit codes, init/list/get/search/source/snapshot/update/verify/doctor/adapter/mcp
│   │   ├── src/         canonical TypeScript source
│   │   ├── contracts/   frozen output contract: v1 JSON Schema, error table and inventory
│   │   ├── test/        subprocess and contract tests against the built binary
│   │   ├── test-support/ shared subprocess and contract-schema helpers
│   │   └── dist/        generated build output (never committed)
│   ├── adapters/       @nuxt-skills/adapters: host capability matrix, read-only detection, managed-block/JSON/TOML merge, reversible install and the host verification ledger
│   └── mcp/             @nuxt-skills/mcp: read-only MCP stdio server, JSON-RPC framing, limits, version negotiation and the six snapshot tools
│       ├── src/         canonical TypeScript source
│       ├── contracts/   frozen MCP wire contract: v1 JSON Schema, error table and inventory
│       ├── test/        real subprocess protocol and contract tests
│       └── dist/        generated build output (never committed)
├── docs/
│   ├── README.md        submodule setup, access and ownership
│   ├── public/          public docs   → enerBydev/Nuxt-Super-Skills-docs
│   └── internal/        private docs  → enerBydev/Nuxt-Super-Skills-docs-internal
├── benchmark/           registered performance baseline for the ratio gate
├── eval/                golden and holdout query sets and the registered evaluation baseline
├── scripts/
│   ├── audit-docs.mjs        Node-stdlib documentation audit
│   ├── build-snapshot.mjs    Build an immutable fixture snapshot
│   ├── verify-snapshot.mjs   Verify a stored snapshot (exit 4 on tampering)
│   ├── verify-engines.mjs    Check the Node engine policy
│   ├── release-check.mjs    Validate, pack, checksum and verify a release offline
│   ├── check-licenses.mjs   Block an unknown or disallowed licence in the lockfile
│   ├── ingest-sources.mjs   Refresh sources and write a reviewable registry diff
│   ├── publish-snapshot.mjs Publish a verified snapshot and align the lockfile
│   ├── benchmark.mjs        Measure the hot paths and gate p50 ratios
│   ├── eval.mjs             Score retrieval quality and gate ranking changes
│   └── coverage-report.mjs  Aggregate coverage, eval, benchmark and error classes
└── test/                node:test suites and fixture builder
```

The content-model fixture corpus is [the router skill](packages/core/test/fixtures/corpus/skills/SKILL.md), [the routing domain skill](packages/core/test/fixtures/corpus/skills/nuxt-routing/SKILL.md) and [the pages reference](packages/core/test/fixtures/corpus/references/nuxt-routing/pages.md). The provenance fixtures are [the source registry](packages/core/test/fixtures/corpus/sources/registry.toml), [its lockfile](packages/core/test/fixtures/corpus/sources/registry.lock.json) and the locked excerpts: [Nuxt getting started](packages/core/test/fixtures/corpus/sources/content/nuxt-docs/docs/getting-started.md), [Nuxt routing](packages/core/test/fixtures/corpus/sources/content/nuxt-docs/docs/routing.md), [Vue reactivity](packages/core/test/fixtures/corpus/sources/content/vue-docs/guide/reactivity.md) and [Vue Router essentials](packages/core/test/fixtures/corpus/sources/content/vue-router-docs/guide/essentials.md), plus a binary image and Nuxt/Vue core source excerpts. They are test fixtures, not shipped canonical content. The snapshot suite builds an immutable snapshot from the same corpus and registry, verifies every unit and exits 4 when a byte is altered. The determinism suite reuses that corpus end to end: one canonical artifact covers content loading, registry/lockfile, snapshot build and verification, index, ranking, packing and provenance citations, and its bytes, snapshot ID and index ID must not change across processes, locales, time zones or file creation order. The adversarial security suite feeds hostile input to the same core surface: traversal, Windows/UNC, encoded, NUL and control paths; external symlinks, FIFOs, sockets, devices and hardlinks; oversized documents, frontmatter, registry, lockfile, manifest, session and index documents; and prompt-injection/HTML/template content that must stay inert text. It also asserts that error messages never expose the home directory, host paths, environment values or secret-looking material, and it carries one regression per finding fixed by the hardening issue.

Each workspace package ships its own entry document and licence: [core](packages/core/README.md), [content](packages/content/README.md), [CLI](packages/cli/README.md), [MCP](packages/mcp/README.md) and [adapters](packages/adapters/README.md), each with a `LICENSE`.

The three goldens (`search-routing.json`, `pack-routing.json` and `determinism-routing.json`) are never rewritten silently: `UPDATE_GOLDEN=1` writes a review diff under `reports/golden-review/` and fails, and `UPDATE_GOLDEN=1 ACCEPT_GOLDEN=1` rewrites only after the diff is accepted.

## Continuous integration

Five GitHub Actions workflows guard the repository. Every third-party
action is pinned to a full commit SHA with a version comment, and
`.github/dependabot.yml` updates npm and Actions weekly in groups.

- `docs`: the public documentation audit and the Node 22 toolchain on Ubuntu.
- `host-evidence`: scheduled weekly and on demand (`workflow_dispatch`). It
  builds the workspace and runs the adapters host suite; when a host binary is
  present it performs the real MCP handshake in an isolated fixture home and
  fails if the observed host version differs from the evidence ledger,
  printing the L1 row and `RISK-009` entry of the demotion process. It
  installs no host, so an absent binary is an explicit skip, never a silent
  pass. See [`docs/public/HARNESSES.md`](docs/public/HARNESSES.md) §5.3.
- `ci`: the quality matrix on Linux, macOS and Windows with Node 22, plus
  Node 24 on Linux. Each leg runs typecheck, lint, the licence check,
  unit/integration, contract, determinism and security suites and the public
  documentation audit. The Linux legs are blocking; the Node 22 leg publishes a coverage
  artifact. A separate `benchmark` job runs the offline benchmark against
  `benchmark/baseline.json` with the 1.20 p50 ratio gate and uploads its JSON
  report; a foreign environment or an unstable baseline makes it inconclusive
  (exit 0) instead of a false pass or failure. The macOS and Windows legs are
  advisory until their first run is triaged, and only Linux is a support
  claim today.
- `release`: manual (`workflow_dispatch`) release packaging. The default is
  a dry run that validates the SemVer version against every publishable
  package, refuses a dirty tree, builds, packs, writes `SHA256SUMS` and
  `PUBLISH-ORDER`, attests SLSA build provenance and uploads the artifact. A
  real publish needs `dry_run=false`, `publish=true`, a `main` checkout with
  the annotated `v<version>` tag and the protected `npm-release`
  environment; it uses npm trusted publishing (OIDC) and never a stored
  token. [`CHANGELOG.md`](CHANGELOG.md) records the snapshot ID,
  limitations and rollback procedure.
- `staging`: manual (`workflow_dispatch`) lifecycle for a release candidate,
  which must be a full 40-hex commit SHA or an existing release tag already in
  `main`/`develop` history. `create` pushes the temporary branch
  `staging/<12-hex-sha>`, `smoke` runs the MCP `initialize`/`tools/list`
  handshake, adapter detection in a fixture HOME and the fast policy tests,
  and `teardown` records the promote/reject decision and deletes the branch.
  There is no permanent `staging` branch, and the workflow refuses to write
  to `main` or `develop`. See [`docs/public/RELEASE.md`](docs/public/RELEASE.md)
  §3.2.

The `ci` and `docs` workflows never clone `docs/internal`:
`actions/checkout` fetches no submodule, only `docs/public` is initialized
over HTTPS, and the workflow asserts that the private documentation is absent.
The `release` and `staging` workflows also check out without submodules
because packaging and host smoke tests do not read documentation.

## Working with the documentation

```bash
# Public documentation only (no private credentials)
git submodule update --init docs/public

# Full documentation (requires SSH access to the private repository)
git submodule update --init --recursive

# Install the locked development toolchain (Node.js 22 or newer)
npm ci

# Build, test, type-check and lint
npm run build
npm test
npm run typecheck
npm run lint
npm run licenses:check

# Source ingestion (maintainer; offline unless --network with NUXT_SKILLS_NETWORK=1)
npm run ingest:check
npm run ingest:update
npm run ingest:apply -- --review reports/ingest

# Snapshot publication (maintainer; --check is the default dry run)
npm run publish:snapshot:check -- --snapshot snapshots/sha256-<hex>
npm run publish:snapshot -- --snapshot snapshots/sha256-<hex>

# Documentation audit (links and #anchors) and executable mutation baseline
npm run docs:audit
npm run mutation:check -- --all       # copy, revert one fix, rebuild, require the test to fail

# Release packaging check (offline; requires a clean worktree and a build)
npm run build
npm run release:check

# Rollback drill (offline; builds a previous and a candidate snapshot in a temp HOME)
npm run release:drill

# Performance benchmark (offline; ratio gate against benchmark/baseline.json)
npm run build
npm run bench -- --baseline benchmark/baseline.json --fail-on-regression

# Retrieval evaluation (offline; each set is compared with its own baseline)
npm run eval                         # golden vs eval/baseline.json
npm run eval -- --holdout --check     # holdout vs eval/baseline-holdout.json
npm run eval:accept -- --note "why the new baseline is correct"
# --accept refuses a lower metric; add --override to record a deliberate one

# Quality dashboard (offline; needs the coverage artifact from CI or a local
# coverage run, plus the committed eval/benchmark baselines and error tables)
npm run quality:report
npm run quality:report -- --check
```

`docs/public` is cloned over HTTPS. `docs/internal` uses SSH and is optional
for public work: public tests and builds never require it.

## Knowledge pack

The canonical content is the router plus eight domain skills, each with one
long-form reference, backed by a declared source registry:

- Router and topic-ownership table: [skills/SKILL.md](skills/SKILL.md)
- Domain skills: [nuxt-routing](skills/nuxt-routing/SKILL.md),
  [nuxt-data](skills/nuxt-data/SKILL.md),
  [nuxt-rendering](skills/nuxt-rendering/SKILL.md),
  [nuxt-server](skills/nuxt-server/SKILL.md),
  [nuxt-testing](skills/nuxt-testing/SKILL.md),
  [nuxt-deployment](skills/nuxt-deployment/SKILL.md),
  [nuxt-modules](skills/nuxt-modules/SKILL.md),
  [nuxt-content](skills/nuxt-content/SKILL.md)
- References: [pages and layouts](references/nuxt-routing/pages-and-layouts.md),
  [useFetch](references/nuxt-data/use-fetch.md),
  [SSR, SSG and hybrid rendering](references/nuxt-rendering/ssr-ssg-hybrid.md),
  [Nitro handlers](references/nuxt-server/nitro-handlers.md),
  [unit and e2e testing](references/nuxt-testing/unit-and-e2e.md),
  [presets and environment](references/nuxt-deployment/presets-and-env.md),
  [module authoring](references/nuxt-modules/authoring.md),
  [content queries](references/nuxt-content/content-queries.md)
- Source registry, lockfile and locked digests: [sources/README.md](sources/README.md)

Refresh the registry with `npm run ingest:check`, `npm run ingest:update` and
`npm run ingest:apply -- --review reports/ingest`; the workflow, flags and safety
rules are in `docs/public/API.md` §9.8. Publish a verified snapshot with
`npm run publish:snapshot -- --snapshot <dir>` (API.md §10.11): it installs the
snapshot into the content-addressed store, keeps every previous snapshot for
rollback and aligns `sources/registry.lock.json` with the manifest.

Ownership is machine-checked: `test/content-package.test.mjs` parses
the real corpus, proves that every topic has exactly one owner, compares the
router table with the `owns` lists, resolves every source ID and recomputes
every locked hash.

## Documentation

- File manifest: [FILE-MANIFEST.md](FILE-MANIFEST.md)
- Core package: [packages/core/README.md](packages/core/README.md)
- Content package: [packages/content/README.md](packages/content/README.md)
- CLI package: [packages/cli/README.md](packages/cli/README.md)
- MCP package: [packages/mcp/README.md](packages/mcp/README.md)
- Core public API changelog and change process: [packages/core/API-CHANGELOG.md](packages/core/API-CHANGELOG.md)
- CLI contract changelog and change process: [packages/cli/CONTRACT-CHANGELOG.md](packages/cli/CONTRACT-CHANGELOG.md)
- MCP contract changelog and change process: [packages/mcp/CONTRACT-CHANGELOG.md](packages/mcp/CONTRACT-CHANGELOG.md)
- Development rules for agents: [AGENTS.md](AGENTS.md)
- Contributing guide: [CONTRIBUTING.md](CONTRIBUTING.md)
- Security policy and private reporting: [SECURITY.md](SECURITY.md)
- Documentation workspace and submodule access: [docs/README.md](docs/README.md)
- Public docs: <https://github.com/enerBydev/Nuxt-Super-Skills-docs>
- Internal docs: private repository, linked as `docs/internal` for maintainers.
- Issue tracking: <https://github.com/enerBydev/Nuxt-Super-Skills/issues>

## Licence

MIT. See [LICENSE](LICENSE). Public documentation is CC-BY-4.0 in its own
repository.