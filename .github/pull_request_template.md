<!-- One PR per issue. Target develop; main receives release PRs only. -->

## Linked issue

Closes #

Canonical ID: ISS-M-

## Scope

<!-- What changed, why, and what is deliberately excluded. -->

## Affected repositories

- [ ] Main repository (`enerBydev/Nuxt-Super-Skills`)
- [ ] Public docs (`docs/public` → `enerBydev/Nuxt-Super-Skills-docs`)
- [ ] Private docs (`docs/internal` → `enerBydev/Nuxt-Super-Skills-docs-internal`)

Documentation branches and commits:

## Files and manifests

<!-- Added, changed or removed files. -->

- [ ] `FILE-MANIFEST.md` is updated in every touched repository

## Exact commands and results

```bash
npm test
npm run docs:audit
git diff --check
```

Results:

<!-- Paste the real summary. Do not claim a command you did not run. -->

## Functional evidence

<!-- What behavior is proven, not only that tests are green. Include a
reproduction and before/after when applicable. -->

## Limitations and Not-tested

<!-- Honest gaps: platforms not run, remote settings not applied, paths not exercised. -->

## Developer / evaluator handoff

Developer:
Evaluator:
Round and findings:
Open blocking, critical or high findings: none / list

- [ ] The evaluator is independent from the developer
- [ ] Evidence is recorded in `docs/internal/EVALUATION-LOG.md`

## Documentation PRs and gitlink order

- [ ] Documentation PRs are merged before the gitlink is repinned
- [ ] Gitlinks point at merged commits, or are clearly marked for the orchestrator to repin

Public docs PR:
Private docs PR:

## Privacy and security

- [ ] No secret, token, private key or private data is included
- [ ] Public files do not require `docs/internal` to build or test
- [ ] Security-relevant changes are described without exploit details

## Rollout and rollback

<!-- When applicable: how it is applied, how it is reverted, and what breaks if it is not. -->

## Definition of done

- [ ] Issue acceptance criteria have executed evidence
- [ ] Tests and audits pass
- [ ] `git diff --check` is clean
- [ ] Manifests are updated
- [ ] No planned feature is presented as available
