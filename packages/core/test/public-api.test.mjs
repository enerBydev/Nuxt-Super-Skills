import test from "node:test";
import assert from "node:assert/strict";
import {
  SCHEMA,
  SCHEMA_NAME,
  SCHEMA_VERSION,
  UnsupportedSchemaVersionError,
  assertSupportedSchemaVersion,
  compareSchemaVersions,
  isSupportedSchemaVersion,
} from "../dist/index.js";

test("the built package exposes the frozen schema descriptor", () => {
  assert.equal(SCHEMA_NAME, "nuxt-skills");
  assert.equal(SCHEMA_VERSION, 1);
  assert.deepEqual(SCHEMA, { name: "nuxt-skills", version: 1 });
  assert.ok(Object.isFrozen(SCHEMA));
});

test("only the declared schema version is supported", () => {
  assert.equal(isSupportedSchemaVersion(1), true);
  for (const value of [0, 2, "1", null, undefined, {}, [1]]) {
    assert.equal(isSupportedSchemaVersion(value), false, String(value));
  }
  assert.doesNotThrow(() => assertSupportedSchemaVersion(1));
});

test("an unsupported schema version throws a typed error", () => {
  assert.throws(
    () => assertSupportedSchemaVersion(2),
    (error) => {
      assert.ok(error instanceof UnsupportedSchemaVersionError);
      assert.equal(error.code, "UNSUPPORTED_SCHEMA_VERSION");
      assert.equal(error.received, 2);
      return true;
    },
  );
});

test("schema versions have a total order", () => {
  assert.equal(compareSchemaVersions(0, 1), -1);
  assert.equal(compareSchemaVersions(1, 2), -1);
  assert.equal(compareSchemaVersions(2, 2), 0);
  assert.equal(compareSchemaVersions(3, 2), 1);
});

test("schema version comparison rejects values outside the numeric domain", () => {
  const invalid = [NaN, Infinity, -Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1];
  for (const value of invalid) {
    assert.throws(() => compareSchemaVersions(value, 1), TypeError, String(value));
    assert.throws(() => compareSchemaVersions(1, value), TypeError, String(value));
  }
});
