---
name: nuxt-server
description: Owns the Nuxt server layer: Nitro, server and API routes, h3 event handlers, request body and query validation, router params, server errors, middleware, plugins, server utils, cached handlers, storage, tasks, proxying and websockets.
role: domain
triggers:
  - server routes
  - API routes
  - Nitro
  - defineEventHandler
  - server middleware
  - server plugins
  - h3
  - rutas de servidor
  - rutas de API
  - middleware de servidor
  - plugins de servidor
sources:
  - nuxt-docs
  - nitro-docs
license: MIT
owns:
  - nuxt-server/nitro-engine
  - nuxt-server/server-routes
  - nuxt-server/api-routes
  - nuxt-server/define-event-handler
  - nuxt-server/request-body
  - nuxt-server/query-params
  - nuxt-server/router-params
  - nuxt-server/error-handling
  - nuxt-server/server-middleware
  - nuxt-server/server-plugins
  - nuxt-server/server-utils
  - nuxt-server/cached-handlers
  - nuxt-server/storage-layer
  - nuxt-server/nitro-tasks
  - nuxt-server/proxy-routes
  - nuxt-server/websockets
  - nuxt-server/h3-utilities
  - nuxt-server/request-context
---

# Nuxt server

This skill owns the server half of a Nuxt application: the Nitro engine, the
`server/` directory, h3 event handlers and their utilities, and Nitro
features such as caching, storage and tasks.

## The Nitro engine

`nuxt build` compiles the server into `.output/server/` through Nitro. Nitro
provides the HTTP router, h3 helpers, storage, tasks, caching and the
deployment presets. Configure it under the `nitro` key of `nuxt.config.ts`;
Nuxt does not read a standalone `nitro.config.ts` and passes the server
directory and runtime config through itself.

## Directory layout

```text
server/
├── api/
│   ├── users.get.ts        GET  /api/users
│   ├── users.post.ts       POST /api/users
│   └── users/[id].get.ts   GET  /api/users/:id
├── routes/
│   └── health.ts           GET  /health
├── middleware/
│   └── auth.ts            runs on every server request
├── plugins/
│   └── startup.ts         runs once when Nitro starts
└── utils/
    └── db.ts              auto-imported server helper
```

- `server/api/**` is mounted under `/api`.
- `server/routes/**` is mounted at the root path.
- A `.get`, `.post`, `.put`, `.patch` or `.delete` suffix restricts the HTTP
  method; without a suffix the route accepts every method.
- `[id].ts` is a router parameter and `[...slug].ts` is a catch-all.
- `server/utils/` exports are auto-imported in the server context only.

## Handlers

```ts
// server/api/users/[id].get.ts
export default defineEventHandler(async (event) => {
  const id = getRouterParam(event, "id");
  if (!id) {
    throw createError({ statusCode: 400, statusMessage: "Missing id" });
  }
  const user = await db.findUser(id);
  if (!user) {
    throw createError({ statusCode: 404, statusMessage: "User not found" });
  }
  setResponseHeader(event, "cache-control", "max-age=60");
  return user;
});
```

Core h3 helpers: `getQuery`, `getRouterParam`, `getRequestHeaders`,
`readBody`, `readRawBody`, `setResponseStatus`, `setResponseHeader`,
`sendRedirect`, `sendStream`, `proxyRequest` and `createError`. Nuxt
auto-imports them in server code.

## Reading input safely

- `await readBody(event)` parses JSON or form bodies. Validate every field;
  the type is `unknown` until you narrow it.
- `getQuery(event)` returns strings or arrays of strings. Normalize before
  use.
- `getRouterParam(event, "id")` returns `string | undefined`.
- `event.context` is per-request mutable state shared by middleware and the
  handler; it never leaks across requests.
- `readValidatedBody(event, parse)` and `getValidatedQuery(event, parse)`
  accept a validation function or a schema and throw a 400 error on failure.

```ts
const body = await readValidatedBody(event, (value) => {
  if (typeof value !== "object" || value === null) throw new Error("object required");
  const { title } = value as { title?: unknown };
  if (typeof title !== "string" || title.length === 0) throw new Error("title required");
  return { title };
});
```

## Errors

`throw createError({ statusCode, statusMessage, data })` produces a JSON error
response and never leaks a stack trace to the client. Use 4xx for caller
mistakes, 5xx for server faults and a stable `data` shape if clients must
branch on the reason. Do not return an error object with status 200.

## Middleware, plugins and utils

- `server/middleware/*.ts` runs before every server route. It must either
  return nothing (continue) or return a response (the request ends). It is
  the right place for authentication context, request IDs and early rejects.
- `server/plugins/*.ts` runs once at Nitro startup for hooks, storage
  initialization and scheduled tasks. It does not run per request.
- `server/utils/*.ts` holds shared, auto-imported server helpers. Keep them
  free of module-level mutable request state.

```ts
// server/middleware/auth.ts
export default defineEventHandler((event) => {
  const token = getRequestHeader(event, "authorization");
  if (!token) throw createError({ statusCode: 401, statusMessage: "Unauthorized" });
  event.context.token = token;
});
```

## Caching, storage and tasks

- `defineCachedEventHandler(handler, { maxAge, swr, varies })` caches a
  handler response in Nitro storage. Use it for expensive, idempotent reads,
  never for per-user responses without a `varies` key.
- `useStorage("cache")` (Nitro storage) reads and writes server-side keys;
  configure mounts under `nitro.storage`.
- `cachedFunction(fn, { maxAge, name })` caches a function result.
- `server/tasks/*.ts` with `runTask("name")` supports scheduled or on-demand
  jobs. Tasks are a Nitro feature, not a request handler.

## Proxy and websockets

`proxyRequest(event, "https://example.com/api")` forwards a request and
response. Route-rule proxying is the declarative alternative. Websocket
handlers (`defineWebSocketHandler`) are Nitro/preset-dependent and often
experimental; verify the deployment target before promising them.

## Server runtime config

`useRuntimeConfig(event)` returns private and public config on the server.
Private values are never sent to the client; read them only in server code.
Pass `event` so per-request overrides and platform bindings resolve.

## Common mistakes

- Importing client-only code or `window` into a server route.
- Forgetting `await` on `readBody`; it returns a promise.
- Trusting `getQuery` values as numbers or booleans.
- Returning a response from middleware and then expecting the route to run.
- Caching a personalized response without varying by cookie or header.

## Reference

Read `references/nuxt-server/nitro-handlers.md` for the long-form handler,
validation and caching guide.

## Boundaries

Pages and navigation belong to `nuxt-routing`; fetching from components to
`nuxt-data`; rendering modes to `nuxt-rendering`; presets to
`nuxt-deployment`.