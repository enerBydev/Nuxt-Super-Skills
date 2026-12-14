# Documentation workspace

This directory federates two documentation repositories as git submodules.
Each document has exactly one home; content is never duplicated.

```text
docs/
├── README.md      this file (main repository)
├── public/        public docs   → enerBydev/Nuxt-Super-Skills-docs (HTTPS)
└── internal/      private docs  → enerBydev/Nuxt-Super-Skills-docs-internal (SSH)
```

## What lives where

| Repository | Content | Audience |
| --- | --- | --- |
| `docs/public` | Architecture, requirements, API, testing, observability, release, ADRs | Everyone |
| `docs/internal` | Program, roadmap, issue catalog, file plan, quality gates, risks, decisions, operations, evaluation evidence | Maintainers |

Classification rule: if it describes how the product works, it is public. If it
describes how the program is run, measured or evaluated, it is internal. When
in doubt: internal.

## Initialise

Public-only (no private credentials, sufficient for code and public docs):

```bash
git submodule update --init docs/public
```

Everything (requires SSH access to the private repository):

```bash
git submodule update --init --recursive
```

A clone with `--recurse-submodules` initialises both. If the private submodule
fails authentication, the public submodule is still usable; configure your
SSH key for GitHub or skip `docs/internal`.

## Update and pin

Submodules are pinned by commit, not by branch:

```bash
cd docs/public
git fetch origin
git switch <branch-or-commit>
cd ../..
git add docs/public
git commit -m "docs: update public documentation pin"
```

The main repository records the exact commit in the gitlink. A docs change is
merged in its own repository first; then the gitlink is updated to the merged
commit.

## Ownership rules

- Public docs are written in English; internal docs are written in Spanish.
- Code, IDs and commit messages are in English.
- Never store secrets, tokens or private keys in either repository.
- Do not edit files inside a submodule from the main repository by hand: enter
  the submodule, switch to its issue branch and commit there.

## Verification

The main repository's documentation audit validates the submodule mapping and
the manifests of every checked-out docs repository:

```bash
npm run docs:audit
npm run docs:audit:public   # never reads docs/internal
```