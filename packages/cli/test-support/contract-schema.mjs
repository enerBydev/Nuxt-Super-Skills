/**
 * Dependency-free JSON Schema subset used by the frozen CLI contract.
 *
 * The contract documents under `packages/cli/contracts/v1/` are real JSON
 * Schema (draft 2020-12) documents, but the CLI workspace has no runtime or
 * test dependency that could validate them. This module implements exactly the
 * keywords those documents use, never more:
 *
 * - assertions: `type`, `const`, `enum`, `pattern`, `minLength`,
 *   `maxLength`, `minimum`, `maximum`, `required`, `properties`,
 *   `additionalProperties` (only `false`), `items`, `minItems`,
 *   `maxItems`, `oneOf`, `anyOf`, `allOf`;
 * - references: local `#/$defs/...` pointers only;
 * - annotations: `$schema`, `$id`, `title`, `description`, and the
 *   project extension `x-field-order`, because JSON Schema has no way to
 *   express that object keys must be serialized in a fixed order.
 *
 * `x-field-order` lists every declared key in serialization order. An
 * object is valid when its actual keys are a subsequence of that list: all
 * optional keys may be omitted, but no key may be reordered or invented.
 */
import { createHash } from "node:crypto";

const SUPPORTED_KEYWORDS = new Set([
  "$schema",
  "$id",
  "$defs",
  "$ref",
  "title",
  "description",
  "type",
  "const",
  "enum",
  "pattern",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "required",
  "properties",
  "additionalProperties",
  "items",
  "minItems",
  "maxItems",
  "oneOf",
  "anyOf",
  "allOf",
  "x-field-order",
]);

/** Stable JSON: object keys sorted, arrays keep their order. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** `sha256:<hex>` of the frozen contract inputs. */
export function contractHash({ apiVersion, schema, errors }) {
  const digest = createHash("sha256")
    .update(canonicalJson({ apiVersion, schema, errors }))
    .digest("hex");
  return `sha256:${digest}`;
}

/** Project extensions this contract knows; any other x- keyword is a typo. */
const KNOWN_EXTENSIONS = new Set(["x-field-order", "x-contract"]);

function unescapePointer(segment) {
  return decodeURIComponent(segment).replaceAll("~1", "/").replaceAll("~0", "~");
}

function resolveRef(ref, root) {
  if (typeof ref !== "string" || !ref.startsWith("#/")) {
    throw new Error(`unsupported $ref: ${String(ref)}`);
  }
  return ref
    .slice(2)
    .split("/")
    .map(unescapePointer)
    .reduce((node, segment) => node?.[segment], root);
}

function typeMatches(value, type) {
  switch (type) {
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      throw new Error(`unsupported type: ${type}`);
  }
}

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateInto(value, schema, root, pointer, violations) {
  if (schema === true || schema === undefined) return;
  if (schema === false) {
    violations.push(`${pointer}: no value is allowed here`);
    return;
  }
  if (typeof schema !== "object" || schema === null) {
    throw new Error(`${pointer}: a schema must be an object or a boolean`);
  }

  if (schema.$ref !== undefined) {
    validateInto(value, resolveRef(schema.$ref, root), root, pointer, violations);
  }

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => typeMatches(value, type))) {
      violations.push(`${pointer}: expected ${types.join(" or ")}, got ${JSON.stringify(value)}`);
      return;
    }
  }
  if (schema.const !== undefined && canonicalJson(value) !== canonicalJson(schema.const)) {
    violations.push(`${pointer}: expected ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`);
  }
  if (schema.enum !== undefined && !schema.enum.some((entry) => canonicalJson(entry) === canonicalJson(value))) {
    violations.push(`${pointer}: ${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`);
  }
  if (typeof value === "string") {
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) {
      violations.push(`${pointer}: ${JSON.stringify(value)} does not match /${schema.pattern}/`);
    }
    const length = [...value].length;
    if (schema.minLength !== undefined && length < schema.minLength) {
      violations.push(`${pointer}: shorter than ${schema.minLength} code points`);
    }
    if (schema.maxLength !== undefined && length > schema.maxLength) {
      violations.push(`${pointer}: longer than ${schema.maxLength} code points`);
    }
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) {
      violations.push(`${pointer}: ${value} is below ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      violations.push(`${pointer}: ${value} is above ${schema.maximum}`);
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      violations.push(`${pointer}: fewer than ${schema.minItems} items`);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      violations.push(`${pointer}: more than ${schema.maxItems} items`);
    }
    if (schema.items !== undefined) {
      value.forEach((entry, index) => {
        validateInto(entry, schema.items, root, `${pointer}[${index}]`, violations);
      });
    }
  }
  if (isObject(value)) {
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (!(key in value)) violations.push(`${pointer}: missing required key ${key}`);
      }
    }
    const properties = isObject(schema.properties) ? schema.properties : {};
    for (const [key, entry] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) {
        validateInto(entry, properties[key], root, `${pointer}.${key}`, violations);
      } else if (schema.additionalProperties === false) {
        violations.push(`${pointer}: undocumented key ${key}`);
      }
    }
    if (schema["x-field-order"] !== undefined) {
      const expected = schema["x-field-order"];
      if (!Array.isArray(expected)) {
        throw new Error(`${pointer}: x-field-order must be an array`);
      }
      const actual = Object.keys(value);
      let position = 0;
      for (const key of actual) {
        const found = expected.indexOf(key, position);
        if (found === -1) {
          violations.push(`${pointer}: key ${key} is out of order or not declared in ${JSON.stringify(expected)}`);
        } else {
          position = found + 1;
        }
      }
    }
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter(
      (branch) => validateSchema(value, branch, root, pointer).length === 0,
    );
    if (matches.length !== 1) {
      violations.push(`${pointer}: expected exactly one oneOf branch, matched ${matches.length}`);
    }
  }
  if (Array.isArray(schema.anyOf)) {
    const matches = schema.anyOf.some(
      (branch) => validateSchema(value, branch, root, pointer).length === 0,
    );
    if (!matches) violations.push(`${pointer}: no anyOf branch matched`);
  }
  if (Array.isArray(schema.allOf)) {
    for (const [index, branch] of schema.allOf.entries()) {
      validateInto(value, branch, root, `${pointer} (allOf[${index}])`, violations);
    }
  }
}

/** Validate one value against one schema document. Returns violation strings. */
export function validateSchema(value, schema, root = schema, pointer = "$") {
  const violations = [];
  validateInto(value, schema, root, pointer, violations);
  return violations;
}

/**
 * Walk a schema document and collect keywords this validator does not know.
 * A typo such as `requird` would otherwise silently disable a constraint.
 */
export function unknownKeywords(schema, found = new Set()) {
  if (Array.isArray(schema)) {
    for (const entry of schema) unknownKeywords(entry, found);
    return [...found];
  }
  if (!isObject(schema)) return [...found];
  for (const [key, value] of Object.entries(schema)) {
    if (key.startsWith("x-")) {
      if (!KNOWN_EXTENSIONS.has(key)) found.add(key);
      continue;
    }
    if (!SUPPORTED_KEYWORDS.has(key)) found.add(key);
    if (key === "$defs" || key === "properties" || key === "commands") {
      for (const entry of Object.values(value)) unknownKeywords(entry, found);
    } else if (key === "oneOf" || key === "anyOf" || key === "allOf") {
      for (const entry of value) unknownKeywords(entry, found);
    } else if (key === "items") {
      unknownKeywords(value, found);
    }
  }
  return [...found];
}
