---
name: nuxt-deployment
description: Owns Nuxt deployment: Nitro presets, Node servers, static and edge hosting, Vercel, Netlify and Cloudflare targets, runtime config, environment variables, build and generate commands, previewing, Docker, base URL and asset CDN.
role: domain
triggers:
  - deployment
  - preset
  - hosting
  - runtime config
  - environment variables
  - docker
  - despliegue
  - alojamiento
  - configuración de runtime
  - variables de entorno
sources:
  - nuxt-docs
  - nitro-docs
license: MIT
owns:
  - nuxt-deployment/nitro-presets
  - nuxt-deployment/node-server
  - nuxt-deployment/static-hosting
  - nuxt-deployment/edge-hosting
  - nuxt-deployment/vercel-preset
  - nuxt-deployment/netlify-preset
  - nuxt-deployment/cloudflare-preset
  - nuxt-deployment/runtime-config
  - nuxt-deployment/environment-variables
  - nuxt-deployment/build-and-generate
  - nuxt-deployment/preview-server
  - nuxt-deployment/docker
  - nuxt-deployment/base-url
  - nuxt-deployment/asset-cdn
  - nuxt-deployment/ci-builds
  - nuxt-deployment/assets-and-public
  - nuxt-deployment/configuration
---

# Nuxt deployment

This skill owns how a Nuxt application is built and shipped: the Nitro
preset, the build output, the hosting target, runtime configuration and
environment variables, the preview server, Docker and asset delivery.

## Build output

`nuxt build` writes `.output/`:

```text
.output/
├── public/          static assets and prerendered files
├── server/          Nitro server bundle (index.mjs or a preset entry)
└── nitro.json       preset metadata
```

- `nuxt build`: production build; the server runs from `.output/server`.
- `nuxt generate`: build plus prerender of every route (static output).
- `nuxt preview`: runs the built server locally.
- `node .output/server/index.mjs`: starts a Node server directly; `PORT`
  and `HOST` are read from the environment.

## Nitro presets

The preset decides the server shape and the output entry point. Set it in
`nuxt.config.ts` or through the `NITRO_PRESET` environment variable at build
time:

```ts
export default defineNuxtConfig({
  nitro: { preset: "node-server" },
});
```

| Preset family | Typical target |
| --- | --- |
| `node-server` / `node` | Long-running Node process, Docker, VPS |
| `static` | Static file hosting, no server at runtime |
| `vercel` / `vercel-edge` | Vercel functions or edge runtime |
| `netlify` / `netlify-edge` | Netlify functions or edge |
| `cloudflare_pages` / `cloudflare_module` | Cloudflare Pages or Workers |
| `aws-lambda` / `azure` / `firebase` | Cloud function targets |

Nuxt can auto-detect a provider from its build environment. Set the preset
explicitly when the environment could be wrong, and verify the generated
`.output/nitro.json` before shipping. Preset names and support change between
Nitro releases; trust the installed Nitro version and the provider docs over
memory.

## Static hosting

Two common shapes:

- fully static: `ssr: false` plus `nuxt generate`, serving `.output/public`
  with an SPA fallback to `index.html`.
- pre-rendered: keep SSR on and prerender the routes with route rules or
  `nitro.prerender.routes`; the hosting provider must serve the generated
  HTML and assets.

A static target cannot run server routes, islands or per-request SSR. Routes
that need them must stay on a server target or be excluded from prerender.

## Edge hosting

Edge runtimes support a subset of Node APIs. Use the provider preset, keep
the server code Web-standard (h3 handles most of it), avoid Node-only
libraries in `server/`, and check bindings through `useRuntimeConfig(event)`.
Cloudflare Workers usually need the `nodejs_compat` compatibility flag for
Nuxt; Pages uses a different entry than Workers.

## Runtime config and environment variables

```ts
export default defineNuxtConfig({
  runtimeConfig: {
    apiSecret: "",
    database: { host: "localhost" },
    public: { apiBase: "https://api.example.com" },
  },
});
```

- Private keys are overridden with `NUXT_API_SECRET`, nested keys with
  `NUXT_DATABASE_HOST`.
- Public keys use `NUXT_PUBLIC_API_BASE` and are shipped to the browser.
- `useRuntimeConfig()` reads on the client; `useRuntimeConfig(event)` reads
  on the server, including platform bindings.
- `.env` is loaded by Nuxt during development and build. A production server
  must receive real environment variables; do not assume `.env` exists at
  runtime.
- Never put a secret in `runtimeConfig.public` or in code committed to the
  repository.

The `NUXT_` prefix is the documented override mechanism. Values are strings
from the environment, so cast and validate booleans and numbers in server
code.

## Configuration and assets

- `nuxt.config.ts` is the single build configuration. Environment-specific
  values belong in `runtimeConfig`, not in render-time branches on
  `process.env`.
- `public/` is copied verbatim and served at the root; `app/assets/` goes
  through the bundler. Never put a secret in `public/`.
- `app.baseURL` changes both router and asset paths; verify both.

## Base URL, assets and CDN

- `app.baseURL` (and the matching router base) supports deployment under a
  subdirectory.
- `app.buildAssetsDir` changes the asset directory name.
- `app.cdnURL` serves assets from a CDN while the app stays on its own host.
- Set long-lived cache headers for hashed assets and no-cache for HTML.

```ts
export default defineNuxtConfig({
  app: {
    baseURL: "/app/",
    buildAssetsDir: "/_nuxt/",
    cdnURL: "https://cdn.example.com/app/",
  },
});
```

## Docker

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
ENV PORT=3000 HOST=0.0.0.0
EXPOSE 3000
CMD ["node", ".output/server/index.mjs"]
```

Build once and reuse the image across environments; inject configuration at
run time. Do not bake secrets into layers.

## CI builds

A reproducible build installs from the lockfile (`npm ci`), pins Node, sets
the preset explicitly, builds, runs the test suite and archives `.output/`
with its `nitro.json`. Cache only deterministic inputs, and never publish an
artifact from a dirty tree.

## Common mistakes

- Shipping `.output/public` for a site that still calls server routes.
- Reading a private runtime config key in the browser: it is undefined there.
- Putting secrets in `public` config or in `NUXT_PUBLIC_*`.
- Forgetting the base URL and getting broken asset paths behind a prefix.
- Assuming ISR/SWR works on a static host; those need a server or provider.

## Reference

Read `references/nuxt-deployment/presets-and-env.md` for the long-form
preset and environment guide.

## Boundaries

Route rules as rendering policy belong to `nuxt-rendering`; Nitro handlers
to `nuxt-server`; tests to `nuxt-testing`.