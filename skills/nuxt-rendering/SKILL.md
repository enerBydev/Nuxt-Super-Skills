---
name: nuxt-rendering
description: Owns Nuxt rendering: universal SSR, client-only SPA, static generation, hybrid rendering with route rules, prerendering, ISR and SWR, payload extraction, hydration, client/server-only components, islands and error pages.
role: domain
triggers:
  - rendering
  - SSR
  - SSG
  - SPA
  - hybrid rendering
  - route rules
  - prerender
  - hydration
  - renderizado
  - renderizado híbrido
  - reglas de ruta
  - hidratación
sources:
  - nuxt-docs
  - nuxt-source
license: MIT
owns:
  - nuxt-rendering/ssr
  - nuxt-rendering/ssg
  - nuxt-rendering/spa
  - nuxt-rendering/hybrid-rendering
  - nuxt-rendering/route-rules
  - nuxt-rendering/prerendering
  - nuxt-rendering/isr
  - nuxt-rendering/swr
  - nuxt-rendering/payload-extraction
  - nuxt-rendering/hydration
  - nuxt-rendering/client-only
  - nuxt-rendering/server-only
  - nuxt-rendering/nuxt-island
  - nuxt-rendering/error-pages
  - nuxt-rendering/app-manifest
  - nuxt-rendering/rendering-modes
  - nuxt-rendering/app-component
  - nuxt-rendering/app-config
  - nuxt-rendering/components
  - nuxt-rendering/head-management
  - nuxt-rendering/lifecycle-hooks
  - nuxt-rendering/plugins
---

# Nuxt rendering

This skill owns how Nuxt produces HTML for a route: the global rendering
mode, per-route route rules, prerendering, incremental and stale strategies,
the payload, hydration and the components that control which side renders.

## The four modes

| Mode | Configuration | HTML at request time |
| --- | --- | --- |
| Universal SSR | `ssr: true` (default) | Rendered on the server for every request |
| Client-only SPA | `ssr: false` | An app shell; Vue renders in the browser |
| Static generation | `nuxt generate` or `nitro.prerender` | Prebuilt at build time |
| Hybrid | `routeRules` per pattern | Mixed per route |

`ssr: false` can also be set per route through a route rule, which gives a
prerendered marketing site with an SPA dashboard in the same build.

## Route rules

Route rules are the hybrid-rendering contract in `nuxt.config.ts`. They are
matched by route pattern and compiled into Nitro rules.

```ts
export default defineNuxtConfig({
  routeRules: {
    "/": { prerender: true },
    "/blog/**": { prerender: true },
    "/products/**": { swr: 3600 },
    "/dashboard/**": { ssr: false },
    "/api/**": { cors: true },
    "/old-page": { redirect: "/new-page" },
  },
});
```

- `prerender: true` renders the route at build time.
- `ssr: false` serves a client-rendered shell for that pattern.
- `swr: <seconds>` serves stale HTML while regenerating in the background.
- `isr: <seconds>` is incremental static regeneration; support depends on the
  deployment preset.
- `redirect`, `headers`, `cors` and `cache` attach HTTP behavior.
- Rules are ordered by specificity; a more specific pattern wins. Check the
  built Nitro output when two rules overlap.

`nuxt generate` is `nuxt build` plus prerendering of every discovered route.
When link crawling is disabled, list routes explicitly:

```ts
export default defineNuxtConfig({
  nitro: { prerender: { routes: ["/sitemap.xml", "/blog/hello"] } },
});
```

## Payload and hydration

Nuxt serializes `useAsyncData`/`useFetch` results into the payload so the
client does not refetch during hydration. Payload extraction can move it into
a separate file; it is configured under `experimental.payloadExtraction` and
is useful to shrink HTML.

Hydration mismatches come from markup or state that differs between server
and client. Frequent causes:

- invalid HTML nesting (for example a block element inside a paragraph),
- `Date.now()`, `Math.random()` or locale-dependent formatting in render,
- reading `window`, `document` or `localStorage` during setup without a
  client guard,
- data fetched with a bare `$fetch` during setup and fetched again on the
  client,
- conditional markup based on a browser-only flag.

Use `import.meta.server` / `import.meta.client`, `onNuxtReady`, `useHydration`
or the components below instead of guessing.

## Client-only and server-only

- `<ClientOnly>` renders its default slot only in the browser; its
  `fallback` slot covers SSR and the first client render.
- `.client.vue` components render only in the browser and `.server.vue`
  components render on the server as server components.
- `<NuxtClientFallback>` renders server HTML and replaces it on the client
  when hydration fails for that subtree.

```vue
<template>
  <ClientOnly>
    <Chart :points="points" />
    <template #fallback><p>Loading chart…</p></template>
  </ClientOnly>
</template>
```

## App shell and cross-cutting pieces

- `app/app.vue` is the root; it renders the layout/page tree and global
  providers.
- `app/app.config.ts` holds reactive, non-secret app metadata; read it with
  `useAppConfig()`.
- `app/components/` is auto-imported by name; keep presentational components
  free of server-only imports.
- `useHead`, `useSeoMeta` and `useHeadSafe` manage the document head per page;
  do not set the same title in both layout and page.
- `app/plugins/*.ts` run once per app instance (a server request or a client
  session). A plugin can inject helpers through `nuxtApp.provide`.
- Lifecycle hooks such as `app:mounted`, `page:finish`, `app:rendered` and
  `app:error` are registered with `nuxtApp.hook(...)`.

## Islands and server components

`<NuxtIsland name="HeavyWidget" :props="props" />` renders a server-only
island; `.server.vue` components are server components. Islands keep their
own HTML out of the client bundle, at the cost of a server round trip for
updates. They require a server runtime; static-only hosting serves the
prerendered island HTML.

## Error pages

`app/error.vue` is the full-page error component. It receives
`error: NuxtError` and must call `clearError({ redirect: "/" })` to leave the
error state. Throw with `createError` from pages, composables, server routes
or plugins; `fatal: true` decides whether navigation continues.

```ts
throw createError({ statusCode: 404, statusMessage: "Post not found", fatal: true });
```

## App manifest and route data

The app manifest is generated at build time and describes routes, layouts and
metadata for the router. Do not edit `.nuxt/` output by hand; change
configuration or file names and rebuild. `useAppConfig()` reads `app.config.ts`
values at runtime.

## Common mistakes

- Expecting `isr` to work on every preset: it is provider-dependent.
- Setting `prerender: true` on a route that reads cookies or request headers;
  the prerendered HTML is written once.
- Mixing `ssr: false` globally with `prerender: true` per route and assuming
  real HTML: the shell is what gets prerendered.
- Debugging a hydration warning by disabling hydration instead of removing
  the server/client divergence.

## Reference

Read `references/nuxt-rendering/ssr-ssg-hybrid.md` for the long-form mode
comparison and decision guide.

## Boundaries

Route files and navigation belong to `nuxt-routing`; data fetching belongs
to `nuxt-data`; Nitro handlers to `nuxt-server`; presets to
`nuxt-deployment`.