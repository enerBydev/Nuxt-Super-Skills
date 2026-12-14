# Security policy

## Supported scope

This repository is at M1: documentation federation, the documentation audit,
repository governance and the npm workspace toolchain (strict TypeScript and
ESLint) with the first compilable `@nuxt-skills/core` package. No runtime CLI or
MCP server has been released.

| Area | State |
| --- | --- |
| Documentation audit, scripts and CI workflow | Supported (M1) |
| npm workspace, TypeScript and ESLint toolchain | Supported (M1) |
| Submodule and credential handling | Supported (M0) |
| CLI `nuxt-skills` | Planned (M2) |
| MCP server and host adapters | Planned (M3) |
| Distribution, release artifacts and supply chain | Planned (M4) |

The table describes what exists today. Planned components become in scope when
they are implemented, not before.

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

## Scope

In scope:

- the documentation audit (`scripts/audit-docs.mjs`) and its tests;
- the npm workspace, TypeScript/ESLint configuration and the `@nuxt-skills/core`
  package surface;
- path handling, manifest parsing and secret scanning;
- the documentation federation, submodule URLs and credential handling;
- the GitHub Actions workflow, its permissions and pinned actions;
- repository governance templates and policies;
- once implemented: CLI, MCP server, adapters, snapshots, registry, packaging
  and release artifacts.

Out of scope:

- vulnerabilities in Nuxt, Vue, Nitro, Vite or other upstream projects: report
  them to the upstream project;
- GitHub platform or GitHub Actions service issues: report them to GitHub;
- social engineering, phishing and physical access;
- findings that require a compromised maintainer account or leaked
  credentials: report the compromise itself, not only its effect;
- resource exhaustion without a demonstrated security impact;
- automated scanner output without a reproducible case.

## Safe harbor

We will not pursue legal action for good-faith research that respects this
policy, does not access other users' data, does not degrade the service and does
not publish details before coordinated disclosure. Test only against your own
clone or a disposable repository.

## Sensitive data

This repository is public. Never attach private internal documentation,
customer data, tokens or keys to a report. The private advisory is the only
channel for sensitive details.
