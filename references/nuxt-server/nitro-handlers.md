---
title: Nitro handlers, middleware and server utilities
sources:
  - nuxt-docs
  - nitro-docs
license: MIT
last_verified: 2026-12-16
---

# Nitro handlers, middleware and server utilities

Provenance: a project-authored synthesis of the Nuxt server documentation
(https://nuxt.com/docs) and the Nitro documentation (https://nitro.build/).
No upstream bytes were fetched in this offline build; the registry declares
the sources and locks local digest content. MIT-licensed.

## 1. Request lifecycle

For a server request Nitro roughly does:

1. match a route from `server/api` or `server/routes`,
2. run `server/middleware/*` in order,
3. run the matched handler,
4. serialize the returned value (object to JSON, string to text, stream
   untouched),
5. convert a thrown `createError` into a JSON error response.

Plugins in `server/plugins/*` run once at startup, not per request.

## 2. Routes and methods

| File | Route |
| --- | --- |
| `server/api/hello.ts` | `/api/hello`, every method |
| `server/api/hello.get.ts` | `GET /api/hello` |
| `server/api/users/[id].ts` | `/api/users/:id` |
| `server/api/files/[...path].ts` | `/api/files/**` |
| `server/routes/health.ts` | `/health` |

Use method suffixes. A route without one accepts every method, which hides
mistakes such as a GET handler that also answers POST.

## 3. A complete handler

```ts
// server/api/posts/index.post.ts
export default defineEventHandler(async (event) => {
  const body = await readBody<unknown>(event);
  if (typeof body !== "object" || body === null) {
    throw createError({ statusCode: 400, statusMessage: "Body must be an object" });
  }
  const { title, body: text } = body as { title?: unknown; body?: unknown };
  if (typeof title !== "string" || title.trim() === "") {
    throw createError({ statusCode: 400, statusMessage: "title is required" });
  }
  const post = await createPost({ title: title.trim(), body: typeof text === "string" ? text : "" });
  setResponseStatus(event, 201);
  return post;
});
```

In h3 v2 `defineEventHandler` accepts a handler function or an object with
`middleware`, `handler` and `meta`. The h3 v1 hook shape (`onRequest`,
`onBeforeResponse`, `onResponse`) and `event.node` are v1-only APIs: do not
assume them in current Nuxt code. Return a value instead of ending the
response yourself; returning keeps h3 in control of headers and
serialization.

## 4. Reading the request

- `getQuery(event)`: record of `string | string[]`.
- `getRouterParam(event, "id")`: `string | undefined`.
- `getRequestHeader(event, "authorization")`: `string | undefined`.
- `getRequestHeaders(event)`: all headers as a record.
- `readBody(event)`: parsed body; `readRawBody` for bytes.
- `readMultipartFormData(event)`: uploaded files.
- `getCookie(event, "name")` / `setCookie(event, ...)`.

Validate and narrow every value. Environment-provided query values are
always strings; `?page=2` is not a number.

## 5. Validation helpers

`readValidatedBody(event, parse)` and `getValidatedQuery(event, parse)`
accept a function or a schema object with a `parse` method. On failure they
throw a 400 error.

```ts
const { id } = await readValidatedBody(event, (value) => {
  if (typeof value !== "object" || value === null || !("id" in value)) {
    throw new Error("id is required");
  }
  const id = (value as { id: unknown }).id;
  if (typeof id !== "string") throw new Error("id must be a string");
  return { id };
});
```

The same pattern works with a schema library when the project already has
one; this reference does not add a dependency.

## 6. Responses and errors

- Return an object: JSON with `content-type: application/json`.
- Return a string: text.
- `setResponseStatus(event, 201)`, `setResponseHeader(event, name, value)`.
- `sendRedirect(event, "/login", 302)`.
- `createError({ statusCode, statusMessage, data })` throws an h3 error.
- `sendStream(event, stream)` for large files.
- `sendNoContent(event, 204)` for empty success.

Error responses include `statusCode`, `statusMessage`, `message` and the
optional `data`. Do not leak stack traces, SQL or file paths in
`statusMessage`.

## 7. Middleware

```ts
// server/middleware/request-id.ts
export default defineEventHandler((event) => {
  event.context.requestId = crypto.randomUUID();
  setResponseHeader(event, "x-request-id", event.context.requestId);
});
```

Rules:

- Runs for every server request, including API and asset routes that reach
  Nitro.
- Returning a value ends the request. Return nothing to continue.
- Throwing an error aborts the request.
- Keep it fast and free of per-request global state.
- Authenticate here only if every route should be protected; otherwise use a
  server util in the routes that need it.

## 8. Plugins

```ts
// server/plugins/startup.ts
export default defineNitroPlugin((nitroApp) => {
  nitroApp.hooks.hook("request", (event) => {
    event.context.startedAt = Date.now();
  });
});
```

Plugins run once when the server starts. Use them for hooks, storage
initialization, task registration and shutdown handlers, not for per-request
authorization.

## 9. Server utils

Files in `server/utils/` are auto-imported into server code. They are the
right place for database clients, auth helpers and response shapers.

```ts
// server/utils/auth.ts
export function requireUser(event: H3Event) {
  const user = event.context.user;
  if (!user) throw createError({ statusCode: 401, statusMessage: "Unauthorized" });
  return user;
}
```

Beware module-level mutable state: a Node server is long-lived and shared
across requests. Per-request data belongs on `event.context`.

## 10. Caching

```ts
export default defineCachedEventHandler(
  async (event) => await listProducts(getQuery(event)),
  {
    maxAge: 60,
    swr: true,
    varies: ["cookie"],
    getKey: (event) => `products-${getQuery(event).category ?? "all"}`,
  },
);
```

- `maxAge` is in seconds; `swr` serves stale while refreshing.
- `varies` includes headers/cookies in the key; omit it for anonymous data.
- `getKey` builds a key from the request.
- `cachedFunction(fn, { maxAge })` caches a function result.
- Never cache a personalized response without varying on the identity.
- Route rules can also cache: `/api/**`: `{ cache: { maxAge: 60 } }`.

## 11. Storage and tasks

`useStorage("cache")` reads and writes Nitro storage; mounts are configured
under `nitro.storage`. It works in memory during development and on the
provider's backing store in production.

`server/tasks/*.ts` defines jobs run with `runTask("name")`, from a plugin
hook, a scheduled trigger or the CLI. Tasks are for background work, not for
request handlers.

## 12. Proxying and websockets

`proxyRequest(event, target)` forwards method, headers, body and response.
Use it for a controlled upstream, never with an unvalidated user-supplied
URL (SSRF). Route rules offer a declarative proxy.

Websocket support (`defineWebSocketHandler`) depends on the Nitro version and
the deployment preset. Verify the target before promising a realtime feature;
many serverless platforms do not support long-lived sockets.

## 13. Runtime config on the server

```ts
const config = useRuntimeConfig(event);
const secret = config.apiSecret;       // private, server only
const base = config.public.apiBase;    // public, also on the client
```

Pass `event` so platform bindings resolve. Never log private config values.

## 14. Testing server routes

Use `@nuxt/test-utils/e2e` with `setup({ server: true })` and call the route
with `$fetch`. Assert status codes and bodies, including error cases. A unit
test of the handler alone misses the route tree and middleware.

## 15. Security checklist

- Validate method, params, query and body.
- Authenticate before reading private data; authorize per resource.
- Use parameterized database queries.
- Return generic errors; log details server-side.
- Rate-limit expensive endpoints at the edge or in middleware.
- Do not proxy arbitrary URLs.
- Keep private runtime config out of responses and logs.