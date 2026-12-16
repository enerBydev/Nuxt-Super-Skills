---
name: nuxt-data
description: Owns Nuxt data fetching and state: useFetch, useAsyncData, $fetch, caching keys, refresh and clear, error and pending status, lazy requests, deduplication, aborting, useState, useCookie and shared state.
role: domain
triggers:
  - data fetching
  - useFetch
  - useAsyncData
  - $fetch
  - useState
  - useCookie
  - caching
  - refresh
  - obtención de datos
  - estado
  - caché
  - refrescar
sources:
  - nuxt-docs
  - vue-docs
license: MIT
owns:
  - nuxt-data/use-fetch
  - nuxt-data/use-async-data
  - nuxt-data/fetch-utility
  - nuxt-data/use-nuxt-data
  - nuxt-data/refresh-and-clear
  - nuxt-data/pending-and-status
  - nuxt-data/error-handling
  - nuxt-data/lazy-and-immediate
  - nuxt-data/transform-and-pick
  - nuxt-data/request-deduplication
  - nuxt-data/caching-keys
  - nuxt-data/abort-controllers
  - nuxt-data/use-state
  - nuxt-data/use-cookie
  - nuxt-data/payload-and-initial-state
  - nuxt-data/server-vs-client-fetch
  - nuxt-data/state-management
  - nuxt-data/auto-imports
  - nuxt-data/composables
---

# Nuxt data

This skill owns fetching and client/server state: the `useFetch`,
`useAsyncData`, `$fetch`, `useNuxtData`, `useState` and `useCookie` surface,
their caching and invalidation, and the payload that carries them from the
server render to the client.

## Choose the right primitive

| Need | Use |
| --- | --- |
| Fetch a URL in a component or page | `useFetch(url, options)` |
| Run custom async logic (multiple requests, SDK call, aggregation) | `useAsyncData(key, handler, options)` |
| Call the API inside an event handler, server route or utility | `$fetch(url, options)` |
| Read or write SSR-friendly shared state | `useState(key)` |
| Read or write a cookie on both server and client | `useCookie(name)` |

`useFetch` and `useAsyncData` run during SSR, serialize the result into the
payload and reuse it on hydration. A bare `$fetch` in `setup` runs on the
server and again on the client; it is not payload-aware.

```ts
const { data, pending, error, status, refresh } = await useFetch("/api/posts", {
  query: { page: 1 },
  pick: ["id", "title"],
  default: () => [],
});
```

## Return shape and status

Both composables return the same core fields:

| Field | Meaning |
| --- | --- |
| `data` | Ref with the resolved value, or `undefined` before resolution |
| `pending` | `true` while a request is in flight |
| `error` | `FetchError` or `undefined` |
| `status` | `idle`, `pending`, `success` or `error` |
| `refresh()` | Re-run and update the same data |
| `execute()` | Run when `immediate: false` |
| `clear()` | Reset data, error and status |

Prefer `status` to combinations of `pending` and `error`; it is the documented
discriminator and avoids impossible states.

## Keys, caching and deduplication

- `useFetch` derives a key from the URL and the serializable options.
  `useAsyncData` generates a key from the calling file name and line when you
  omit it, so pass an explicit key for anything you cache or share.
- Two components that use the same key share one in-flight request and one
  cache entry. Make keys stable and unique per data set; include filters that
  change the result.
- Pass an explicit `key` when options contain functions or non-serializable
  values so the cache does not collide.
- `useNuxtData(key)` reads the cached value without fetching.
- `dedupe: "cancel"` or `dedupe: "defer"` controls what happens when the key
  is requested again while a request is in flight.
- `getCachedData` customizes whether a cached value is reused on the client;
  it is the supported place for a client-side freshness policy.

## Invalidating and refreshing

- `refreshNuxtData(key)` refetches cached entries; without a key it refetches
  all of them.
- `clearNuxtData(key)` drops the cache and resets consumers.
- `refresh()` on the composable refetches only that instance.
- After a mutation, refresh the affected keys explicitly instead of relying
  on a full page reload.

## Options that change behavior

- `lazy: true` (or `useLazyFetch`/`useLazyAsyncData`) does not block
  navigation; `pending` matters while the page renders.
- `immediate: false` skips the initial call; run `execute()` later.
- `watch: [source]` refetches when a reactive source changes.
- `transform` reshapes the response; `pick` keeps only listed keys.
- `default` supplies a value before resolution and makes `data` non-optional.
- `server: false` skips the SSR request and fetches on hydration only.
- `timeout`, `retry`, `retryDelay` and `retryStatusCodes` tune failure
  behavior.

## Errors

```ts
const { error } = await useFetch("/api/private");
if (error.value) {
  throw createError({
    statusCode: error.value.statusCode ?? 500,
    statusMessage: "Private data unavailable",
    fatal: true,
  });
}
```

`showError(error)` renders the error page from an event handler or plugin.
Do not swallow `error.value` and render an empty state as if the request had
succeeded.

## State and cookies

- `useState("key", () => initial)` is SSR-friendly shared state: the server
  value is serialized and hydrated, and the same key returns the same ref in
  every component. Never store non-serializable values or secrets in it.
- `useCookie("token", { httpOnly: true, sameSite: "lax", secure: true })`
  reads and writes cookies during SSR and on the client; writing during SSR
  emits the response header. `refreshCookie(name)` re-reads it.
- For large application state use Pinia (`@pinia/nuxt`); `useState` is for
  small, serializable, cross-component values. Follow the module's documented
  store directory and auto-imports rather than assuming them.

## Composables and auto-imports

`app/composables/` and `app/utils/` are auto-imported. Keep composables
SSR-safe: guard browser globals with `import.meta.client`, return refs instead
of mutating module-level state, and give every cache key a stable name. A
plugin can inject helpers with `nuxtApp.provide`, but plugin setup belongs to
the rendering skill.

## Server-side requests

A relative URL works on the server only when it is resolved against the
incoming request. Use `useRequestFetch()` (or `useRequestHeaders(["cookie"])`
plus an absolute base) when a server-side call must forward cookies or
authorization headers:

```ts
const requestFetch = useRequestFetch();
const profile = await requestFetch("/api/profile");
```

## Common mistakes

- Calling `useFetch` conditionally: composables must run synchronously in
  setup, so wrap conditional logic around the URL or use `immediate: false`.
- Treating `data` as always defined without `default`.
- Using `$fetch` in `setup` and then wondering why the request appears twice.
- Sharing a key between two different resources.
- Mutating `data.value` and assuming the cache is updated everywhere.

## Reference

Read `references/nuxt-data/use-fetch.md` for the long-form comparison of
`useFetch`, `useAsyncData` and `$fetch`.

## Boundaries

Routing, rendering modes, server handlers, tests and deployment belong to
their own skills.