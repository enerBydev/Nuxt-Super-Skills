---
title: Pages, dynamic segments and layouts
sources:
  - nuxt-docs
  - vue-router-docs
license: MIT
last_verified: 2026-12-16
---

# Pages, dynamic segments and layouts

Provenance: a project-authored synthesis of the Nuxt pages, routing and
layouts documentation (https://nuxt.com/docs) and the Vue Router guide
(https://router.vuejs.org/guide/). No upstream bytes were fetched in this
offline build; `sources/registry.toml` declares the sources and
`sources/registry.lock.json` locks only the local digest content. This
reference is MIT-licensed.

## 1. The source directory

Nuxt 4 uses `app/` as `srcDir`, so pages live in `app/pages/`, layouts in
`app/layouts/` and middleware in `app/middleware/`. `server/`, `public/` and
`shared/` stay at the project root. Projects that opt out with
`srcDir: "."` (or that predate Nuxt 4) keep `pages/`, `layouts/` and
`middleware/` at the root. The algorithm is identical; only the base folder
changes.

`app.vue` is the root component. A minimal routed app:

```vue
<!-- app/app.vue -->
<template>
  <NuxtLayout>
    <NuxtPage />
  </NuxtLayout>
</template>
```

If `app/pages/` does not exist, `<NuxtPage>` has nothing to render and Nuxt
serves `app.vue` alone.

## 2. How files become routes

Nuxt scans the pages directory, sorts entries and builds a Vue Router route
tree. Each `.vue` file becomes a route record:

| File | Path |
| --- | --- |
| `index.vue` | `/` |
| `about.vue` | `/about` |
| `users/index.vue` | `/users` |
| `users/[id].vue` | `/users/:id` |
| `users/[id]/edit.vue` | `/users/:id/edit` |
| `[...slug].vue` | `/:slug(.*)*` |
| `docs/[[...slug]].vue` | `/docs/:slug(.*)*?` |

Segment syntax:

- `[param]`: required parameter.
- `[[param]]`: optional parameter.
- `[...param]`: zero-or-more catch-all (matches the bare prefix too).
- `[[...param]]`: optional catch-all.
- `(group)`: route group; organizes files but adds no URL segment.
- `parent.vue` plus `parent/child.vue`: nested route, not two unrelated
  routes.

Precedence is by specificity, not by alphabet: literal segments beat dynamic
segments, required beats optional and catch-all is last. Avoid designing an
app that depends on ambiguous precedence; rename the file instead.

## 3. Nested routes

A parent page must render `<NuxtPage />` to show its children:

```vue
<!-- app/pages/users.vue -->
<template>
  <section>
    <h1>Users</h1>
    <NuxtPage />
  </section>
</template>
```

Now `/users/42` renders `users.vue` with `users/[id].vue` inside it. A parent
that does not render `<NuxtPage />` hides its children completely; this is
the most common nested-routing bug.

`<NuxtPage>` accepts `keepalive`, `transition`, `name` and a `route` override.
Use `definePageMeta({ key: ... })` when a route must remount on parameter
change instead of reusing the component.

## 4. Layouts

Layouts wrap pages:

- `app/layouts/default.vue` is used when nothing else is selected.
- `definePageMeta({ layout: "admin" })` selects `app/layouts/admin.vue`.
- `setPageLayout("admin")` changes it at runtime.
- `<NuxtLayout name="admin">` selects it manually.
- `definePageMeta({ layout: false })` disables the layout.

A layout usually contains `<slot />` where the page renders. Layout changes
trigger `layoutTransition`; page changes trigger `pageTransition`.

```vue
<!-- app/layouts/default.vue -->
<template>
  <header><NavBar /></header>
  <main><slot /></main>
  <footer><Footer /></footer>
</template>
```

## 5. Middleware

Middleware files are default exports of `defineNuxtRouteMiddleware`:

- `app/middleware/auth.ts`: named, run only when referenced.
- `app/middleware/auth.global.ts`: global, run on every navigation.
- `definePageMeta({ middleware: ["auth"] })`: page-scoped.
- Inline function in `definePageMeta({ middleware: (to) => ... })`.

Order: global middleware in alphabetical order, then page middleware in the
declared order.

Return values:

- nothing: continue,
- `navigateTo(location)`: redirect,
- `abortNavigation(reason)`: stop,
- `return false`: cancel.

```ts
export default defineNuxtRouteMiddleware((to) => {
  const auth = useAuth();
  if (!auth.isAuthenticated && to.path !== "/login") {
    return navigateTo(`/login?next=${encodeURIComponent(to.fullPath)}`);
  }
});
```

Middleware runs on the server for the first request and on the client for
later ones. Use `import.meta.server` / `import.meta.client` before touching
browser APIs. Keep it cheap: it runs before the page.

## 6. definePageMeta

`definePageMeta` is a compiler macro: Nuxt extracts it at build time and
removes it from the component. Supported keys include:

| Key | Purpose |
| --- | --- |
| `name`, `path`, `alias` | Override route identity |
| `layout` | Layout name or `false` |
| `middleware` | Named or inline middleware |
| `validate` | Guard that returns boolean or route location |
| `redirect` | Static redirect |
| `props` | Pass route params as component props |
| `keepalive`, `key` | Caching and remount control |
| `pageTransition`, `layoutTransition` | Transition options |

Values must be statically analyzable. `definePageMeta({ layout: someVar })`
does not work; compute it at runtime with `setPageLayout` instead.

`validate` runs before the page renders:

```ts
definePageMeta({
  validate: (route) => /^\d+$/.test(String(route.params.id)),
});
```

A `false` result renders the 404 page; returning a route location redirects.

## 7. Navigation

- `<NuxtLink to="/users/42">` renders an `<a>`, intercepts internal clicks,
  prefetches when visible and handles external URLs.
- `navigateTo("/users")` works in middleware, event handlers and plugins; it
  supports `{ redirectCode, external, replace }`.
- `useRouter()` exposes Vue Router's `push`, `replace`, `back` and
  `addRoute`.
- `useRoute()` returns the reactive current route: `params`, `query`,
  `hash`, `meta`, `fullPath` and `matched`.

```ts
const route = useRoute();
const userId = computed(() => String(route.params.id));
```

Query parameters are strings or arrays of strings, never numbers or
booleans. Parse them explicitly.

## 8. Router options and page extensions

`app/router.options.ts` customizes Vue Router:

```ts
import type { RouterConfig } from "@nuxt/schema";

export default <RouterConfig>{
  scrollBehavior(to, from, savedPosition) {
    return savedPosition ?? { top: 0 };
  },
};
```

`pages:extend` in `nuxt.config.ts` mutates the generated routes at build
time: add a route, rename a path, remove a page or change a component. It is
the supported escape hatch for generated routes.

## 9. Debugging checklist

1. Is the pages directory the one the project actually uses (`app/` vs
   root)?
2. Does the parent render `<NuxtPage />`?
3. Is the file name a valid segment (no uppercase, spaces or underscores in
   dynamic parts)?
4. Does `definePageMeta` contain a non-static value?
5. Is middleware redirecting in a loop? Check `to.fullPath` against the
   redirect target.
6. Is a route group or alias hiding the real path? Inspect
   `useRouter().getRoutes()` in development.