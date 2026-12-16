---
title: SSR, SSG and hybrid rendering
sources:
  - nuxt-docs
  - nuxt-source
license: MIT
last_verified: 2026-12-16
---

# SSR, SSG and hybrid rendering

Provenance: a project-authored synthesis of the Nuxt rendering documentation
(https://nuxt.com/docs) and the public Nuxt source tree
(https://github.com/nuxt/nuxt). No upstream bytes were fetched in this
offline build; the registry declares the sources and locks local digest
content. MIT-licensed.

## 1. The decision matrix

| Need | Mode | Configuration |
| --- | --- | --- |
| Per-request HTML, personalization, live data | Universal SSR | `ssr: true` (default) |
| No server, app shell only | SPA | `ssr: false` |
| Marketing pages, docs, fixed content | SSG | `prerender: true` or `nuxt generate` |
| Mostly static with dynamic islands | Hybrid | `routeRules` per pattern |
| Fast HTML with background refresh | SWR/ISR | `swr: n` / `isr: n` |

Start from the product requirement: does the first response need to be
correct for this user, or is shared HTML acceptable? A dashboard with a
session is SSR; a blog post is prerendered; a product listing can be SWR.

## 2. Universal SSR

The server renders Vue to HTML, sends it with the payload, and the client
hydrates. Benefits: fast first paint, SEO, per-request data. Costs: a server
per request, Node APIs in the server bundle, and hydration that must match.

```ts
export default defineNuxtConfig({ ssr: true });
```

Use `useRequestHeaders`, `useRequestFetch` and `useRuntimeConfig(event)`
when the render depends on the request. Never read a browser global during
setup; guard with `import.meta.server`.

## 3. Client-only SPA

```ts
export default defineNuxtConfig({ ssr: false });
```

The server sends an app shell; Vue renders in the browser. It is the right
choice for authenticated dashboards behind a login and the wrong choice for
public content that needs SEO. An SPA still needs a server (or static host)
to deliver the shell and assets.

## 4. Static generation

`nuxt generate` builds and prerenders every route it can discover. Routes
can also be listed explicitly:

```ts
export default defineNuxtConfig({
  nitro: {
    prerender: {
      crawlLinks: true,
      routes: ["/sitemap.xml"],
    },
  },
});
```

Rules:

- A prerendered route is rendered once. It must not depend on cookies,
  headers or the current user.
- Dynamic routes need a list of concrete paths, for example from a sitemap or
  a CMS dump.
- Link crawling only finds paths reachable from the entry pages.
- The output is static files; server routes do not exist at runtime.

## 5. Hybrid rendering with route rules

```ts
export default defineNuxtConfig({
  routeRules: {
    "/": { prerender: true },
    "/blog/**": { prerender: true },
    "/products/**": { swr: 600 },
    "/account/**": { ssr: false },
    "/admin/**": { ssr: true, headers: { "x-robots-tag": "noindex" } },
    "/api/**": { cors: true },
    "/legacy/*": { redirect: { to: "/archive/**", statusCode: 301 } },
  },
});
```

| Key | Meaning | Server required |
| --- | --- | --- |
| `prerender` | Render at build time | no |
| `ssr` | Force SSR on or off | only when true |
| `swr` | Serve stale, regenerate in background | yes |
| `isr` | Incremental regeneration | preset-dependent |
| `headers` / `cors` | HTTP response policy | yes |
| `redirect` | Static or dynamic redirect | yes for dynamic |
| `cache` | Nitro cache options | yes |

The most specific matching rule wins. When two rules overlap, inspect the
generated Nitro route rules instead of guessing.

## 6. Payload extraction

The payload carries serialized `useAsyncData`/`useFetch` results from server
to client. `experimental.payloadExtraction` writes `_payload.json` files
instead of inlining the payload in every HTML document, which reduces HTML
weight and improves caching. It is an optimization, not a semantics change:
the client still hydrates with the same values.

## 7. Hydration

Hydration reuses the server DOM and attaches reactivity. A mismatch means the
server HTML and the first client render differ. Causes:

- invalid HTML nesting that the browser repairs differently,
- time, random or locale-dependent output,
- browser-only state read during setup,
- conditional rendering on `window`/`document`,
- data that differs between server and client (missing payload, different
  key, client-only cookie).

Debug by comparing the server HTML with the client render, not by disabling
hydration. Fix the source of nondeterminism.

## 8. Client-only, server-only and islands

- `<ClientOnly>` with a `fallback` slot covers SSR and the first client
  paint.
- `.client.vue` / `.server.vue` suffixes render a component only on the
  client or as a server component.
- `<NuxtIsland name="..." />` renders a server island with its own props and
  slots; `.server.vue` components are server components. Both need a server
  runtime; a static host serves only their prerendered HTML.

```vue
<template>
  <ClientOnly>
    <MapView :markers="markers" />
    <template #fallback><SkeletonMap /></template>
  </ClientOnly>
</template>
```

## 9. Error pages

`app/error.vue` renders 404, 500 and thrown errors. It receives `error` and
must clear the state to navigate away:

```ts
const props = defineProps<{ error: NuxtError }>();
function goHome() {
  clearError({ redirect: "/" });
}
```

Throw with `createError({ statusCode, statusMessage, fatal })` from pages,
plugins, server routes or composables. `fatal: true` stops the current
navigation; non-fatal errors can be handled in place with `showError`.

## 10. App manifest

The build generates an app manifest with route names, paths, layouts,
middleware and metadata used by the router. It is inside `.nuxt/` and
regenerated on every build. Never edit it; change file names or config and
rebuild. `useAppConfig()` exposes `app.config.ts` values at runtime.

## 11. Verification checklist

- Build the target preset and inspect `.output/nitro.json`.
- Curl a prerendered route with cookies and confirm it is identical.
- Curl an SSR route twice and confirm request-dependent output changes.
- Check the HTML for the expected payload or `_payload.json`.
- Run a hydration-sensitive page with the browser console open.
- Confirm that `isr`/`swr` actually work on the chosen provider.