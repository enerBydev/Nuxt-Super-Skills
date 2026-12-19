# @nuxt-skills/content

Verified Nuxt Super Skills knowledge content, shipped as one immutable
snapshot bundle. `@nuxt-skills/cli` depends on this package, so a plain
`npm install` of the CLI is enough for `nuxt-skills init` and
`nuxt-skills update` to install and pin the canonical content offline.

The package carries the snapshot the repository builds from its canonical
corpus (`skills/`, `references/` and `sources/`):

```text
snapshot/
├── manifest.json          canonical JSON; the snapshot identity
├── meta.json              deterministic operational metadata
├── content/               skill and reference units
└── sources/
    ├── registry.toml
    ├── registry.lock.json
    └── content/           locked source units
```

`SNAPSHOT_ID` in the package entry point is the `sha256:` ID of that
manifest; `SNAPSHOT_DIRECTORY` is the absolute path of the bundle.

## Install and use

```bash
npm install @nuxt-skills/content
```

```js
import { SNAPSHOT_DIRECTORY, SNAPSHOT_ID } from "@nuxt-skills/content";
```

## Reproducibility

`node scripts/build-content-package.mjs` rebuilds the bundle from the
canonical corpus with `buildSnapshot` and re-verifies it with
`verifySnapshot`. The snapshot ID is the SHA-256 of the canonical manifest,
so the same corpus always produces the same ID; `meta.json` is deterministic
(the newest source retrieval date, or `SOURCE_DATE_EPOCH`) so the packed
tarball is byte-for-byte reproducible for one package version.
`node scripts/build-content-package.mjs --check` fails when the checked-out
bundle is stale. The fixture corpus under `packages/core/test/fixtures` is
test-only and is never shipped here.

## Licence

MIT. See [LICENSE](LICENSE).
