# `@nuxt-skills/core` public API changelog

The public API version (`apiVersion` in `api/public-api.json`) is independent
of the npm package version. It follows SemVer for the export surface:

- **MAJOR**: an export is removed or renamed, or an exported signature,
  documented value or type changes incompatibly.
- **MINOR**: an export is added without changing an existing one.
- **PATCH**: a compatible correction that changes no exported signature,
  documented value or type.

Every version in this file must also exist in the `history` array of
`api/public-api.json`, and every added, removed or changed name must appear
in that version's section. The contract test (`test/public-api.test.mjs`)
enforces both rules.

## 1.3.0

- Added the `retrieval` group: the shared chunking, document metadata and
  BM25 search used by the CLI, the MCP server, the evaluation harness and the
  benchmark. New exports: `DocumentIndex`, `DocumentSearchOptions`,
  `DocumentSearchResult`, `IndexDocumentsOptions`, `IndexedDocumentContent`,
  `RETRIEVAL_SOURCE_PRIORITY`, `indexDocuments`, `searchDocuments`.
- Added `SnapshotCatalogue` and `catalogueSnapshot` to the
  `snapshot-context` group: the document catalogue of a verified snapshot
  without a session, with a reader that re-checks every unit against the
  manifest. `SnapshotContext` now extends `SnapshotCatalogue`, so it also
  exposes `readText` (an additive change).

## 1.2.0

- Added the `observability` group: local-first structured logs, metrics and
  spans with frozen catalogs, central redaction and memory/line/file sinks.
  New exports: `AttributeValue`, `Attributes`, `FileSink`, `FileSinkOptions`,
  `LOG_EVENT_CATALOG`, `LOG_LEVELS`, `LogContext`, `LogEventDefinition`, `LogLevel`,
  `LogRecord`, `METRIC_CATALOG`, `MemorySink`, `MetricDefinition`, `MetricRecord`,
  `MetricType`, `OBSERVABILITY_ERROR_CODES`, `OBSERVABILITY_LIMITS`,
  `OBSERVABILITY_SCHEMA_VERSION`, `OBSERVABILITY_SIGNALS`, `Observability`,
  `ObservabilityError`, `ObservabilityErrorCode`, `ObservabilityErrorDetails`,
  `ObservabilityOptions`, `ObservabilitySignal`, `ObservabilitySink`,
  `REDACTION_MARKER`, `RedactionOptions`, `SECRET_ENV_NAME_PATTERN`,
  `SECRET_KEY_PATTERN`, `SPAN_CATALOG`, `SpanDefinition`, `SpanHandle`,
  `SpanRecord`, `StartSpanOptions`, `collectSecretEnvValues`, `createFileSink`,
  `createLogLineSink`, `createMemorySink`, `createObservability`,
  `isObservabilityError`, `redactAttributes`, `redactText`, `serializeLogRecord`,
  `validateLogRecord`, `validateMetricRecord`, `validateSpanRecord`.

## 1.1.0

- Added the `snapshot-context` group: the session-pinned snapshot plumbing
  shared by the CLI and the MCP server, plus document/chunk ID parsing. New
  exports: `OpenSnapshotOptions`, `ParsedSnapshotDocumentId`, `PinnedSnapshot`, `SNAPSHOT_CONTEXT_ERROR_CODES`, `SNAPSHOT_DOCUMENT_ID_MAX_LENGTH`, `SnapshotContext`, `SnapshotContextError`, `SnapshotContextErrorCode`, `SnapshotContextErrorContext`, `SnapshotContextErrorDetailValue`, `SnapshotContextErrorDetails`, `SnapshotDocument`, `SnapshotDocumentKind`, `documentIdOf`, `isSnapshotContextError`, `loadSnapshotRegistry`, `openPinnedSnapshot`, `openSnapshotContext`, `parseSnapshotDocumentId`, `readDocumentText`, `readUnitText`.

## 1.0.0

- Initial frozen surface: 332 exports across the schema, content, registry,
  JSON, filesystem, snapshot, configuration, session, tokenizer, index, query,
  ranking, packing and provenance groups. See `api/public-api.json`.

## Process for changing the public API

1. Change `src/index.ts`. Use an explicit export list inside an existing
   `@public-api-group` block; `export *` and new subpath exports are
   forbidden.
2. Choose the next `apiVersion` with the SemVer rule above.
3. Regenerate the contract and its history entry:

   ```bash
   UPDATE_PUBLIC_API=1 PUBLIC_API_VERSION=<next> npm test -w @nuxt-skills/core
   ```

   The run writes `api/public-api.json` and fails on purpose.
4. Add a `## <next>` section to this file naming every added, removed or
   changed export. The test checks the names.
5. Update `docs/public/API.md` section 16, run the full suite and include the
   contract diff in the pull request.
