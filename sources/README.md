# Sources and locked content

The shipped knowledge pack declares its upstream sources in
[`registry.toml`](registry.toml) and pins what it read in
[`registry.lock.json`](registry.lock.json). The core registry API is
documented in `docs/public/API.md` section 9.

## Declared sources

| ID | Upstream | Licence | Local digest |
| --- | --- | --- | --- |
| `nitro-docs` | <https://nitro.build/> | MIT | [overview](content/nitro-docs/digest/overview.md) |
| `nuxt-content-docs` | <https://content.nuxt.com/> | MIT | [overview](content/nuxt-content-docs/digest/overview.md) |
| `nuxt-docs` | <https://nuxt.com/docs> | MIT | [overview](content/nuxt-docs/digest/overview.md) |
| `nuxt-source` | <https://github.com/nuxt/nuxt> | MIT | [overview](content/nuxt-source/digest/overview.md) |
| `playwright-docs` | <https://playwright.dev/docs/intro> | Apache-2.0 | [overview](content/playwright-docs/digest/overview.md) |
| `vitest-docs` | <https://vitest.dev/guide/> | MIT | [overview](content/vitest-docs/digest/overview.md) |
| `vue-docs` | <https://vuejs.org/guide/> | CC-BY-4.0 | [overview](content/vue-docs/digest/overview.md) |
| `vue-router-docs` | <https://router.vuejs.org/guide/> | MIT | [overview](content/vue-router-docs/digest/overview.md) |

## Locking, honestly

This package was prepared without network access. No upstream repository was
fetched, so:

- `repo` is not declared and `ref_policy` is `default-branch`;
- the lockfile's `version` is `unpinned` and `commit` is omitted, which is
  exactly what the documented schema allows for a source without a repository
  and without a `pinned-commit` policy;
- `retrieved_at` is the date the local digest was written;
- `content_sha256` and the per-file `sha256` are real hashes of the digest
  bytes committed under `content/<id>/`.

The locked content is a project-authored digest, not a verbatim copy of the
upstream documentation. The lock proves integrity of what is in this
repository; it does not claim to pin upstream. A maintainer with network
access refreshes the declarations with the ingestion tool below.

Verify the registry-to-lock-to-content correspondence with:

```bash
node --test test/content-package.test.mjs
```

## Refreshing the registry (maintainers)

```bash
npm run build                     # the tool imports the built core
npm run ingest:check              # report drift; writes nothing; exit 1 on drift
npm run ingest:update             # write reports/ingest/ for review
npm run ingest:apply -- --review reports/ingest
```

`ingest:update` reads content from `sources/content/<id>/`, or from
`--bundle <dir>/<id>/` with an optional `bundle.json` carrying version, commit,
observed licence and retrieval date. It writes the proposed registry and
lockfile, normalized content, `ingest.diff` and `ingest-summary.md` (version,
commit, licence, size and hash per changed source). Nothing under
`sources/` changes until `ingest:apply`, which re-verifies the reviewed
directory and refuses a diff edited after review.

`--source <id>` scopes a check or update. Network mode needs both
`--network` and `NUXT_SKILLS_NETWORK=1`; it fetches one document per source and
never follows redirects. The normal test suite never enables it. Credentials
come from `NUXT_SKILLS_HTTP_AUTHORIZATION` and are never written anywhere. The full
contract is `docs/public/API.md` §9.8.