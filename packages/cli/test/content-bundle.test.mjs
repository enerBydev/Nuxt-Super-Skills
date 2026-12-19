import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  CONTENT_DIRECTORY_ENV,
  bundledContentDirectory,
  installedContentDirectory,
} from "../dist/index.js";

test("an explicit content directory overrides the installed package", () => {
  assert.equal(
    bundledContentDirectory({ [CONTENT_DIRECTORY_ENV]: "/tmp/example-bundle" }),
    "/tmp/example-bundle",
  );
});

test("an empty content directory disables the bundled content", () => {
  assert.equal(bundledContentDirectory({ [CONTENT_DIRECTORY_ENV]: "" }), null);
});

test("the installed @nuxt-skills/content package provides the default bundle", () => {
  const installed = installedContentDirectory();
  assert.ok(installed !== null, "the content package is a CLI dependency");
  assert.ok(
    installed.endsWith(`${path.sep}packages${path.sep}content${path.sep}snapshot`),
    installed,
  );
  assert.equal(bundledContentDirectory({}), installed);
  assert.equal(bundledContentDirectory(), installed, "the default reads process.env");
});
