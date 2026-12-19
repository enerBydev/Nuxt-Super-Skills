---
name: nuxt-super-skills
description: Router skill that dispatches Nuxt fullstack questions to exactly one of eight domain skills.
role: router
triggers:
  - nuxt
  - vue
  - routing
  - data fetching
  - rendering
  - server routes
  - testing
  - deployment
  - enrutamiento
  - obtención de datos
  - renderizado
  - rutas de servidor
  - pruebas
  - despliegue
  - modules
  - content
  - módulos
  - contenido
sources:
  - nuxt-docs
  - nuxt-source
  - vue-docs
  - vue-router-docs
  - nitro-docs
  - vitest-docs
  - playwright-docs
  - nuxt-content-docs
license: MIT
---

# Nuxt Super Skills router

This router owns dispatch only. It assigns every Nuxt fullstack topic to
exactly one domain skill and never answers a domain question itself.

## Topic-ownership table

Every row is a machine-readable topic ID owned by exactly one skill. The
`owns:` frontmatter of each domain skill must contain exactly these topics,
and `test/content-package.test.mjs` proves that the table, the skills and
the loaded corpus agree.

| Topic | Owning skill |
| --- | --- |
| `nuxt-routing/file-based-routing` | nuxt-routing |
| `nuxt-routing/dynamic-segments` | nuxt-routing |
| `nuxt-routing/catch-all-routes` | nuxt-routing |
| `nuxt-routing/route-groups` | nuxt-routing |
| `nuxt-routing/nested-routes` | nuxt-routing |
| `nuxt-routing/layouts` | nuxt-routing |
| `nuxt-routing/nuxt-page` | nuxt-routing |
| `nuxt-routing/nuxt-link` | nuxt-routing |
| `nuxt-routing/programmatic-navigation` | nuxt-routing |
| `nuxt-routing/route-middleware` | nuxt-routing |
| `nuxt-routing/route-validation` | nuxt-routing |
| `nuxt-routing/page-meta` | nuxt-routing |
| `nuxt-routing/route-aliases` | nuxt-routing |
| `nuxt-routing/router-options` | nuxt-routing |
| `nuxt-routing/scroll-behavior` | nuxt-routing |
| `nuxt-routing/pages-extend` | nuxt-routing |
| `nuxt-routing/named-routes` | nuxt-routing |
| `nuxt-data/use-fetch` | nuxt-data |
| `nuxt-data/use-async-data` | nuxt-data |
| `nuxt-data/fetch-utility` | nuxt-data |
| `nuxt-data/use-nuxt-data` | nuxt-data |
| `nuxt-data/refresh-and-clear` | nuxt-data |
| `nuxt-data/pending-and-status` | nuxt-data |
| `nuxt-data/error-handling` | nuxt-data |
| `nuxt-data/lazy-and-immediate` | nuxt-data |
| `nuxt-data/transform-and-pick` | nuxt-data |
| `nuxt-data/request-deduplication` | nuxt-data |
| `nuxt-data/caching-keys` | nuxt-data |
| `nuxt-data/abort-controllers` | nuxt-data |
| `nuxt-data/use-state` | nuxt-data |
| `nuxt-data/use-cookie` | nuxt-data |
| `nuxt-data/payload-and-initial-state` | nuxt-data |
| `nuxt-data/server-vs-client-fetch` | nuxt-data |
| `nuxt-data/state-management` | nuxt-data |
| `nuxt-data/auto-imports` | nuxt-data |
| `nuxt-data/composables` | nuxt-data |
| `nuxt-rendering/ssr` | nuxt-rendering |
| `nuxt-rendering/ssg` | nuxt-rendering |
| `nuxt-rendering/spa` | nuxt-rendering |
| `nuxt-rendering/hybrid-rendering` | nuxt-rendering |
| `nuxt-rendering/route-rules` | nuxt-rendering |
| `nuxt-rendering/prerendering` | nuxt-rendering |
| `nuxt-rendering/isr` | nuxt-rendering |
| `nuxt-rendering/swr` | nuxt-rendering |
| `nuxt-rendering/payload-extraction` | nuxt-rendering |
| `nuxt-rendering/hydration` | nuxt-rendering |
| `nuxt-rendering/client-only` | nuxt-rendering |
| `nuxt-rendering/server-only` | nuxt-rendering |
| `nuxt-rendering/nuxt-island` | nuxt-rendering |
| `nuxt-rendering/error-pages` | nuxt-rendering |
| `nuxt-rendering/app-manifest` | nuxt-rendering |
| `nuxt-rendering/rendering-modes` | nuxt-rendering |
| `nuxt-rendering/app-component` | nuxt-rendering |
| `nuxt-rendering/app-config` | nuxt-rendering |
| `nuxt-rendering/components` | nuxt-rendering |
| `nuxt-rendering/head-management` | nuxt-rendering |
| `nuxt-rendering/lifecycle-hooks` | nuxt-rendering |
| `nuxt-rendering/plugins` | nuxt-rendering |
| `nuxt-server/nitro-engine` | nuxt-server |
| `nuxt-server/server-routes` | nuxt-server |
| `nuxt-server/api-routes` | nuxt-server |
| `nuxt-server/define-event-handler` | nuxt-server |
| `nuxt-server/request-body` | nuxt-server |
| `nuxt-server/query-params` | nuxt-server |
| `nuxt-server/router-params` | nuxt-server |
| `nuxt-server/error-handling` | nuxt-server |
| `nuxt-server/server-middleware` | nuxt-server |
| `nuxt-server/server-plugins` | nuxt-server |
| `nuxt-server/server-utils` | nuxt-server |
| `nuxt-server/cached-handlers` | nuxt-server |
| `nuxt-server/storage-layer` | nuxt-server |
| `nuxt-server/nitro-tasks` | nuxt-server |
| `nuxt-server/proxy-routes` | nuxt-server |
| `nuxt-server/websockets` | nuxt-server |
| `nuxt-server/h3-utilities` | nuxt-server |
| `nuxt-server/request-context` | nuxt-server |
| `nuxt-testing/vitest-setup` | nuxt-testing |
| `nuxt-testing/nuxt-test-utils` | nuxt-testing |
| `nuxt-testing/unit-testing` | nuxt-testing |
| `nuxt-testing/component-testing` | nuxt-testing |
| `nuxt-testing/mount-suspended` | nuxt-testing |
| `nuxt-testing/mocking` | nuxt-testing |
| `nuxt-testing/server-route-testing` | nuxt-testing |
| `nuxt-testing/e2e-playwright` | nuxt-testing |
| `nuxt-testing/browser-mode` | nuxt-testing |
| `nuxt-testing/coverage` | nuxt-testing |
| `nuxt-testing/snapshot-testing` | nuxt-testing |
| `nuxt-testing/test-environment` | nuxt-testing |
| `nuxt-deployment/nitro-presets` | nuxt-deployment |
| `nuxt-deployment/node-server` | nuxt-deployment |
| `nuxt-deployment/static-hosting` | nuxt-deployment |
| `nuxt-deployment/edge-hosting` | nuxt-deployment |
| `nuxt-deployment/vercel-preset` | nuxt-deployment |
| `nuxt-deployment/netlify-preset` | nuxt-deployment |
| `nuxt-deployment/cloudflare-preset` | nuxt-deployment |
| `nuxt-deployment/runtime-config` | nuxt-deployment |
| `nuxt-deployment/environment-variables` | nuxt-deployment |
| `nuxt-deployment/build-and-generate` | nuxt-deployment |
| `nuxt-deployment/preview-server` | nuxt-deployment |
| `nuxt-deployment/docker` | nuxt-deployment |
| `nuxt-deployment/base-url` | nuxt-deployment |
| `nuxt-deployment/asset-cdn` | nuxt-deployment |
| `nuxt-deployment/ci-builds` | nuxt-deployment |
| `nuxt-deployment/assets-and-public` | nuxt-deployment |
| `nuxt-deployment/configuration` | nuxt-deployment |
| `nuxt-modules/define-nuxt-module` | nuxt-modules |
| `nuxt-modules/module-options` | nuxt-modules |
| `nuxt-modules/module-meta` | nuxt-modules |
| `nuxt-modules/install-module` | nuxt-modules |
| `nuxt-modules/add-component` | nuxt-modules |
| `nuxt-modules/add-plugin` | nuxt-modules |
| `nuxt-modules/add-server-handler` | nuxt-modules |
| `nuxt-modules/nuxt-hooks` | nuxt-modules |
| `nuxt-modules/build-hooks` | nuxt-modules |
| `nuxt-modules/kit-utilities` | nuxt-modules |
| `nuxt-modules/module-templates` | nuxt-modules |
| `nuxt-modules/layers-and-extends` | nuxt-modules |
| `nuxt-modules/module-distribution` | nuxt-modules |
| `nuxt-content/define-content-config` | nuxt-content |
| `nuxt-content/collections` | nuxt-content |
| `nuxt-content/collection-schema` | nuxt-content |
| `nuxt-content/query-collection` | nuxt-content |
| `nuxt-content/query-builder` | nuxt-content |
| `nuxt-content/content-renderer` | nuxt-content |
| `nuxt-content/mdc-components` | nuxt-content |
| `nuxt-content/prose-components` | nuxt-content |
| `nuxt-content/content-navigation` | nuxt-content |
| `nuxt-content/content-sources` | nuxt-content |
| `nuxt-content/content-utils` | nuxt-content |
| `nuxt-content/content-deployment` | nuxt-content |

## Routing rules

1. Classify the question by the artifact being changed, not by the word
   "Nuxt": a page file is routing, a composable call is data, a rendering
   mode is rendering, a `server/` handler is server, a test file is testing,
   a build preset or environment variable is deployment, a module definition
   or layer is modules, and a `content/` file or `queryCollection` call is
   content.
2. Load exactly one domain skill. If two rows look relevant, choose the row
   that owns the file or command the user will edit or run.
3. Follow the owning skill's reference pointer for long-form knowledge; do
   not inline another domain's reference.
4. Hand back to this router when a question spans domains, and answer one
   domain at a time instead of merging two skills.
5. Never invent a domain outside this table: module authoring is
   `nuxt-modules` and content collections, MDC and content queries are
   `nuxt-content`.

## Triggers

English: Nuxt, Vue, routing, pages, layouts, middleware, data fetching,
`useFetch`, SSR, SSG, hybrid rendering, Nitro, server routes, Vitest,
Playwright, deployment, preset, runtime config, module authoring,
`defineNuxtModule`, layers, Nuxt Content, collections, MDC, `queryCollection`.

Spanish: Nuxt, Vue, enrutamiento, páginas, layouts, middleware, obtención de
datos, `useFetch`, renderizado, SSR, SSG, renderizado híbrido, Nitro, rutas de
servidor, Vitest, Playwright, despliegue, preset, configuración de runtime,
módulos, capas, contenido, colecciones, MDC, `queryCollection`.

Triggers are hints and may overlap between skills; the ownership table is the
authoritative dispatch map.

## Sources and licence

Knowledge is derived from `nuxt-docs`, `nuxt-source`, `vue-docs`,
`vue-router-docs`, `nitro-docs`, `vitest-docs`, `playwright-docs` and
`nuxt-content-docs`, declared in `sources/registry.toml`. This document is licensed MIT. Each domain skill
and reference declares its own licence and, for references, its verification
date.