# Sources and locked content

The shipped knowledge pack declares its upstream sources in
[`registry.toml`](registry.toml) and pins what it read in
[`registry.lock.json`](registry.lock.json). The core registry API is
documented in `docs/public/API.md` section 9.

## Declared sources

| ID | Upstream | Licence | Local digest |
| --- | --- | --- | --- |
| `nitro-docs` | <https://nitro.build/> | MIT | [overview](content/nitro-docs/digest/overview.md) |
| `nuxt-docs` | <https://nuxt.com/docs> | CC-BY-4.0 | [overview](content/nuxt-docs/digest/overview.md) |
| `nuxt-source` | <https://github.com/nuxt/nuxt> | MIT | [overview](content/nuxt-source/digest/overview.md) |
| `playwright-docs` | <https://playwright.dev/docs/intro> | Apache-2.0 | [overview](content/playwright-docs/digest/overview.md) |
| `vitest-docs` | <https://vitest.dev/guide/> | MIT | [overview](content/vitest-docs/digest/overview.md) |
| `vue-docs` | <https://vuejs.org/guide/> | CC-BY-4.0 | [overview](content/vue-docs/digest/overview.md) |
| `vue-router-docs` | <https://router.vuejs.org/guide/> | CC-BY-4.0 | [overview](content/vue-router-docs/digest/overview.md) |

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
access replaces the declarations with a real release tag or commit and locks
real upstream bytes in the documented source-update flow.

Verify the registry-to-lock-to-content correspondence with:

```bash
node --test test/content-package.test.mjs
```