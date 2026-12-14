---
name: nuxt-routing
description: Owns Nuxt routing: file-based pages, dynamic routes, layouts, middleware and route rules.
role: domain
triggers:
  - routing
  - pages
  - dynamic routes
  - layouts
  - middleware
  - route rules
  - rutas
  - páginas
  - diseños
  - middleware de ruta
sources:
  - nuxt-docs
  - vue-router-docs
license: MIT
owns:
  - nuxt-routing/layouts
  - nuxt-routing/middleware
  - nuxt-routing/pages
  - nuxt-routing/route-rules
---

# Nuxt routing

This skill owns how a request becomes a page: the `pages/` directory,
dynamic and catch-all segments, nested layouts, route middleware and route
rules.

## Operating guide

- Start from the file path. `pages/users/[id].vue` maps to `/users/:id`;
  `pages/docs/[...slug].vue` is a catch-all.
- Use `<NuxtPage>` for the rendered route and `<NuxtLayout>` for layout
  selection. A layout is chosen by `definePageMeta({ layout: "admin" })` or
  by the layout component itself.
- Route middleware runs before navigation. Name global middleware with a
  `.global.ts` suffix and scoped middleware without it.
- Route rules are hybrid rendering and caching policy, configured under
  `routeRules` in `nuxt.config.ts`. They belong to this skill, not to the
  rendering skill, because they are attached to route patterns.
- Read `references/nuxt-routing/pages.md` before answering a question about
  pages or dynamic segments.

## Boundaries

Do not answer data-fetching, rendering-mode or server-handler questions here.
Hand them back to the router.
