---
name: nuxt-routing
description: Owns Nuxt routing: file-based pages, dynamic and catch-all segments, route groups, nested routes, layouts, navigation, route middleware, page metadata, aliases and router options.
role: domain
triggers:
  - routing
  - pages
  - dynamic routes
  - catch-all routes
  - layouts
  - route middleware
  - navigation
  - nuxt-link
  - definePageMeta
  - pages:extend
  - rutas
  - páginas
  - segmentos dinámicos
  - diseños
  - middleware de ruta
  - navegación
  - enlaces
  - validación de ruta
sources:
  - nuxt-docs
  - vue-router-docs
license: MIT
owns:
  - nuxt-routing/file-based-routing
  - nuxt-routing/dynamic-segments
  - nuxt-routing/catch-all-routes
  - nuxt-routing/route-groups
  - nuxt-routing/nested-routes
  - nuxt-routing/layouts
  - nuxt-routing/nuxt-page
  - nuxt-routing/nuxt-link
  - nuxt-routing/programmatic-navigation
  - nuxt-routing/route-middleware
  - nuxt-routing/route-validation
  - nuxt-routing/page-meta
  - nuxt-routing/route-aliases
  - nuxt-routing/router-options
  - nuxt-routing/scroll-behavior
  - nuxt-routing/pages-extend
  - nuxt-routing/named-routes
---

# Nuxt routing

This skill owns how a URL becomes a page: the `pages/` directory, dynamic
segments, route groups, nested routes, layouts, navigation, route middleware,
page metadata and Vue Router options.

## Where routes live (Nuxt 4)

Nuxt 4 uses `app/` as the source directory by default. Older or reconfigured
projects may keep the same folders at the repository root; the file names and
semantics do not change.

| Path | Meaning |
| --- | --- |
| `app/pages/` | File-based routes; optional, but enables `<NuxtPage>` |
| `app/layouts/` | Named layout wrappers, `default.vue` by convention |
| `app/middleware/` | Named route middleware; `*.global.ts` runs on every navigation |
| `app/router.options.ts` | Vue Router options such as `scrollBehavior` |
| `app/app.vue` | Root component; usually renders `<NuxtLayout><NuxtPage /></NuxtLayout>` |
| `nuxt.config.ts` | `pages:extend` hook and router-related build options |

## File-to-route mapping

| File under `app/pages/` | Route |
| --- | --- |
| `index.vue` | `/` |
| `about.vue` | `/about` |
| `users/index.vue` | `/users` |
| `users/[id].vue` | `/users/:id` (required parameter) |
| `users/[[id]].vue` | `/users/:id?` (optional parameter) |
| `docs/[...slug].vue` | `/docs/:slug(.*)*` (catch-all) |
| `docs/[[...slug]].vue` | optional catch-all |
| `(marketing)/pricing.vue` | `/pricing` (group adds no URL segment) |
| `users.vue` + `users/[id].vue` | nested: the parent renders `<NuxtPage>` |

Rules that matter in practice:

- A literal file wins over a dynamic one at the same level; do not rely on
  directory order.
- A parent page must render `<NuxtPage />` or its children never appear.
- Repeating `index.vue` at the wrong depth changes the URL; keep one index per
  directory that should end there.
- `definePageMeta` is a compiled macro. It accepts statically analyzable
  values only; it cannot read a runtime variable or an imported binding.

```ts
// app/pages/users/[id].vue
definePageMeta({
  layout: "admin",
  middleware: ["auth"],
  validate: (route) => /^\d+$/.test(String(route.params.id)),
});
```

## Layouts and nested pages

`app/layouts/default.vue` wraps every page unless the page selects another
layout through `definePageMeta({ layout: "admin" })` or `setPageLayout`.
`<NuxtLayout>` also accepts a `name` prop for manual control. A parent page
with children is a nested route: `app/pages/users.vue` renders for both
`/users` and `/users/42`, and its `<NuxtPage />` renders the child.

## Route middleware

```ts
// app/middleware/auth.ts (named; app/middleware/auth.global.ts is global)
export default defineNuxtRouteMiddleware((to, from) => {
  const user = useUser();
  if (!user.value) return navigateTo("/login", { redirectCode: 302 });
});
```

- Return `navigateTo(...)` to redirect, `abortNavigation(...)` to stop, or
  nothing to continue.
- Middleware runs on the server for the initial request and on the client for
  later navigations; guard browser-only APIs with `import.meta.client`.
- Never perform a heavy fetch in middleware: it delays every matched route.
  Prefer a plugin or a composable.

## Navigation

- `<NuxtLink to="/users/42">` renders an anchor, prefetches visible links and
  handles external versus internal targets.
- `navigateTo("/login")` is the SSR-safe programmatic navigation helper;
  `useRouter().push(...)` is the raw Vue Router instance.
- `const route = useRoute()` is reactive; `route.params`, `route.query`,
  `route.meta` and `route.fullPath` are the common fields.

## Router customization

- `pages:extend` in `nuxt.config.ts` lets you add, rename or remove generated
  routes before the router is built.
- `app/router.options.ts` exports `RouterConfigOptions` for
  `scrollBehavior`, custom routes or `parseQuery`.
- Route aliases can be declared in `definePageMeta({ alias: [...] })`.
- Named routes come from `definePageMeta({ name: ... })`; prefer
  `router.push({ name, params })` when the path is not stable.
- Route groups are for organization only; they never appear in the URL.

## Common mistakes

- Putting a page in `pages/` when the project uses the Nuxt 4 `app/pages/`
  default, so it silently never registers.
- Reading `route.params.id` as a string and comparing it to a number.
- Forgetting `<NuxtPage />` in a parent page or in `app.vue`.
- Using `window` or `document` in middleware during SSR.

## Reference

Read `references/nuxt-routing/pages-and-layouts.md` for the long-form
treatment of pages, dynamic segments and layouts.

## Boundaries

Data fetching, rendering modes, server handlers, tests and deployment
belong to their own skills. Hand them back to the router.