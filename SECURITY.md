# Security policy

## Supported scope

This repository is at M5: the documentation federation, the documentation
audit, the npm workspace (core, CLI, MCP server and adapters), the offline
release packaging and the security, licence and dependency checks. The
`0.1.0` release candidate is prepared (M4-008); no version has been published
to npm yet and the `v0.1.0` tag is created on `main` after promotion.

| Area | State |
| --- | --- |
| Documentation audit, scripts and CI workflows | Supported |
| npm workspace, TypeScript/ESLint toolchain and dependency policy | Supported |
| `@nuxt-skills/core` | Supported (source, M1) |
| CLI `nuxt-skills` | Supported (source, M2) |
| MCP server and host adapters | Supported (source, M3) |
| Distribution, release artifacts and supply chain | Dry run only; `0.1.0` release candidate prepared, `v0.1.0` publication pending (M4-008) |

Until a release exists, security fixes target `main` and `develop`. After the
first release, the latest published version is supported and older versions
receive fixes only when the maintainers decide so in the advisory.

The table describes what exists today. Planned components become in scope when
they are implemented, not before.

## Threat model

The trust boundaries are the ones in
[ARCHITECTURE.md §10](https://github.com/enerBydev/Nuxt-Super-Skills-docs/blob/main/ARCHITECTURE.md):
upstream source content, MCP client input and project files are untrusted;
source registry entries and snapshot manifests are trusted only after
validation; the core, CLI and MCP server are trusted code; and the private
documentation submodule is a separate trust domain that public builds never
read.

### Assets

- The integrity and provenance of shipped knowledge: snapshots, registry and
  lockfile hashes, pinned source versions and canonical citations.
- The integrity of the published packages, their checksums and their build
  provenance.
- The user's filesystem and configuration: the CLI confines reads and writes to
  documented roots, and adapters modify user-level host configuration only when
  the user runs the command.
- The active session pin and the snapshot store, including update and rollback.
- Maintainer and contributor credentials, and the confidentiality of the
  private documentation repository.
- The accuracy of the public documentation: no capability is claimed above
  what the evidence verifies.

### Adversaries

- A remote attacker who controls ingested content: upstream documentation or
  source code carrying prompt injection, HTML, scripts or misleading text.
- A malicious or buggy MCP client, or any local process that speaks JSON-RPC to
  the server: hostile types, lengths, paths, nesting and concurrency.
- A local attacker able to plant symlinks, FIFOs, sockets, devices or hardlinks
  in a directory the process reads, or to race a write.
- A supply-chain attacker: a compromised npm dependency or GitHub Action, a
  typo-squatted package, or a malicious contribution.
- A contributor with commit access but not release access who tries to smuggle
  a secret, an unreviewed dependency or a non-distributable licence.
- A curious or malicious agent trying to read the private documentation
  submodule, or trying to make public CI require it.
- Explicitly outside the model: a compromised maintainer account or machine,
  a GitHub platform compromise, an attacker with root or physical access,
  side channels and denial of service without a demonstrated security impact.

### Trust boundaries and assumptions

- Untrusted data is parsed strictly and bounded: explicit fields, duplicate and
  prototype keys rejected, byte, count and nesting limits, and fail-closed
  errors that never yield a partial corpus, manifest or session.
- Filesystem access is confined in layers: lexical resolution, a component walk
  with `lstat` that refuses every symbolic link, and a final
  `O_NOFOLLOW|O_NONBLOCK` open plus `fstat`. Writes are exclusive, fsync'd and
  published by atomic rename.
- A concurrent attacker who can replace a parent directory between the walk and
  the read is outside the model because Node exposes no `openat`; a hardlink is
  indistinguishable from a regular file by path confinement. Both limits are
  documented and tested as limitations, not silently accepted.
- The npm registry, GitHub and the Node.js runtime are trusted infrastructure.
  Their compromise is reported to the upstream project, not handled here.
- CI is trusted only at reviewed workflow files and actions pinned by full
  commit SHA. Pull-request workflows run with read-only permissions and no
  repository secrets.

### In scope:

- the documentation audit (`scripts/audit-docs.mjs`) and its tests;
- the licence check (`scripts/check-licenses.mjs`) and the dependency policy;
- the secret scanning of tracked files and history;
- the npm workspace, TypeScript/ESLint configuration and the package surfaces;
- path handling, manifest parsing and untrusted-content handling in core, CLI,
  MCP server and adapters;
- the documentation federation, submodule URLs and credential handling;
- the GitHub Actions workflows, their permissions and pinned actions;
- repository governance templates and policies;
- release packaging, checksums, provenance and the dry-run workflow.

### Out of scope:

- vulnerabilities in Nuxt, Vue, Nitro, Vite or other upstream projects: report
  them to the upstream project;
- vulnerabilities in third-party development dependencies: report them
  upstream; a compromised dependency that affects this repository is handled
  through the advisory channel;
- GitHub platform or GitHub Actions service issues: report them to GitHub;
- social engineering, phishing and physical access;
- findings that require a compromised maintainer account or leaked
  credentials: report the compromise itself, not only its effect;
- resource exhaustion without a demonstrated security impact;
- automated scanner output without a reproducible case;
- hosts and operating systems: an OS-level or host-level issue is reported to
  its vendor.

## Reporting a vulnerability

Use GitHub private vulnerability reporting (Security Advisories) for this
repository:

<https://github.com/enerBydev/Nuxt-Super-Skills/security/advisories/new>

Do not open a public issue, discussion or pull request with vulnerability
details. Do not include real credentials, tokens or personal data in a report.

Private vulnerability reporting is a repository setting, not something this
document can enable; the maintainers verify it during the governance rollout.
If the advisory form is unavailable, open a public issue that says only that you
need a private security channel and contains no details about the problem.

No security email address is published. Do not send reports to a personal
address.

## What to include

- Affected repository, path, commit or version.
- Type of issue and expected impact: what an attacker could do.
- Step-by-step reproduction and the exact command.
- A minimal proof of concept, using fake secrets only.
- Environment: operating system, Node.js version and shell.
- Any known mitigation or suggested fix.
- Whether you plan to disclose it elsewhere, and the handle you want for
  credit.

We may ask questions in the advisory thread and keep the report private while
we investigate.

## Coordinated disclosure

We ask for coordinated disclosure: keep the details private until a fix or
mitigation is available and we agree on a publication date with you in the
advisory. The project is maintained on a best-effort basis and does not promise
response or fix deadlines. If you need a timeline commitment before reporting,
say so in the advisory.

## Dependency, licence and secret policy

- **Runtime dependencies: zero.** The workspace and the documentation audit
  have no external production dependency, and that stays true unless it
  changes. Adding a runtime dependency requires an ADR that justifies it, a
  licence check, a size and security justification, and a pinned exact
  version. Development dependencies are pinned exact and locked in
  `package-lock.json`; `npm install` is not used.
- **Licence allowlist.** `scripts/check-licenses.mjs` reads every entry in the
  lockfile, development dependencies included, and blocks on anything outside:
  MIT, ISC, BSD-2-Clause, BSD-3-Clause, Apache-2.0, CC0-1.0 and CC-BY-4.0
  (documentation) plus BlueOak-1.0.0, a permissive OSI-approved licence of the
  `minimatch` tree used by ESLint. MPL-2.0 is acceptable only with a recorded
  justification. An unknown, missing or disallowed licence fails CI; it is
  never a warning. A licence change in a dependency is reviewed like a code
  change.
- **Secrets.** No token, key, password or private content goes into any of the
  three repositories, their history, the lockfile, the workflows or a log. The
  documentation audit scans every tracked file for high-confidence patterns
  (GitHub, AWS, Slack, npm, GitLab, Stripe, Google keys and private keys) and
  the M4 security review scans the full history with `gitleaks`. A finding
  blocks and is reported by path and line, never by value.
- **Provenance.** Redistributed source content is checked against the
  provenance licence policy before a snapshot is built; unknown or proprietary
  source licences block the snapshot.

## Public CI and the private submodule

Public CI never accesses `docs/internal`:

- `actions/checkout` runs with `submodules: false` and
  `persist-credentials: false`;
- only `docs/public` is initialized, over HTTPS, after asserting the
  `.gitmodules` URL;
- the workflow asserts that `docs/internal/README.md` and `docs/internal/.git`
  are absent.

The private audit (`--require-internal`) runs in the maintainer environment,
not in public CI. The `ci` and `docs` workflows never clone the private
repository, and the `release` and `staging` workflows check out without
submodules because packaging and host smoke tests do not read documentation.

## Safe harbor

We will not pursue legal action for good-faith research that respects this
policy, does not access other users' data, does not degrade the service and does
not publish details before coordinated disclosure. Test only against your own
clone or a disposable repository.

## Sensitive data

This repository is public. Never attach private internal documentation,
customer data, tokens or keys to a report. The private advisory is the only
channel for sensitive details.

## Review record

The M4-006 security review (issue #39, 2026-12-18) covered the main
repository, `docs/public` and `docs/internal`: the threat model above, the
lockfile licence scan, the secret scan of working trees and full history, and
the public CI boundary. It left no open high or critical finding. The
dependency allowlist and its justification, the scan counts and the exact
commands are recorded in the internal evaluation log (E-107).
