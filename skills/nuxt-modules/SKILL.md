---
name: nuxt-modules
description: Owns Nuxt modules and layers: defineNuxtModule, typed module options, module metadata, installing modules and dependencies, addComponent, addPlugin, addServerHandler, Nuxt and build hooks, @nuxt/kit utilities, templates, layers and extends, and module distribution.
role: domain
triggers:
  - nuxt module
  - module authoring
  - defineNuxtModule
  - install module
  - addComponent
  - addPlugin
  - addServerHandler
  - nuxt hooks
  - build hooks
  - layers
  - módulo de nuxt
  - autoría de módulos
  - capas
  - ganchos de compilación
sources:
  - nuxt-docs
  - nuxt-source
license: MIT
owns:
  - nuxt-modules/define-nuxt-module
  - nuxt-modules/module-options
  - nuxt-modules/module-meta
  - nuxt-modules/install-module
  - nuxt-modules/add-component
  - nuxt-modules/add-plugin
  - nuxt-modules/add-server-handler
  - nuxt-modules/nuxt-hooks
  - nuxt-modules/build-hooks
  - nuxt-modules/kit-utilities
  - nuxt-modules/module-templates
  - nuxt-modules/layers-and-extends
  - nuxt-modules/module-distribution
---

# Nuxt modules

This skill owns code that extends a Nuxt application from outside its pages:
module definitions, typed module options, the `@nuxt/kit` injection
utilities, Nuxt and build hooks, generated templates, layers and module
packaging.

## Module, layer or plugin?

| Artifact | Lives in | Purpose |
| --- | --- | --- |
| Module | `modules/`, an npm package or inline config | Programmatic extension: config, hooks, runtime files |
| Layer | `layers/`, a local directory or an npm package | Reusable partial application: pages, components, config |
| Plugin | `app/plugins/` or a module's runtime directory | Runtime code that runs once per app instance |

A module runs at build time and can inject any of the others. A layer is
merged into the project by `extends`. A plugin runs in the app, not in the
build.

## Define a module

`modules/` is scanned automatically; a published module is loaded from the
`modules` array. Local modules can import from `nuxt/kit`; published ones
declare `@nuxt/kit`. Use the object form of `defineNuxtModule`:

```ts
// modules/my-module.ts
import { addPlugin, createResolver, defineNuxtModule } from "@nuxt/kit";

export interface ModuleOptions {
  prefix: string;
  enabled: boolean;
}

export default defineNuxtModule<ModuleOptions>({
  meta: {
    name: "my-module",
    configKey: "myModule",
    compatibility: { nuxt: "^4.0.0" },
  },
  defaults: { prefix: "My", enabled: true },
  async setup(options, nuxt) {
    if (!options.enabled) return;
    const resolver = createResolver(import.meta.url);
    addPlugin(resolver.resolve("./runtime/plugin"));
    nuxt.options.runtimeConfig.public.myModule = { prefix: options.prefix };
  },
});
```

- `meta.name` is usually the npm package name and `meta.configKey` is the
  key users write in `nuxt.config.ts`.
- `meta.compatibility.nuxt` is a semver range checked at startup (a mismatch warns).
- `defaults` are merged with the user's config; `setup` receives the merged
  options. A defaults value can be a function of the Nuxt instance.
- The module is installed once, keyed by `meta.name` or `meta.configKey`.
- `setup` may be async, but do not start long servers or watchers without
  closing them on the `close` hook.

## Typed options

Declare the option type and augment Nuxt's config types so users get
completion and type errors:

```ts
// modules/my-module.ts
import type { ModuleOptions } from "./types";

declare module "@nuxt/schema" {
  interface NuxtConfig { myModule?: Partial<ModuleOptions> }
  interface NuxtOptions { myModule: ModuleOptions }
  interface PublicRuntimeConfig { myModule: { prefix: string } }
}
```

`ModuleOptions` is the module's own interface; `NuxtConfig` is what the user
writes (`Partial`), and `NuxtOptions` is the resolved value. Keep
`@nuxt/kit` and `@nuxt/schema` as dependencies at a version at least as new
as the supported Nuxt range.

## Inject runtime code

```ts
import {
  addComponent, addImports, addImportsDir, addPlugin,
  addRouteMiddleware, addServerHandler, createResolver,
} from "@nuxt/kit";

const resolver = createResolver(import.meta.url);

addPlugin(resolver.resolve("./runtime/plugin"));

addComponent({
  name: "MyWidget",
  export: "MyWidget",
  filePath: resolver.resolve("./runtime/app/components/MyWidget.vue"),
});

addImports([
  { name: "useMyThing", from: resolver.resolve("./runtime/app/composables/useMyThing") },
]);
addImportsDir(resolver.resolve("./runtime/app/composables"));

addRouteMiddleware({
  name: "my-module-guard",
  path: resolver.resolve("./runtime/middleware/guard"),
  global: true,
});

addServerHandler({
  route: "/api/_my-module/hello",
  handler: resolver.resolve("./runtime/server/api/hello.get"),
});
```

Rules that matter in practice:

- Files that would live in the app directory belong under
  `runtime/app/`; server files under `runtime/server/`.
- A published module cannot rely on auto-imports inside its own runtime
  directory. Import from `#imports` or with explicit paths.
- Prefix component names, composables and server routes (`MyWidget`,
  `useMyThing`, `/api/_my-module/...`) to avoid colliding with user code.
- `addComponent` accepts a `filePath` from the module or from a library.
- `addServerHandler` routes support `:param` and `**:path` segments.

## Nuxt hooks

```ts
import { createResolver, defineNuxtModule } from "@nuxt/kit";

export default defineNuxtModule({
  hooks: {
    "modules:done": () => console.log("all modules are ready"),
  },
  setup(_options, nuxt) {
    const resolver = createResolver(import.meta.url);
    nuxt.hook("pages:extend", (pages) => {
      pages.push({ name: "admin", path: "/admin", file: resolver.resolve("./runtime/app/pages/admin.vue") });
    });
    nuxt.hook("modules:done", async () => {
      await nuxt.callHook("my-module:ready", { ok: true });
    });
    nuxt.hook("close", async () => { /* close watchers and servers */ });
  },
});
```

`hooks` and `nuxt.hook` register Nuxt build-time hooks (`NuxtHooks`).
Runtime hooks such as `app:error` or `app:rendered` are Nuxt app hooks:
register them in a plugin with `nuxtApp.hook(...)`. Use the `hooks` map for
a hook with no surrounding logic and `nuxt.hook` when the callback closes
over options or is registered conditionally. Call your own
custom hooks from `modules:done` so other modules have registered listeners.

## Build hooks

Builders emit hooks around the build: `build:before`, `build:done`,
`builder:watch`, `vite:extendConfig`, `webpack:config` and
`prepare:types` (plus `nitro:config` when Nuxt runs on Nitro). Typical uses:

```ts
nuxt.hook("nitro:config", (nitroConfig) => {
  nitroConfig.publicAssets ||= [];
  nitroConfig.publicAssets.push({ dir: resolver.resolve("./runtime/public"), maxAge: 60 * 60 * 24 * 365 });
});

nuxt.hook("builder:watch", (_event, path) => {
  if (path.includes("my-module-feature.config")) {
    updateTemplates({ filter: (template) => template.filename === "my-module-feature.mjs" });
  }
});
```

Hook names and payloads are versioned by Nuxt; check the installed version rather than assuming one.

## Kit utilities

`@nuxt/kit` groups its helpers by area: modules (`defineNuxtModule`,
including its `moduleDependencies` option), components (`addComponent`, `addComponentsDir`),
auto-imports (`addImports`, `addImportsDir`), plugins (`addPlugin`), server
(`addServerHandler`, `addPrerenderRoutes`), pages (`extendPages`,
`extendRouteRules`), templates (`addTemplate`, `addTypeTemplate`,
`addServerTemplate`, `updateTemplates`), builder (`extendViteConfig`),
resolving (`createResolver`, `resolvePath`), layers (`getLayerDirectories`)
and logging (`useLogger`). Prefer a kit helper over editing generated
`.nuxt/` files by hand.

## Templates

`addTemplate` writes a virtual file importable as `#build/<filename>`:

```ts
addTemplate({
  filename: "my-module-feature.mjs",
  getContents: () => `export const feature = () => "hello"`,
});
addTypeTemplate({
  filename: "types/my-module.d.ts",
  getContents: () => `declare module "nitropack/types" {
    interface NitroRouteRules { myModule?: { foo: string } }
  }`,
});
```

Use `addServerTemplate` for files only the server imports. Declare
`dependsOn` (or a filter) when the template output depends on watched files;
`dependsOn: []` is only correct for output that never depends on them.

## Layers and extends

```ts
export default defineNuxtConfig({
  extends: ["../base", "@my-themes/awesome", "github:my-org/theme#v1.2.0"],
});
```

- The project always overrides its layers. Among `extends` entries the
  first has the highest priority; auto-scanned `~~/layers/*` are sorted
  alphabetically with Z above A. Every layer directory needs a
  `nuxt.config.ts` to be recognized.
- Layers merge `nuxt.config`, components, composables, pages, layouts,
  middleware, plugins, utils, `app.config.ts` and `server/`.
- Arrays concatenate with lower-priority entries first; objects merge key by
  key.
- Named aliases `#layers/<name>` exist for auto-scanned layers and for layers
  that set `$meta.name`.
- A module that must respect every layer uses `getLayerDirectories()`; index
  0 is the user's project.
- Remote layers are downloaded on each config load; pin a tag or commit.

## Distribution

A module package:

```json
{
  "name": "my-module",
  "type": "module",
  "exports": { ".": { "import": "./dist/module.mjs" } },
  "files": ["dist"],
  "dependencies": { "@nuxt/kit": "^4.0.0" }
}
```

Keep `@nuxt/kit` in `dependencies` (not `devDependencies`) and `nuxt` in
`peerDependencies`/dev. Build with the official module builder (`nuxt
build-module` or the module-builder tooling in the starter), declare
`meta.compatibility.nuxt`, document every option, and publish to npm. Users
add the package to `modules` or run `npx nuxt module add my-module`.

## Common mistakes

- Reading `nuxt.options` before an earlier module has changed it: use the
  right hook instead of relying on module order.
- Forgetting to prefix injected names and overwriting user components or routes.
- Using auto-imports inside a published module's runtime files.
- Putting runtime assets outside `runtime/app/` or `runtime/server/`.
- Mutating `nuxt.options` after the build has consumed it (too late in a
  `build:done` hook).
- Shipping `@nuxt/kit` as a dev dependency only.
- Treating a layer as a module: `extends` merges files, `modules` runs code.

## Reference

Read `references/nuxt-modules/authoring.md` for the long-form module
anatomy, option typing, hook catalog and distribution guide.

## Boundaries

App plugins, components and pages belong to `nuxt-rendering` and
`nuxt-routing`; server handler behavior to `nuxt-server`; module tests to
`nuxt-testing`; publishing and deployment to `nuxt-deployment`. Content
collections and MDC belong to `nuxt-content`.
