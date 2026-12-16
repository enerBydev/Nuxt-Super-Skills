---
title: Unit, component and end-to-end testing
sources:
  - nuxt-docs
  - vitest-docs
  - playwright-docs
license: MIT
last_verified: 2026-12-16
---

# Unit, component and end-to-end testing

Provenance: a project-authored synthesis of the Nuxt testing documentation
(https://nuxt.com/docs), the Vitest guide (https://vitest.dev/guide/) and the
Playwright documentation (https://playwright.dev/docs/intro). No upstream
bytes were fetched in this offline build; the registry declares the sources
and locks local digest content. MIT-licensed.

## 1. Test matrix

| Layer | Tool | Speed | What it proves |
| --- | --- | --- | --- |
| Unit | Vitest | fast | pure logic, composables, stores |
| Component | Vitest + Nuxt environment | medium | render, props, events, slots |
| Server route | Vitest + `@nuxt/test-utils/e2e` | slow | routing, validation, status codes |
| End-to-end | Playwright via test-utils | slowest | real navigation in a browser |

Push assertions down: a bug that a unit test can catch should not need a
browser. Keep one e2e test per critical user journey, not per component.

## 2. Installing the test stack

Dev dependencies:

```bash
npm install -D vitest @nuxt/test-utils happy-dom @vue/test-utils playwright-core
```

`@nuxt/test-utils` brings the Nuxt environment and the Playwright helpers;
`playwright-core` drives an installed browser. Add the browser provider
package when you enable Vitest browser mode, and `@vitest/coverage-v8` for
coverage. Package names change between Vitest majors: follow the installed
version's documentation. Pin versions in the lockfile; this reference does
not assert a version.

## 3. Configuration

```ts
// vitest.config.ts
import { defineVitestConfig } from "@nuxt/test-utils/config";

export default defineVitestConfig({
  test: {
    environment: "nuxt",
    environmentOptions: {
      nuxt: { domEnvironment: "happy-dom" },
    },
    coverage: {
      provider: "v8",
      include: ["app/**/*.{ts,vue}", "server/**/*.ts"],
      exclude: [".nuxt/**", ".output/**"],
    },
  },
});
```

`defineVitestConfig` resolves Nuxt aliases and generates the test environment
from the real app. Per-file opt-in:

```ts
// @vitest-environment nuxt
```

Use the Nuxt environment only for files that need it. Pure utilities run
faster in the default Node environment.

## 4. Unit tests

```ts
import { describe, it, expect } from "vitest";
import { formatPrice } from "../app/utils/price";

describe("formatPrice", () => {
  it("formats cents", () => {
    expect(formatPrice(1234, "EUR")).toBe("€12.34");
  });
});
```

Test behavior and public contracts, not implementation details. For a
composable that calls an auto-import, mock the import:

```ts
import { vi } from "vitest";
import { mockNuxtImport } from "@nuxt/test-utils/runtime";

const { useStateMock } = vi.hoisted(() => ({ useStateMock: vi.fn() }));
mockNuxtImport("useState", () => useStateMock);
```

`vi.hoisted` is required because `mockNuxtImport` is hoisted above imports.

## 5. Component tests

```ts
import { mountSuspended } from "@nuxt/test-utils/runtime";
import Counter from "../app/components/Counter.vue";

it("increments", async () => {
  const wrapper = await mountSuspended(Counter, { props: { start: 2 } });
  await wrapper.get("button").trigger("click");
  expect(wrapper.text()).toContain("3");
});
```

`mountSuspended` mounts inside a Nuxt app context: plugins, layouts,
auto-imports and `useRoute` work. Options mirror Vue Test Utils (`props`,
`slots`, `global`) plus Nuxt-specific ones. Use `renderSuspended` when the
assertion is on HTML or a snapshot.

Mock auto-imported child components with `mockComponent` when only the parent
is under test.

## 6. Server route tests

```ts
import { setup, $fetch } from "@nuxt/test-utils/e2e";

describe("api", async () => {
  await setup({ server: true });

  it("rejects an invalid body", async () => {
    await expect(
      $fetch("/api/posts", { method: "POST", body: {} }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("creates a post", async () => {
    const post = await $fetch("/api/posts", {
      method: "POST",
      body: { title: "Hello" },
    });
    expect(post.title).toBe("Hello");
  });
});
```

`setup({ server: true })` builds and starts the app once per file. Assert
both success and failure paths, including status codes and error shapes.

## 7. End-to-end tests

```ts
import { setup, createPage } from "@nuxt/test-utils/e2e";

describe("checkout", async () => {
  await setup({ browser: true });

  it("adds an item and reaches payment", async () => {
    const page = await createPage("/");
    await page.getByRole("button", { name: "Add to cart" }).click();
    await page.getByRole("link", { name: "Cart" }).click();
    await expect.poll(() => page.url()).toContain("/cart");
    await page.getByRole("button", { name: "Checkout" }).click();
    await page.getByRole("heading", { name: "Payment" }).waitFor();
  });
});
```

Rules:

- Prefer role, label and text locators over CSS classes.
- Wait for observable state (`waitFor`, `expect.poll`), never `sleep`.
- Use a fresh page per test; do not share mutable state.
- Seed data through the API or a fixture, not by clicking through setup.
- Test the journey, and keep the assertion on what the user sees.
- Run against the production build in CI (`build: true`, default when no
  dev server is provided).

## 8. Browser mode

Vitest browser mode runs component tests in a real browser through
`@vitest/browser` and a provider (Playwright). Enable it in the Vitest config
and select the browser. Use it for focus, layout, media queries and events
that happy-dom cannot model; keep everything else in the fast environment.

## 9. Snapshots

```ts
const html = await renderSuspended(Header);
expect(html).toMatchInlineSnapshot();
```

Snapshots are reviewed artifacts: read every diff, update intentionally,
and prefer inline snapshots for small output. Never accept a snapshot that
contains a timestamp, random ID or machine path; fix the source instead.

## 10. Coverage and CI

- Measure with `vitest run --coverage`; include source directories, exclude
  build output and generated files.
- Ratchet thresholds only after a baseline is measured; never lower a gate
  silently.
- CI: `npm ci`, `npm run test`, `npm run test:e2e` with the browser
  installed, then upload coverage.
- Run the same suite on the Node version pinned by `engines`.

## 11. Flaky tests

A flaky test is a defect. Common causes: shared state, real timers, network,
animation, and assertions on transient DOM. Quarantine with an owner and an
issue; do not retry until green.

## 12. Checklist

- [ ] Unit tests cover composables and utilities with mocked auto-imports.
- [ ] Component tests use `mountSuspended` only when Nuxt context is needed.
- [ ] Server tests assert success and error status codes.
- [ ] One e2e test per critical journey, with role-based locators.
- [ ] No sleeps, shared mutable state or unaccepted snapshots.
- [ ] Coverage measured, not invented.