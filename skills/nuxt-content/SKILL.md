---
name: nuxt-content
description: Owns Nuxt Content: defineContentConfig and collections, collection schemas and sources, queryCollection and the query builder, MDC components, prose components, ContentRenderer, navigation utilities and content deployment.
role: domain
triggers:
  - nuxt content
  - content collections
  - defineContentConfig
  - queryCollection
  - MDC
  - markdown content
  - content renderer
  - prose components
  - contenido
  - colecciones
  - consultas de contenido
  - componentes MDC
sources:
  - nuxt-content-docs
license: MIT
owns:
  - nuxt-content/define-content-config
  - nuxt-content/collections
  - nuxt-content/collection-schema
  - nuxt-content/query-collection
  - nuxt-content/query-builder
  - nuxt-content/content-renderer
  - nuxt-content/mdc-components
  - nuxt-content/prose-components
  - nuxt-content/content-navigation
  - nuxt-content/content-sources
  - nuxt-content/content-utils
  - nuxt-content/content-deployment
---

# Nuxt Content

This skill owns `@nuxt/content` v3 in a Nuxt application: the content
directory, collections, typed queries, MDC rendering and the deployment
database.

## Mental model

Content files live in `content/` at the project root (Markdown, YAML, JSON,
CSV). At build time the module parses them into a SQL database; at runtime
`queryCollection` reads that database on the server, and in the browser for
client-side navigation. The database adapter depends on the deployment mode,
so queries behave the same but storage differs.

## Collections

`content.config.ts` is the single configuration entry:

```ts
import { defineCollection, defineContentConfig } from "@nuxt/content";
import { z } from "zod";

export default defineContentConfig({
  collections: {
    blog: defineCollection({
      type: "page",
      source: "blog/*.md",
      schema: z.object({ date: z.date(), tags: z.array(z.string()) }),
      indexes: [{ columns: ["date"] }],
    }),
    authors: defineCollection({
      type: "data",
      source: "authors/*.yml",
      schema: z.object({ name: z.string() }),
    }),
  },
});
```

- Without `content.config.ts`, every file under `content/` is imported. With
  it, only files matching a collection source are.
- `type: "page"` adds `path`, `title`, `description`, `seo`, `body` and
  `navigation`; `type: "data"` is fully shaped by your schema.
- Every collection has `id`, `stem`, `extension` and `meta`.
- A file should belong to one collection; use `exclude` instead of
  overlapping sources.
- Numeric prefixes (`1.guide/2.installation.md`) order content and are
  stripped from the path.

## Schema and sources

The schema is a Zod object: it validates frontmatter (or data files) and
generates TypeScript types. Import `z` from `zod` (the re-export from
`@nuxt/content` is deprecated). Fields not in the schema still exist under
`meta`, but they are not typed or queryable.

`source` is a glob or an object:

```ts
source: {
  include: "docs/**/*.md",
  exclude: ["docs/drafts/**"],
  prefix: "/docs",
  cwd: "../shared-content",
  repository: { url: "https://github.com/org/repo", branch: "main", auth: { token: process.env.TOKEN } },
}
```

The source object accepts `include`, `exclude`, `prefix`, `cwd`, `repository`,
`authToken` and, inside `repository`, `url`, `branch`, `tag` and `auth`.

`prefix` applies to page collections and must start with `/`. Never commit
repository credentials; read them from the environment.

## Querying

`queryCollection` is auto-imported in Vue and Nitro:

```ts
const route = useRoute();
const { data: page } = await useAsyncData(route.path, () =>
  queryCollection("docs").path(route.path).first(),
);

const { data: recent } = await useAsyncData("recent", () =>
  queryCollection("blog")
    .where("date", "<", "2025-01-01")
    .andWhere((q) => q.where("published", "=", true).orWhere((q2) => q2.where("featured", "=", true)))
    .select("title", "path", "date")
    .order("date", "DESC")
    .limit(10)
    .all(),
);
```

Builder methods: `path`, `where`, `andWhere`, `orWhere`, `select`,
`order`, `limit`, `skip`, `all`, `first` and `count(field?, distinct?)`.
`where` takes SQL operators: `=`, `>=`, `<=`, `>`, `<`, `<>`, `IN`,
`NOT IN`, `BETWEEN`, `NOT BETWEEN`, `IS NULL`, `IS NOT NULL`, `LIKE`
and `NOT LIKE`. On the server pass the event first:
`queryCollection(event, "docs")`.

Wrap queries in `useAsyncData` with a stable key so SSR and client
navigation share the result and the request is deduplicated.

## Rendering and MDC

`<ContentRenderer :value="page" />` turns the `body` AST into a template.
It renders Markdown documents queried from collections; data-collection
documents have no body AST. Useful props:
`tag`, `excerpt`, `components`, `data`, `prose` and `unwrap`.

Markdown supports the MDC syntax:

```mdc
::alert{type="warning"}
Default slot with **Markdown**.
#description
Named slot content.
::
```

- `::component` ... `::` is a block component; it needs a `<slot />`.
- `#slot-name` selects a named slot.
- `{type="warning"}` passes literal props; `:type="type"` binds a
  frontmatter value; `{:items='[1,2]'}` decodes JSON-like values.
- Components used from Markdown must be global or live in
  `components/content/`.
- Inline attributes: `[text]{.class #id style="color: red"}`.

## Prose components

Every Markdown element renders through a Prose component (`ProseH1`,
`ProseP`, `ProsePre`, `ProseA`, ...). Override one by creating a component
with the same name and props in `components/content/`; do not rename it.
`ProsePre` receives `code`, `language`, `filename`, `highlights` and
`meta`. Syntax highlighting is Shiki, configured under
`content.build.markdown.highlight`.

## Navigation and utilities

- `queryCollectionNavigation("docs")` returns the navigation tree; it reads
  frontmatter `navigation` and directory `.navigation.yml` files.
- `queryCollectionItemSurroundings("docs", "/path")` returns previous/next
  items.
- `queryCollectionSearchSections("docs")` returns searchable sections.
- All three are available on the server with `event` first and return a
  chainable promise that accepts `where`, `order` and friends.

## Deployment caveats

| Target | Database | Caveat |
| --- | --- | --- |
| Node server | SQLite (`better-sqlite3`) | Needs glibc >= 2.29; the database loads on boot |
| Static / SSG | WASM SQLite in the browser | Queries run client-side after `nuxt generate`; prerender the pages you need |
| Serverless / edge | External: Cloudflare D1, PostgreSQL, LibSQL/Turso | Configure `content.database`; instances are stateless |
| Lambda-like | SQLite in `/tmp` | Only `/tmp` is writable |

Configure the database under the `content` key of `nuxt.config.ts`
(`content.database.type`, `url`, `bindingName`, `authToken`). On serverless,
prerender what you can with route rules; every request otherwise rebuilds a
fresh instance. Static output cannot run live content queries on the server.

## Common mistakes

- Querying a collection before defining it, or expecting files without a
  matching `source` to appear once `content.config.ts` exists.
- Using a frontmatter field that is missing from the schema and expecting it
  to be typed.
- Forgetting `useAsyncData` around a query, so it refetches on every render.
- Rendering the raw `body` object instead of `<ContentRenderer>`.
- Overriding a Prose component with a different name or props.
- Assuming SQLite works on a serverless platform; configure an external
  database.
- Committing a repository token in a collection source.

## Reference

Read `references/nuxt-content/content-queries.md` for the long-form
collection, query, rendering and deployment guide.

## Boundaries

Generic Nuxt data fetching belongs to `nuxt-data`; the content module's
build-time hooks belong to `nuxt-modules`; rendering modes to
`nuxt-rendering`; deployment presets to `nuxt-deployment`.
