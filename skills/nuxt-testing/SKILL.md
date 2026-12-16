---
name: nuxt-testing
description: Owns Nuxt testing: Vitest configuration, the Nuxt test environment, unit and component tests, mountSuspended, mocking auto-imports, server route tests, Playwright end-to-end runs, browser mode, snapshots and coverage.
role: domain
triggers:
  - testing
  - Vitest
  - unit tests
  - component tests
  - e2e
  - Playwright
  - mountSuspended
  - pruebas
  - pruebas unitarias
  - pruebas de componentes
  - pruebas de extremo a extremo
sources:
  - nuxt-docs
  - vitest-docs
  - playwright-docs
license: MIT
owns:
  - nuxt-testing/vitest-setup
  - nuxt-testing/nuxt-test-utils
  - nuxt-testing/unit-testing
  - nuxt-testing/component-testing
  - nuxt-testing/mount-suspended
  - nuxt-testing/mocking
  - nuxt-testing/server-route-testing
  - nuxt-testing/e2e-playwright
  - nuxt-testing/browser-mode
  - nuxt-testing/coverage
  - nuxt-testing/snapshot-testing
  - nuxt-testing/test-environment
---

# Nuxt testing

This skill owns how a Nuxt application is tested: the Vitest setup, the Nuxt
test environment, component mounting, mocking, server route checks,
Playwright end-to-end runs, browser mode, snapshots and coverage.

## The stack

- **Vitest** runs unit, component and server tests.
- **`@nuxt/test-utils`** provides the Nuxt environment, `mountSuspended`,
  `mockNuxtImport`, `mockComponent` and the Playwright helpers.
- **Playwright** drives real browsers for end-to-end tests through
  `@nuxt/test-utils/e2e`.

Install them as dev dependencies and keep the test scripts explicit:

```json
{
  "scripts": {
    "test": "vitest run",
    "test:watch": "vitest",
    "test:e2e": "vitest run --dir test/e2e"
  }
}
```

Exact package versions come from the project lockfile; this skill does not
pin them.

## Vitest configuration

```ts
// vitest.config.ts
import { defineVitestConfig } from "@nuxt/test-utils/config";

export default defineVitestConfig({
  test: {
    environment: "nuxt",
    environmentOptions: {
      nuxt: { domEnvironment: "happy-dom" },
    },
  },
});
```

`defineVitestConfig` merges Nuxt's generated aliases and the Nuxt
environment into a normal Vitest config. `happy-dom` or `jsdom` must be
installed for component tests. Use `// @vitest-environment nuxt` at the top
of a file to opt in per file instead of globally.

## Unit tests

Test pure composables, utilities and stores as plain functions. When a unit
depends on an auto-import, mock the import rather than booting Nuxt:

```ts
import { vi } from "vitest";
import { mockNuxtImport } from "@nuxt/test-utils/runtime";

const { useFetchMock } = vi.hoisted(() => ({ useFetchMock: vi.fn() }));
mockNuxtImport("useFetch", () => useFetchMock);

it("maps the response", async () => {
  useFetchMock.mockResolvedValue({ data: ref({ id: 1 }) });
  // call the composable under test
});
```

`mockNuxtImport` is hoisted; declare mocks with `vi.hoisted` so they exist
before imports run.

## Component tests

`mountSuspended` mounts a component inside a real Nuxt app context, with
plugins, layouts and auto-imports available:

```ts
import { mountSuspended } from "@nuxt/test-utils/runtime";
import Card from "../app/components/Card.vue";

it("renders the title", async () => {
  const wrapper = await mountSuspended(Card, { props: { title: "Hello" } });
  expect(wrapper.text()).toContain("Hello");
});
```

Use `renderSuspended` when you need the rendered HTML rather than a wrapper,
for example for snapshot tests. `mockComponent` replaces an auto-imported
child component when only the parent is under test.

## Server route tests

```ts
import { setup, $fetch } from "@nuxt/test-utils/e2e";

await setup({ server: true });

it("returns 404 for a missing user", async () => {
  await expect($fetch("/api/users/nope")).rejects.toMatchObject({ statusCode: 404 });
});
```

`setup({ server: true })` builds and starts the Nuxt server once; `$fetch`
then targets it. Keep server tests in their own file so the build cost is
paid once.

## End-to-end tests with Playwright

```ts
import { setup, createPage } from "@nuxt/test-utils/e2e";

await setup({ browser: true });

it("navigates to a user", async () => {
  const page = await createPage("/");
  await page.getByRole("link", { name: "Users" }).click();
  await expect.poll(() => page.url()).toContain("/users");
});
```

`createPage(path)` returns a Playwright page for the running app. Prefer
role- and label-based locators over CSS selectors; they survive markup
changes and match accessibility expectations. `setup` accepts `host`,
`port`, `rootDir`, `build`, `server` and `browser` options.

## Browser mode

Vitest browser mode runs component tests in a real browser through
`@vitest/browser` and a provider such as Playwright. Use it when you need real
layout, focus or event behavior that happy-dom cannot model. It is slower,
so keep it to the tests that need it.

## Snapshots and coverage

- Snapshot tests (`toMatchInlineSnapshot`, `toMatchSnapshot`) are useful for
  rendered HTML and serialized payloads. Review every diff; never accept a
  snapshot blindly.
- Coverage uses the Vitest provider (`@vitest/coverage-v8` or
  `@vitest/coverage-istanbul`): configure `test.coverage` with include and
  exclude globs. Nuxt build output and `.nuxt/` are never measured.

## Test environment checklist

- Pin Node and install from the lockfile in CI.
- Build before server or e2e tests; they exercise the real app.
- Keep unit tests fast and free of a Nuxt boot.
- Reset mocks between tests (`vi.restoreAllMocks`, `clearMocks`).
- Use one `setup` per file, in `beforeAll`, not per test.
- Assert user-visible behavior, not internal ref names.

## Common mistakes

- Importing `mountSuspended` from the wrong entry point: it is
  `@nuxt/test-utils/runtime`, while `setup` and `$fetch` are
  `@nuxt/test-utils/e2e`.
- Booting a Nuxt server for a pure function test.
- Mocking after import instead of using `vi.hoisted`.
- Testing implementation details that change on every refactor.
- Leaving a dev server running between test files.

## Reference

Read `references/nuxt-testing/unit-and-e2e.md` for the long-form test-matrix
guide.

## Boundaries

Server handlers belong to `nuxt-server`; data composables to `nuxt-data`;
routing to `nuxt-routing`; presets and CI environments to
`nuxt-deployment`.