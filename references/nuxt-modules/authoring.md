---
title: Authoring Nuxt modules
sources:
  - nuxt-docs
  - nuxt-source
license: MIT
last_verified: 2026-12-19
---

# Authoring Nuxt modules

Provenance: a project-authored synthesis of the Nuxt modules, Nuxt Kit and
layers documentation (https://nuxt.com/docs) and the Nuxt framework source
(https://github.com/nuxt/nuxt). No upstream bytes are redistributed here; the
source registry declares the sources and locks local digest content.
MIT-licensed.

## 1. Anatomy of a module

A module is a function `(inlineOptions, nuxt) => void | Promise<void>`. The
`defineNuxtModule` wrapper from `@nuxt/kit` adds defaults merging, option
typing, single-installation semantics, hook registration and compatibility
checks.

```ts
import { defineNuxtModule } from "@nuxt/kit";

export default defineNuxtModule({
  meta: { name: "my-module", configKey: "myModule", compatibility: { nuxt: "^4.0.0" } },
  defaults: { enabled: true },
  hooks: {},
  moduleDependencies: {},
  setup(options, nuxt) {},
});
```

Modules are loaded from the `modules` array in `nuxt.config.ts`, from the
`modules/` directory (auto-registered), or from a layer. Config modules run
first; `modules/` runs after them in alphabetical order. Local modules can
import from `nuxt/kit` without adding `@nuxt/kit` to the project. A module
package keeps `module.ts` (or `src/module.ts`), `runtime/` for code injected
into the app and `runtime/server/` for server code. Published runtime files
do not get auto-imports: import explicitly from `#imports`.

## 2. Options and type augmentation

`defaults` are merged under the user's config, so `setup` always receives a
complete object. Augment `@nuxt/schema` for a typed `nuxt.config.ts`:

```ts
declare module "@nuxt/schema" {
  interface NuxtConfig { myModule?: Partial<ModuleOptions> }
  interface NuxtOptions { myModule: ModuleOptions }
}
```

Expose only what the browser needs through `runtimeConfig.public`; private
keys belong in `runtimeConfig`. Never put secrets in public runtime config.

## 3. Lifecycle hooks

| Hook | When it runs | Typical use |
| --- | --- | --- |
| `modules:done` | Every module has been set up | Call your own module hooks |
| `app:resolve` | The app instance is resolved | Inspect or adjust the app |
| `pages:extend` | Pages were scanned | Add, rename or remove routes |
| `components:dirs` | Component directories are collected | Add a component directory |
| `imports:dirs` | Auto-import directories are collected | Add a composables directory |
| `build:before` / `build:done` | Around the build | Prepare or report build state |
| `builder:watch` | A watched file changed in dev | Regenerate templates |
| `prepare:types` | Type declarations are generated | Push type references |
| `nitro:config` | Nitro config is built (Nitro only) | Add public assets, server plugins |
| `close` | Nuxt is shutting down | Close watchers and servers |

Register with `nuxt.hook(name, handler)` or the `hooks` map. Hooks are typed
by `@nuxt/schema`; a custom hook needs its own interface and should be
called after `modules:done`.

## 4. Nuxt Kit surface

| Area | Helpers |
| --- | --- |
| Modules | `defineNuxtModule` (including its `moduleDependencies` option), `installModule` (deprecated in Nuxt 4), `hasNuxtModule` |
| Components | `addComponent`, `addComponentsDir` |
| Auto-imports | `addImports`, `addImportsDir` |
| Plugins | `addPlugin`, `addPluginTemplate` |
| Server | `addServerHandler`, `addDevServerHandler`, `addPrerenderRoutes`, `addServerPlugin` |
| Pages | `extendPages`, `extendRouteRules` |
| Templates | `addTemplate`, `addTypeTemplate`, `addServerTemplate`, `updateTemplates` |
| Builder | `extendViteConfig`, `extendWebpackConfig` |
| Resolving | `createResolver`, `resolvePath`, `resolveAlias` |
| Layers | `getLayerDirectories` |
| Logging | `useLogger` |

Kit is ESM-only and is meant for build-time module code, never for runtime
components or server routes.

## 5. Templates and virtual files

`addTemplate({ filename, getContents })` produces `#build/<filename>`;
`addServerTemplate` produces a server-only file; `addTypeTemplate` writes a
declaration and references it from the generated `nuxt.d.ts`. In development, an existing generated
file is not regenerated on a watched change unless the template declares
`dependsOn` (or a filter) for what changed. `updateTemplates({ filter })` forces a
regeneration, usually from `builder:watch`.

For more control, `prepare:types` receives `references`,
`sharedReferences`, `nodeReferences` and (from Nitro)
`nitro:prepare:types` receives `references`.

## 6. Layers

`extends` accepts local paths, npm packages, GitHub/GitLab/Bitbucket sources
and tarball URLs. Priority, highest first:

1. the project's own files,
2. auto-scanned layers in `~~/layers` (alphabetical, Z above A),
3. `extends` entries in array order (first is highest).

`nuxt.config` files merge: objects key by key, arrays concatenated with
lower-priority entries first, and a `null`/`undefined` counts as unset.
Layer `app.config.ts` files merge at runtime separately. Relative imports in a
layer's `nuxt.config` resolve against the user's project, so use absolute
paths built from `import.meta.url` or named layer aliases.

## 7. Module dependencies

`moduleDependencies` declares modules your module needs:

```ts
moduleDependencies: {
  "@nuxtjs/tailwindcss": {
    version: ">=6",
    optional: true,
    defaults: {},
    overrides: {},
  },
}
```

Nuxt installs a non-optional dependency before your module and runs your
`setup` after its dependencies are initialized, so the declaration is the
supported way to order setup. `optional: true` means a missing module is not
installed (its `defaults` and `overrides` still apply when it is installed
elsewhere). A `version` range is validated when the dependency resolves to a
`package.json`; `defaults` merge below user config and `overrides` above it.
`installModule()` is the deprecated imperative predecessor.

## 8. Distribution

- Keep `@nuxt/kit` in `dependencies`; keep `nuxt` a peer/dev dependency.
- Build ESM with the official module builder and expose `dist/module.mjs`
  through `exports`.
- Declare `meta.compatibility.nuxt` and test against the supported range.
- Document options and defaults; a config key set to `false` disables a
  module's setup while keeping its types.
- Test with `@nuxt/test-utils` by loading a fixture app (`setup({ rootDir })`)
  and asserting generated files, routes, templates and runtime behavior.
- Publish to npm, then `npx nuxt module add <name>` or a `modules` entry
  installs it.

## 9. Failure modes

1. Depending on incidental module order instead of `moduleDependencies` or a hook.
2. Adding a component or route without a namespace prefix.
3. Using `~/` in a layer and resolving against the user's project.
4. Forgetting that arrays merge lower-priority first.
5. Leaving a watcher open without a `close` hook.
6. Exposing secrets through `runtimeConfig.public`.
7. Assuming `installModule` will be removed tomorrow: it is deprecated, so
   migrate to `moduleDependencies`.
