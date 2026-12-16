---
title: Nitro presets and runtime environment
sources:
  - nuxt-docs
  - nitro-docs
license: MIT
last_verified: 2026-12-16
---

# Nitro presets and runtime environment

Provenance: a project-authored synthesis of the Nuxt deployment
documentation (https://nuxt.com/docs) and the Nitro documentation
(https://nitro.build/). No upstream bytes were fetched in this offline build;
the registry declares the sources and locks local digest content.
MIT-licensed.

## 1. Build once, deploy the output

`nuxt build` produces `.output/` with `public/`, `server/` and
`nitro.json`. The preset in `nitro.json` names the runtime the bundle was
built for; deploying the wrong preset is the most common "works locally,
fails remotely" cause. Build for the target, not for your laptop.

```bash
npm ci
npm run build
cat .output/nitro.json
```

## 2. Choosing a preset

| Target | Preset | Notes |
| --- | --- | --- |
| VPS or Docker | `node-server` | Long-running Node process |
| Static host | `static` | No server at runtime |
| Vercel | `vercel` (or `vercel-edge`) | Auto-detected in Vercel CI |
| Netlify | `netlify` (or `netlify-edge`) | Functions or edge |
| Cloudflare Pages | `cloudflare_pages` | Pages build |
| Cloudflare Workers | `cloudflare_module` | Needs compatibility flags |
| AWS Lambda | `aws-lambda` | Function per route shape |

Set it explicitly when auto-detection could be wrong:

```ts
export default defineNuxtConfig({
  nitro: { preset: "node-server" },
});
```

or at build time:

```bash
NITRO_PRESET=node-server npm run build
```

Preset names, module formats and edge capabilities change with Nitro
versions. Confirm against `.output/nitro.json` and the provider's docs for
the installed version; do not trust a memorized name.

## 3. Node server

```bash
PORT=3000 HOST=0.0.0.0 node .output/server/index.mjs
```

`HOST` and `PORT` are read from the environment. Put the process behind a
reverse proxy, read client IPs with the proxy-aware helper instead of raw
headers, and handle graceful shutdown on SIGTERM. `nuxt preview` runs the same output locally.

## 4. Static hosting

- SPA: `ssr: false` plus `nuxt generate`, serve `.output/public` with a
  fallback to `index.html`.
- Fully prerendered: keep SSR and prerender every route; serve the files.
- Mixed: prerender public routes and accept that server-only features are
  unavailable.

Check the host's fallback semantics: some serve `200.html`, some need an
explicit rewrite, and a wrong rewrite turns every 404 into the app shell.

## 5. Edge hosting

Edge runtimes expose Web-standard APIs and a subset of Node. Keep `server/`
free of `fs`, native modules and long-lived sockets; read platform bindings
through `useRuntimeConfig(event)`. Cloudflare Workers commonly need
`nodejs_compat`; Pages and Workers have different entry conventions. Test the
built output with the provider's local emulator before deploying.

## 6. Runtime config

```ts
export default defineNuxtConfig({
  runtimeConfig: {
    apiSecret: "",
    database: { host: "localhost", port: 5432 },
    public: { apiBase: "https://api.example.com" },
  },
});
```

| Config key | Environment override |
| --- | --- |
| `apiSecret` | `NUXT_API_SECRET` |
| `database.host` | `NUXT_DATABASE_HOST` |
| `database.port` | `NUXT_DATABASE_PORT` |
| `public.apiBase` | `NUXT_PUBLIC_API_BASE` |

Rules:

- Private keys are server-only; `public` keys ship to the browser.
- Environment values are strings. Validate and convert in server code.
- `.env` is a development/build convenience. A production server gets real
  environment variables from its platform.
- Never commit `.env` or bake secrets into Docker layers.
- `useRuntimeConfig(event)` on the server includes platform bindings.

## 7. Build, generate and preview

| Command | Result |
| --- | --- |
| `nuxt dev` | Development server with HMR |
| `nuxt build` | Production server bundle in `.output/` |
| `nuxt generate` | Build plus prerender of all routes |
| `nuxt preview` | Serve the built output locally |
| `nuxt prepare` | Generate types only |

Use `nuxt prepare` in CI before typecheck when the build has not run yet.

## 8. Docker

```dockerfile
FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-alpine
WORKDIR /app
COPY --from=build /app/.output ./.output
ENV HOST=0.0.0.0 PORT=3000
EXPOSE 3000
USER node
CMD ["node", ".output/server/index.mjs"]
```

- Multi-stage keeps the runtime image small.
- Inject configuration at run time (`docker run -e NUXT_API_SECRET=...`).
- Run as a non-root user.
- Cache the dependency layer separately from the source.
- Do not copy `node_modules` from the build stage when Nitro bundles the
  server; copy `.output`.

## 9. Base URL and CDN

```ts
export default defineNuxtConfig({
  app: {
    baseURL: "/app/",
    buildAssetsDir: "/_nuxt/",
    cdnURL: "https://cdn.example.com/app/",
  },
});
```

- `baseURL` must match the reverse proxy prefix, including the trailing
  slash.
- `cdnURL` moves only static assets to the CDN; the app stays on its origin.
- Hashed assets can be cached forever; HTML must not be.
- Check `<link>` and `<script>` URLs in the built HTML, not only in the app.

## 10. CI checklist

- [ ] Node pinned to the `engines` range and installed from the lockfile.
- [ ] Preset set explicitly and archived with the output.
- [ ] Build from a clean checkout; no dirty tree.
- [ ] Unit, server and e2e tests run before publishing.
- [ ] Secrets come from CI secret storage, never from the repository.
- [ ] The artifact contains `nitro.json`, `server/` and `public/`.
- [ ] A smoke request against the deployed URL passes after release.