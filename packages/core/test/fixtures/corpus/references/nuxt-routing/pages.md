---
title: File-based pages and dynamic routes
sources:
  - nuxt-docs
license: CC-BY-4.0
last_verified: 2026-12-01
---

# Pages

Provenance: derived from the Nuxt pages documentation at
https://nuxt.com/docs/guide/directory-structure/pages, retrieved 2026-12-01,
licensed CC-BY-4.0. The pinned version and commit live in the source
registry; this reference only summarizes the routing behavior.

## File-based mapping

`pages/` is optional: when it exists, every `.vue` file becomes a route and
its directory path becomes the URL path.

| File | Route |
| --- | --- |
| `pages/index.vue` | `/` |
| `pages/about.vue` | `/about` |
| `pages/users/index.vue` | `/users` |
| `pages/users/[id].vue` | `/users/:id` |
| `pages/docs/[...slug].vue` | `/docs/:slug(.*)*` |
| `pages/(marketing)/pricing.vue` | `/pricing` (route group) |
| `pages/_legacy.vue` | nested route without a URL segment |

## Dynamic segments

- `[id]` is a required parameter.
- `[[id]]` is optional.
- `[...slug]` is a catch-all; `[[...slug]]` is an optional catch-all.
- Parameters are read with `const route = useRoute()` and
  `route.params.id`. Type them with `useRoute<"users-id">()` when the
  generated route types are enabled.

## Navigation and metadata

`<NuxtLink to="/users/42">` renders an accessible link and prefetches the
target route. `navigateTo("/login")` and `await router.push(...)` perform
programmatic navigation.

`definePageMeta` is compiled out of the component: it can set `layout`,
`middleware`, `name`, `path`, `alias` and `validate`. It cannot hold
runtime values that are not statically analyzable.

## Layouts and nested routes

A page renders inside `layouts/default.vue` unless it selects another
layout. A parent page with `<NuxtPage />` creates nested routes: the parent
`pages/users.vue` renders for both `/users` and `/users/42`.

## Common mistakes

- A static segment and a dynamic segment at the same level: prefer the
  static file, because Nuxt sorts routes so literal segments win.
- Forgetting that a trailing `index.vue` changes `/users/1` into
  `/users/1/index` when placed incorrectly.
- Assuming `route.params` is typed without generated route types.
