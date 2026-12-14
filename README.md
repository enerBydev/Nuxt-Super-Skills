# Nuxt Super Skills

Universal, versioned Nuxt fullstack knowledge skills, CLI and MCP for AI
agents.

## Status

**M0: documentation and governance foundation.** The runtime is not
implemented yet.

| Capability | State |
| --- | --- |
| Federated public/private documentation | Available in this repository |
| Architecture, requirements, API and testing contracts | Available (specified) |
| Executable documentation audit with `node:test` | Available |
| Router and domain skills | Planned (M1) |
| Deterministic offline core | Planned (M1) |
| `nuxt-skills` CLI | Planned (M2) |
| Read-only MCP server | Planned (M3) |
| Host adapters | Planned (M3) |
| Distribution and `v0.1.0` release | Planned (M4) |

Nothing in the "planned" rows can be installed or executed today.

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
├── AGENTS.md          instructions for agents developing this repo
├── README.md          this file
├── FILE-MANIFEST.md   every file with purpose and verification
├── package.json       no-dependency scripts for the docs audit
├── docs/
│   ├── README.md      submodule setup, access and ownership
│   ├── public/        public docs   → enerBydev/Nuxt-Super-Skills-docs
│   └── internal/      private docs  → enerBydev/Nuxt-Super-Skills-docs-internal
├── scripts/
│   └── audit-docs.mjs Node-stdlib documentation audit
└── test/              node:test suites and fixture builder
```

## Working with the documentation

```bash
# Public documentation only (no private credentials)
git submodule update --init docs/public

# Full documentation (requires SSH access to the private repository)
git submodule update --init --recursive

# Audit and tests (no npm dependencies in M0)
npm test
npm run docs:audit
```

`docs/public` is cloned over HTTPS. `docs/internal` uses SSH and is optional
for public work: public tests and builds never require it.

## Documentation

- File manifest: [FILE-MANIFEST.md](FILE-MANIFEST.md)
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