---
title: Nuxt Content collections, queries and rendering
sources:
  - nuxt-content-docs
license: MIT
last_verified: 2026-12-19
---

# Nuxt Content collections, queries and rendering

Provenance: a project-authored synthesis of the Nuxt Content v3 documentation
(https://content.nuxt.com/). No upstream bytes are redistributed here; the
source registry declares the source and locks local digest content.
MIT-licensed.

## 1. The pipeline

```text
content/*.md  ->  parse (Markdown -> AST)  ->  SQL database
    ->  queryCollection(...)  ->  document with body AST
    ->  <ContentRenderer :value="document" />  ->  HTML
```

The parse happens at build time. The query runs on the server during SSR and
in the browser for client-side navigation. The database adapter is chosen by
the deployment target, which is why a query is portable but a database
configuration is not.

## 2. Configuration and collections

`content.config.ts` (project root) exports `defineContentConfig` with a
`collections` map. Each entry is `defineCollection({ type, source?, schema?,
indexes? })`.

- `type: "page"`: one file maps to one URL; Content generates `path`,
  `title`, `description`, `seo`, `body` and `navigation`.
- `type: "data"`: structured files (JSON, YAML, CSV) with a schema you own.
- Without a config file every file in `content/` is imported; with one, only
  matching sources are.
- A document should live in one collection; overlapping globs break live
  reload.
- File and directory prefixes like `1.guide` and `02.intro.md` set order and
  are removed from the generated path. Use `.` as the separator.

## 3. Schema and indexes

The schema is a Zod object applied to frontmatter (page) or file data
(data). It both validates and types the query result. Import `z` from `zod`; the
re-export from `@nuxt/content` is deprecated.

Page built-ins can be overridden by declaring them in the schema. Fields not
in the schema remain under `meta` but are untyped and cannot be filtered by
the typed builder. `indexes: [{ columns: ["category", "price"], unique: false
}]` creates database indexes; index the columns used by `where` and
`order`. Composite and unique indexes are supported, and an index name can
be provided.

`<!--more-->` produces an excerpt; declare an `excerpt` field in the schema
to use it.

## 4. Sources

`source` is a glob or `{ include, exclude?, prefix?, cwd?, repository?, auth? }`.

- `include` is required; `exclude` removes matches.
- `prefix` (page only) prefixes generated paths and must start with `/`.
  By default the static prefix of the glob is used.
- `cwd` points outside `content/`, for example a package's docs.
- `repository` clones a remote Git repository (optionally with `branch`,
  `tag` and `auth`) before matching `include`; keep credentials in
  environment variables.

## 5. The query builder

`queryCollection(collection)` returns a builder; on the server use
`queryCollection(event, collection)`.

| Method | Meaning |
| --- | --- |
| `path(p)` | Exact match on the generated page path (trailing slash removed) |
| `where(field, op, value)` | One SQL condition |
| `andWhere(fn)` / `orWhere(fn)` | Grouped conditions |
| `select(...fields)` | Return only these fields |
| `order(field, "ASC"|"DESC")` | Sort |
| `limit(n)` / `skip(n)` | Pagination |
| `all()` / `first()` / `count(field?, distinct?)` | Execute |

Operators: `=`, `>=`, `<=`, `>`, `<`, `<>`, `IN`, `NOT IN`, `BETWEEN`,
`NOT BETWEEN`, `IS NULL`, `IS NOT NULL`, `LIKE`, `NOT LIKE`.

```ts
// List pages under a path without matching a sibling prefix.
queryCollection("docs")
  .where("path", "LIKE", "/docs/getting-started/%")
  .where("extension", "=", "md")
  .order("path", "ASC")
  .all();
```

Queries are async. Wrap them in `useAsyncData` with a stable key in components
so SSR and hydration share one result; on the server, awaiting the builder in
an event handler is enough.

## 6. Navigation utilities

- `queryCollectionNavigation(collection, fields?)` builds the tree from
  `navigation` frontmatter and `.navigation.yml`; entries can be excluded
  with `navigation: false`.
- `queryCollectionItemSurroundings(collection, path, opts?)` returns the
  previous/next items.
- `queryCollectionSearchSections(collection, opts?)` flattens headings into
  searchable sections.
- `useSearchCollection(collection)` provides client-only full-text search on
  top of SQLite FTS5 in the browser, with BM25 ranking and snippets.

The three `queryCollection*` helpers return chainable promises that accept
`where`, `andWhere`, `orWhere` and `order`; `useSearchCollection` returns
`{ status, search, init }`.

## 7. Rendering

`<ContentRenderer :value="doc" />` renders the AST of a Markdown document. Props worth knowing:
`tag` (root element), `excerpt` (render only the excerpt), `components`
(per-render MDC overrides), `data` (variables for `{{ $doc.x }}` binding),
`prose` (Prose components or plain HTML tags) and `unwrap`.

MDC in Markdown:

- Block: `::name` ... `::` (default slot), `#slot` for named slots.
- Props: `{key="value"}` literal, `:key="frontmatterField"` bound,
  `{:key='{"json":true}'}` decoded.
- Attributes on text, links, images and code: `[text]{.class #id}`.
- Data binding: `{{ $doc.title || "Untitled" }}`.

Components must be global or in `components/content/`. Prose components are
overridden by name in `components/content/` (for example `ProseP.vue`) and
must keep the original props. Shiki highlights code; theme and languages live
under `content.build.markdown.highlight`.

## 8. Deployment

| Mode | Adapter | What to verify |
| --- | --- | --- |
| Node server | SQLite via `better-sqlite3` | glibc >= 2.29 on the host |
| Static (SSG) | WASM SQLite in the browser | Pages are prerendered; client navigation still queries |
| Serverless / edge | D1, PostgreSQL, LibSQL | `content.database` points at the real service |
| Lambda-like | SQLite in `/tmp` | Only `/tmp` is writable |

Serverless instances are stateless: keep content queries off the hot path by
prerendering with route rules, or accept a fresh instance per request. Static
hosting never runs server queries; the browser database serves them after
hydration. Always test the real preset, because the local dev database proves
nothing about the deployed adapter.

## 9. Debugging checklist

1. Is the file inside a declared collection source?
2. Does the schema declare the field you filter on?
3. Is the query wrapped in `useAsyncData` with a unique key?
4. Is `ContentRenderer` receiving the queried document, not the raw body?
5. Does the deployment target support the configured database?
6. Are indexes present for the filtered columns?

## 10. Pitfalls

- Rendering Markdown files from outside a collection.
- Two collections matching the same file.
- Expecting frontmatter to be queryable without a schema entry.
- Using `path()` with a trailing slash: it is normalized, but sibling matches
  need `where("path", "LIKE", ...)`.
- Storing secrets in collection source auth fields.
- Assuming the dev SQLite file ships to production.
