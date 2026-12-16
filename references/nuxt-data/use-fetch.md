---
title: useFetch, useAsyncData and $fetch
sources:
  - nuxt-docs
  - vue-docs
license: MIT
last_verified: 2026-12-16
---

# useFetch, useAsyncData and $fetch

Provenance: a project-authored synthesis of the Nuxt data-fetching
documentation (https://nuxt.com/docs) and the Vue reactivity guide
(https://vuejs.org/guide/). No upstream bytes were fetched in this offline
build; the source registry declares the sources and locks local digest
content. MIT-licensed.

## 1. The three primitives

| Primitive | Runs in | Payload-aware | Use for |
| --- | --- | --- | --- |
| `$fetch` | anywhere | no | events, server routes, utilities, mutations |
| `useAsyncData` | setup, plugins | yes | custom async logic, aggregation, SDK calls |
| `useFetch` | setup, plugins | yes | one URL with options |

`useFetch(url, options)` is shorthand for `useAsyncData` with a `$fetch`
handler. Both composables must be called synchronously in setup or a
plugin; they return refs and register the request with the Nuxt app.

```ts
const { data: posts, pending, error, refresh } = await useFetch("/api/posts");
const { data: stats } = await useAsyncData("stats", async () => {
  const [views, likes] = await Promise.all([$fetch("/api/views"), $fetch("/api/likes")]);
  return { views, likes };
});
```

`await` is optional. Without it, the call behaves similarly to `lazy: true`:
it does not block the surrounding setup code or client navigation, but the
server render still waits for the request before sending HTML. With it, the
result is resolved before the next line. Either way the data is available to
the template when the server finishes rendering.

## 2. SSR, payload and hydration

During SSR, the resolved data is serialized into the payload. During
hydration, `useFetch`/`useAsyncData` reuse that payload instead of refetching.
That is the whole reason to prefer them over `$fetch` in setup: a bare
`$fetch` runs on the server and again in the browser.

Payload extraction can move the payload to a separate file to reduce HTML
size; it is controlled by `experimental.payloadExtraction`. Whatever the
transport, treat the payload as data, not as code.

## 3. Keys and caching

The key identifies the cache entry:

- `useFetch` builds it from the URL and the serializable options.
- `useAsyncData` takes it as the first argument; when omitted, Nuxt
  generates one from the calling file name and line. Pass an explicit key
  for anything you cache, share or invalidate.
- Same key, same entry: components share data and an in-flight request.
- Different resources must have different keys. Include pagination, filters
  and locale in the key, or the second page silently reuses the first.
- Pass an explicit key when options contain functions, class instances or
  other non-serializable values.

```ts
const page = ref(1);
const { data } = await useFetch("/api/posts", {
  key: () => `posts-${page.value}`,
  query: { page },
  watch: [page],
});
```

`useNuxtData(key)` reads the cache without fetching. `dedupe` decides what
happens on a duplicate key while a request is in flight (`cancel` or
`defer`).

## 4. Options that matter

| Option | Effect |
| --- | --- |
| `key` | Cache identity |
| `server` | `false` skips SSR |
| `lazy` | Do not block navigation |
| `immediate` | `false` defers the first call to `execute()` |
| `watch` | Refetch on reactive change |
| `transform` | Reshape the response |
| `pick` | Keep only listed keys |
| `default` | Value before resolution; makes `data` non-optional |
| `getCachedData` | Decide whether a cached value is reused on the client |
| `dedupe` | Duplicate-key policy |
| `timeout` | Request timeout |
| `retry` / `retryDelay` / `retryStatusCodes` | Failure policy |

```ts
const { data: post } = await useFetch(() => `/api/posts/${id.value}`, {
  key: () => `post-${id.value}`,
  watch: [id],
  default: () => null,
});
```

A function URL is reactive: it re-evaluates when its dependencies change.
Pair it with `watch` when you need an explicit refetch trigger.

## 5. Status and errors

```ts
const { data, status, error } = await useFetch("/api/private");

if (status.value === "error") {
  // error.value is a FetchError with statusCode, statusMessage and data
}
```

`status` is `idle`, `pending`, `success` or `error`. `pending` and `error`
remain available for code that predates `status`. Handle the error in the
component, throw `createError` for a fatal page error, or call `showError`.
Never render an empty success state for a failed request.

## 6. Refresh and invalidation

- `refresh()`: refetch this instance.
- `execute()`: run when `immediate: false`.
- `refreshNuxtData(key)`: refetch cached entries, all when no key.
- `clearNuxtData(key)`: remove cache entries and reset consumers.
- After a mutation, refresh only the affected keys.

```ts
async function createPost(input: PostInput) {
  await $fetch("/api/posts", { method: "POST", body: input });
  await refreshNuxtData("posts");
}
```

## 7. State and cookies

`useState(key, init)` is SSR-friendly shared state: the server value is
serialized and hydrated, and every component using the key gets the same
ref. It is for small, serializable values, not for secrets or class
instances.

`useCookie(name, options)` reads and writes cookies on both sides. During SSR
the write becomes a response header. `httpOnly` cookies cannot be read from
the browser; `secure`, `sameSite` and `maxAge` are passed through.
`refreshCookie(name)` re-reads after an external change.

For application state use Pinia through `@pinia/nuxt`; for request-scoped
values use `useState`; for browser persistence use `useCookie` or
`localStorage` behind `import.meta.client`.

## 8. Server-side requests and headers

A relative URL on the server needs a request origin. `useRequestFetch()`
returns a `$fetch` bound to the incoming request, forwarding cookies and
authorization headers:

```ts
const requestFetch = useRequestFetch();
const session = await requestFetch("/api/session");
```

`useRequestHeaders(["cookie", "authorization"])` exposes selected incoming
headers when you build the request yourself. Never forward all headers to a
third party: that leaks cookies.

## 9. Aborting requests

`$fetch` accepts a standard `AbortSignal`:

```ts
const controller = new AbortController();
await $fetch("/api/search", { query: { q }, signal: controller.signal });
controller.abort();
```

For composables, `dedupe: "cancel"` cancels the previous duplicate-key
request; a `watch` trigger starts the next one. Abort on unmount or on a new
search term to avoid out-of-order results.

## 10. Patterns

- **Pagination:** reactive page in the key and query; `watch: [page]`.
- **Search:** debounce the term, then refetch with the term in the key.
- **Optimistic update:** mutate local state, call the API, roll back on
  error, then refresh the authoritative key.
- **Auth-dependent data:** forward the cookie on the server with
  `useRequestFetch`; key by user when the response differs per user.
- **Polling:** `refresh()` on an interval in `onMounted`, cleared on unmount.

## 11. Pitfalls

1. `$fetch` in setup: double request and no payload reuse.
2. Shared key across different resources.
3. Reading `data.value` without `default` and getting `undefined`.
4. Conditional `useFetch` calls that change composable order.
5. Mutating cached data and assuming every consumer updates.
6. Storing secrets in `useState`: it is serialized to the client.
7. Forgetting that `query` values are serialized to strings.