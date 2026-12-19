# @nuxt-skills/core

Portable knowledge core shared by the Nuxt Super Skills CLI and MCP server.
It has zero runtime dependencies and uses only the Node.js standard library
(Node.js 22 or newer).

The package owns the strict, deterministic mechanisms behind the product:

- the knowledge schema and version contract (`SCHEMA`, `SCHEMA_VERSION`);
- the content model and confined corpus loader (`loadCorpus`, `parseSkill`,
  `parseReference`);
- the source registry, lockfile, hashing and locked-content verification;
- canonical JSON, confined filesystem access and the immutable,
  content-addressed snapshot store;
- configuration resolution, project-local session pinning and activation;
- the tokenizer, inverted index, query parser, BM25 ranking and token-budget
  packing;
- provenance resolution, stable source citations and licence-fail-closed
  content formatting;
- the session-pinned snapshot context shared by the CLI and the MCP server
  (`openSnapshotContext`, `readDocumentText`, `loadSnapshotRegistry`,
  `parseSnapshotDocumentId`);
- local-first observability: structured logs, metrics and spans with frozen
  catalogs, one central redaction layer and memory, JSON Lines and file sinks
  (`createObservability`, `LOG_EVENT_CATALOG`, `METRIC_CATALOG`,
  `SPAN_CATALOG`, `redactText`, `createFileSink`).

## Install and use

```bash
npm install @nuxt-skills/core
```

```js
import { loadCorpus, parseQuery, rankIndex } from "@nuxt-skills/core";
```

Only the package entry point is public:

```js
import * as core from "@nuxt-skills/core";
```

Deep imports such as `@nuxt-skills/core/dist/registry.js` are not exported
and are rejected by Node.js. The machine-readable contract is available at
`@nuxt-skills/core/public-api.json`.

## Public API stability

The export surface is frozen and versioned independently from the npm
package version. The current contract, with every export and its signature
fingerprint, is `api/public-api.json`; the version history and the process
for changing it are in `API-CHANGELOG.md`. The public documentation
(`docs/public/API.md`) describes the same contract.

Adding, removing or changing an export without a matching API version and
changelog entry fails the contract test:

```bash
npm test -w @nuxt-skills/core
```

## Licence

MIT. See `LICENSE`.
