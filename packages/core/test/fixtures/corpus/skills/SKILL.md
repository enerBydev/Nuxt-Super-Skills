---
name: nuxt-super-skills
description: Router skill that dispatches Nuxt fullstack questions to exactly one domain skill.
role: router
triggers:
  - nuxt
  - routing
  - pages
  - middleware
  - data fetching
  - rendering
  - server routes
sources:
  - nuxt-docs
license: MIT
---

# Nuxt Super Skills router

Dispatch each question to exactly one domain skill. Triggers are hints and
may overlap between skills; the ownership table is the authoritative
dispatch map.

| Topic | Owning skill |
| --- | --- |
| File-based pages, dynamic routes, layouts, route middleware, route rules | nuxt-routing |
| Data fetching, state, caching and invalidation | nuxt-data |
| SSR, SSG, ISR, hybrid rendering and payload extraction | nuxt-rendering |
| Nitro server routes, server middleware and server utilities | nuxt-server |
| Unit, component and end-to-end testing | nuxt-testing |
| Presets, deployment targets and environment configuration | nuxt-deployment |

## Dispatch rules

1. Identify the topic from the question, not from the word "Nuxt".
2. Look up the topic in the table and load that skill.
3. If two rows seem to apply, choose the row that owns the artifact being
   changed: a page file belongs to nuxt-routing, a server handler to
   nuxt-server.
4. Never merge two domain skills into one answer when one owner is enough.

The router owns dispatch only. It does not own a topic itself.
