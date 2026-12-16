import { Buffer } from "node:buffer";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import type { Dirent, Stats } from "node:fs";
import { resolve, sep } from "node:path";
import { TextDecoder } from "node:util";
import { ContentError } from "./errors.js";
import { FsSafeError, readFileNoFollow } from "./fs-safe.js";
import type {
  ContentLimits,
  Corpus,
  Reference,
  Skill,
  SkillRole,
  TopicOwner,
} from "./types.js";

/**
 * Hard limits applied to every document. They are constants, not options:
 * a document that exceeds them is rejected with a stable error code and is
 * never partially parsed.
 */
export const CONTENT_LIMITS: ContentLimits = Object.freeze({
  maxDocumentBytes: 256 * 1024,
  maxFrontmatterBytes: 16 * 1024,
  maxFrontmatterLines: 128,
  maxScalarLength: 4096,
  maxListItems: 64,
  maxNameLength: 64,
  maxDescriptionLength: 1024,
  maxTriggers: 32,
  maxTriggerLength: 128,
  maxSources: 64,
  maxTopics: 64,
  maxTopicLength: 128,
  maxLicenseLength: 128,
  maxTitleLength: 200,
});

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TOPIC_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)+$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const LICENSE_PATTERN = /^[A-Za-z0-9().+\- ]+$/;
const SAFE_PATH_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
const SKILL_FIELDS = [
  "name",
  "description",
  "role",
  "triggers",
  "sources",
  "license",
  "owns",
] as const;
const REFERENCE_FIELDS = [
  "title",
  "sources",
  "license",
  "last_verified",
] as const;

type FrontmatterValue = string | readonly string[];
type FrontmatterFields = ReadonlyMap<string, FrontmatterValue>;

interface ParsedFrontmatter {
  readonly fields: FrontmatterFields;
  readonly body: string;
}

interface SkillPathInfo {
  readonly role: SkillRole;
  readonly directory: string | null;
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function errorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return null;
  }
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/**
 * True when the string contains a UTF-16 surrogate that is not part of a
 * well-formed pair. Such a string cannot round-trip through UTF-8 (a snapshot
 * write would silently replace it with U+FFFD), so it is rejected instead of
 * being stored as different bytes than were parsed.
 */
function hasUnpairedSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function renderValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  try {
    return String(value);
  } catch {
    try {
      return Object.prototype.toString.call(value);
    } catch {
      return `<unprintable ${typeof value}>`;
    }
  }
}

/**
 * Keep an offending path in the error only when it is already a plain
 * relative path. Absolute paths, control characters and separators of another
 * platform are rendered as an escaped value instead.
 */
function displayPath(path: unknown): string | null {
  if (typeof path !== "string" || path.length === 0 || path.length > 512) {
    return null;
  }
  if (
    path.includes("\0") ||
    path.includes("\\") ||
    path.startsWith("/") ||
    /^[A-Za-z]:/.test(path) ||
    hasControlCharacter(path)
  ) {
    return null;
  }
  return path;
}

/**
 * Reject an entry whose name is outside the documented corpus layout before
 * it is joined into a filesystem path. The reported path is sanitized so it
 * stays POSIX-safe even when the entry name contains separators or controls.
 */
function unexpectedEntry(relativeDirectory: string, name: string, expected: string): never {
  const safeName = name.replace(/[^A-Za-z0-9._-]/g, "?");
  throw new ContentError("UNEXPECTED_ENTRY", expected, {
    path: `${relativeDirectory}/${safeName}`,
    details: { name: JSON.stringify(name) },
  });
}

function invalidPath(path: unknown, reason: string): never {
  throw new ContentError("INVALID_PATH", reason, {
    path: displayPath(path),
    details: { value: renderValue(path) },
  });
}

function assertSafePath(path: string): void {
  if (typeof path !== "string" || path.length === 0 || path.length > 512) {
    invalidPath(path, "path must be a non-empty string of at most 512 characters");
  }
  if (path.includes("\0")) invalidPath(path, "path must not contain a NUL byte");
  if (path.includes("\\")) invalidPath(path, "path must use POSIX separators");
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) {
    invalidPath(path, "path must be relative to the corpus root");
  }
  for (const segment of path.split("/")) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      invalidPath(path, "path must not contain empty, current or parent segments");
    }
    if (!SAFE_PATH_SEGMENT.test(segment)) {
      invalidPath(path, "path segments must be ASCII names without control characters");
    }
  }
}

function skillPathInfo(path: string): SkillPathInfo {
  assertSafePath(path);
  const segments = path.split("/");
  if (
    segments.length === 2 &&
    segments[0] === "skills" &&
    segments[1] === "SKILL.md"
  ) {
    return { role: "router", directory: null };
  }
  if (
    segments.length === 3 &&
    segments[0] === "skills" &&
    segments[2] === "SKILL.md" &&
    segments[1] !== undefined &&
    SLUG_PATTERN.test(segments[1])
  ) {
    return { role: "domain", directory: segments[1] };
  }
  invalidPath(path, "skill path must be skills/SKILL.md or skills/<slug>/SKILL.md");
}

function assertReferencePath(path: string): void {
  assertSafePath(path);
  const segments = path.split("/");
  if (segments.length !== 3) {
    invalidPath(path, "reference path must be references/<domain>/<topic>.md");
  }
  const [root, domain, file] = segments;
  if (root !== "references" || domain === undefined || !SLUG_PATTERN.test(domain)) {
    invalidPath(path, "reference path must be references/<domain>/<topic>.md");
  }
  if (file === undefined || !file.endsWith(".md")) {
    invalidPath(path, "reference path must end with .md");
  }
  const topic = file.slice(0, -3);
  if (!SLUG_PATTERN.test(topic)) {
    invalidPath(path, "reference topics must be lowercase slugs");
  }
}

function normalizeDocumentText(text: string, path: string): string {
  if (typeof text !== "string") {
    throw new ContentError("INVALID_FIELD", "document text must be a string", {
      path: displayPath(path),
    });
  }
  if (text.includes("\0")) {
    throw new ContentError("INVALID_ENCODING", "document contains a NUL byte", {
      path: displayPath(path),
    });
  }
  if (hasUnpairedSurrogate(text)) {
    throw new ContentError("INVALID_ENCODING", "document contains an unpaired UTF-16 surrogate", {
      path: displayPath(path),
    });
  }
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (Buffer.byteLength(normalized, "utf8") > CONTENT_LIMITS.maxDocumentBytes) {
    throw new ContentError("CONTENT_TOO_LARGE", "document exceeds the supported size limit", {
      path: displayPath(path),
      details: { maxBytes: CONTENT_LIMITS.maxDocumentBytes },
    });
  }
  return normalized;
}

function parseScalar(raw: string, path: string, field: string): string {
  let value = raw.trim();
  if (value.length === 0) {
    throw new ContentError("FRONTMATTER_INVALID", "field value must not be empty", {
      path,
      field,
    });
  }
  if (value.length > CONTENT_LIMITS.maxScalarLength) {
    throw new ContentError("INVALID_FIELD", `field ${JSON.stringify(field)} is too long`, {
      path,
      field,
      details: { maxLength: CONTENT_LIMITS.maxScalarLength },
    });
  }
  const first = value[0] ?? "";
  if ("[{&*!|>".includes(first)) {
    throw new ContentError(
      "UNSUPPORTED_SYNTAX",
      `field ${JSON.stringify(field)} uses syntax outside the supported frontmatter subset`,
      { path, field },
    );
  }
  if (value.startsWith("- ")) {
    throw new ContentError(
      "UNSUPPORTED_SYNTAX",
      `field ${JSON.stringify(field)} must be a single-line value or a block list`,
      { path, field },
    );
  }
  if (first === '"' || first === "'") {
    if (value.length < 2 || !value.endsWith(first)) {
      throw new ContentError("FRONTMATTER_INVALID", "quoted value is not terminated", {
        path,
        field,
      });
    }
    const inner = value.slice(1, -1);
    if (inner.includes(first) || inner.includes("\\")) {
      throw new ContentError(
        "UNSUPPORTED_SYNTAX",
        "escapes and embedded quotes are not supported",
        { path, field },
      );
    }
    value = inner;
    if (value.length === 0) {
      throw new ContentError("FRONTMATTER_INVALID", "field value must not be empty", {
        path,
        field,
      });
    }
  }
  if (hasControlCharacter(value)) {
    throw new ContentError("FRONTMATTER_INVALID", "field value contains a control character", {
      path,
      field,
    });
  }
  return value;
}

function parseFrontmatter(text: string, path: string): ParsedFrontmatter {
  const lines = text.split("\n");
  if (lines[0] !== "---") {
    throw new ContentError(
      "FRONTMATTER_MISSING",
      "document must start with a --- frontmatter delimiter",
      { path },
    );
  }
  const fields = new Map<string, FrontmatterValue>();
  let currentKey: string | null = null;
  let currentItems: string[] | null = null;
  let frontmatterBytes = 4;
  let frontmatterLines = 0;

  const commitList = (): void => {
    if (currentKey === null) return;
    if (currentItems === null || currentItems.length === 0) {
      throw new ContentError(
        "FRONTMATTER_INVALID",
        `field ${JSON.stringify(currentKey)} must have at least one list item`,
        { path, field: currentKey },
      );
    }
    fields.set(currentKey, Object.freeze([...currentItems]));
    currentKey = null;
    currentItems = null;
  };

  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    frontmatterBytes += Buffer.byteLength(line, "utf8") + 1;
    if (frontmatterBytes > CONTENT_LIMITS.maxFrontmatterBytes) {
      throw new ContentError(
        "FRONTMATTER_TOO_LARGE",
        "frontmatter exceeds the supported size limit",
        {
          path,
          line: index + 1,
          details: {
            maxBytes: CONTENT_LIMITS.maxFrontmatterBytes,
            maxLines: CONTENT_LIMITS.maxFrontmatterLines,
          },
        },
      );
    }
    if (line === "---") {
      commitList();
      return { fields, body: lines.slice(index + 1).join("\n") };
    }
    frontmatterLines += 1;
    if (frontmatterLines > CONTENT_LIMITS.maxFrontmatterLines) {
      throw new ContentError(
        "FRONTMATTER_TOO_LARGE",
        "frontmatter exceeds the supported line limit",
        {
          path,
          line: index + 1,
          details: {
            maxBytes: CONTENT_LIMITS.maxFrontmatterBytes,
            maxLines: CONTENT_LIMITS.maxFrontmatterLines,
          },
        },
      );
    }
    if (line.trim().length === 0) continue;
    if (line.includes("\t")) {
      throw new ContentError("FRONTMATTER_INVALID", "tabs are not supported in frontmatter", {
        path,
        line: index + 1,
      });
    }
    if (/^ *#/.test(line)) continue;

    // Hostile keys are rejected before any object or map assignment. The
    // leading underscore of __proto__ is outside the key grammar, so this
    // check runs before the regular key match.
    const hostileKey = /^([A-Za-z_][A-Za-z0-9_-]*):/.exec(line);
    if (hostileKey !== null && FORBIDDEN_KEYS.has(hostileKey[1] ?? "")) {
      const key = hostileKey[1] ?? "";
      throw new ContentError(
        "FORBIDDEN_KEY",
        `field ${JSON.stringify(key)} is not allowed`,
        { path, line: index + 1, field: key },
      );
    }

    const keyMatch = /^([A-Za-z][A-Za-z0-9_-]*):(?: (.*))?$/.exec(line);
    if (keyMatch) {
      commitList();
      const key = keyMatch[1] ?? "";
      const rawValue = keyMatch[2] ?? "";
      if (fields.has(key)) {
        throw new ContentError("DUPLICATE_KEY", `field ${JSON.stringify(key)} is declared twice`, {
          path,
          line: index + 1,
          field: key,
        });
      }
      if (rawValue === "") {
        currentKey = key;
        currentItems = [];
        continue;
      }
      fields.set(key, parseScalar(rawValue, path, key));
      continue;
    }

    const itemMatch = /^ {2}- (.*)$/.exec(line);
    if (itemMatch) {
      if (currentKey === null || currentItems === null) {
        throw new ContentError("FRONTMATTER_INVALID", "list item without a field", {
          path,
          line: index + 1,
        });
      }
      if (currentItems.length >= CONTENT_LIMITS.maxListItems) {
        throw new ContentError("INVALID_FIELD", `field ${JSON.stringify(currentKey)} has too many items`, {
          path,
          line: index + 1,
          field: currentKey,
          details: { maxItems: CONTENT_LIMITS.maxListItems },
        });
      }
      currentItems.push(parseScalar(itemMatch[1] ?? "", path, currentKey));
      continue;
    }
    if (/^ +-/.test(line)) {
      throw new ContentError(
        "FRONTMATTER_INVALID",
        "list items need exactly two spaces of indentation and a value",
        { path, line: index + 1 },
      );
    }
    if (/^- /.test(line)) {
      throw new ContentError("FRONTMATTER_INVALID", "list items must be indented by two spaces", {
        path,
        line: index + 1,
      });
    }
    if (/^ +\S/.test(line)) {
      throw new ContentError(
        "UNSUPPORTED_SYNTAX",
        "nested mappings and extra indentation are not supported",
        { path, line: index + 1 },
      );
    }
    throw new ContentError("FRONTMATTER_INVALID", "line is not part of the supported frontmatter subset", {
      path,
      line: index + 1,
    });
  }
  throw new ContentError("FRONTMATTER_UNTERMINATED", "frontmatter must end with a --- delimiter", {
    path,
  });
}

function checkAllowedFields(
  fields: FrontmatterFields,
  path: string,
  allowed: readonly string[],
): void {
  const allowedSet = new Set(allowed);
  for (const key of [...fields.keys()].sort(compareStrings)) {
    if (!allowedSet.has(key)) {
      throw new ContentError(
        "UNKNOWN_FIELD",
        `field ${JSON.stringify(key)} is not supported for this document`,
        { path, field: key },
      );
    }
  }
}

function missingField(path: string, field: string): never {
  throw new ContentError("MISSING_FIELD", `field ${JSON.stringify(field)} is required`, {
    path,
    field,
  });
}

function invalidField(
  path: string,
  field: string,
  expected: string,
): never {
  throw new ContentError(
    "INVALID_FIELD",
    `field ${JSON.stringify(field)} must be ${expected}`,
    { path, field, details: { expected } },
  );
}

function requireScalar(fields: FrontmatterFields, path: string, field: string): string {
  const value = fields.get(field);
  if (value === undefined) missingField(path, field);
  if (typeof value !== "string") {
    invalidField(path, field, "a single-line value");
  }
  return value;
}

function optionalScalar(
  fields: FrontmatterFields,
  path: string,
  field: string,
): string | null {
  const value = fields.get(field);
  if (value === undefined) return null;
  if (typeof value !== "string") {
    invalidField(path, field, "a single-line value");
  }
  return value;
}

function requireList(
  fields: FrontmatterFields,
  path: string,
  field: string,
): readonly string[] {
  const value = fields.get(field);
  if (value === undefined) missingField(path, field);
  if (typeof value === "string") {
    invalidField(path, field, "a block list");
  }
  return value;
}

function optionalList(
  fields: FrontmatterFields,
  path: string,
  field: string,
): readonly string[] {
  const value = fields.get(field);
  if (value === undefined) return [];
  if (typeof value === "string") {
    invalidField(path, field, "a block list");
  }
  return value;
}

function validateSlug(value: string, path: string, field: string, maxLength: number): string {
  if (value.length > maxLength || !SLUG_PATTERN.test(value)) {
    invalidField(path, field, `a lowercase slug of at most ${maxLength} characters`);
  }
  return value;
}

function validateSemanticText(value: string, path: string, field: string): string {
  if (value.trim().length === 0) {
    invalidField(path, field, "a non-empty value");
  }
  if (value !== value.trim()) {
    invalidField(path, field, "a value without leading or trailing whitespace");
  }
  return value;
}

function validateDescription(value: string, path: string): string {
  validateSemanticText(value, path, "description");
  if (value.length > CONTENT_LIMITS.maxDescriptionLength) {
    invalidField(
      path,
      "description",
      `a non-empty single-line text of at most ${CONTENT_LIMITS.maxDescriptionLength} characters`,
    );
  }
  return value;
}

function validateTriggers(values: readonly string[], path: string): readonly string[] {
  if (values.length === 0) invalidField(path, "triggers", "a non-empty list");
  if (values.length > CONTENT_LIMITS.maxTriggers) {
    invalidField(path, "triggers", `a list of at most ${CONTENT_LIMITS.maxTriggers} items`);
  }
  const seen = new Set<string>();
  for (const value of values) {
    validateSemanticText(value, path, "triggers");
    if (value.length > CONTENT_LIMITS.maxTriggerLength) {
      invalidField(path, "triggers", `a list of non-empty items of at most ${CONTENT_LIMITS.maxTriggerLength} characters`);
    }
    const normalized = value.toLowerCase();
    if (seen.has(normalized)) {
      invalidField(path, "triggers", "a list without duplicate items");
    }
    seen.add(normalized);
  }
  return Object.freeze([...values]);
}

function validateSources(values: readonly string[], path: string): readonly string[] {
  if (values.length === 0) invalidField(path, "sources", "a non-empty list of source IDs");
  if (values.length > CONTENT_LIMITS.maxSources) {
    invalidField(path, "sources", `a list of at most ${CONTENT_LIMITS.maxSources} source IDs`);
  }
  const seen = new Set<string>();
  for (const value of values) {
    if (!SLUG_PATTERN.test(value)) {
      invalidField(path, "sources", "a list of lowercase source IDs, not URLs or titles");
    }
    if (seen.has(value)) invalidField(path, "sources", "a list without duplicate source IDs");
    seen.add(value);
  }
  return Object.freeze([...values]);
}

function validateLicense(value: string, path: string): string {
  validateSemanticText(value, path, "license");
  if (
    value.length > CONTENT_LIMITS.maxLicenseLength ||
    !LICENSE_PATTERN.test(value) ||
    !/[A-Za-z0-9]/.test(value)
  ) {
    invalidField(path, "license", "a non-empty SPDX-shaped licence expression");
  }
  return value;
}

function validateTopics(values: readonly string[], path: string): readonly string[] {
  if (values.length > CONTENT_LIMITS.maxTopics) {
    invalidField(path, "owns", `a list of at most ${CONTENT_LIMITS.maxTopics} topics`);
  }
  const seen = new Set<string>();
  for (const value of values) {
    if (value.length > CONTENT_LIMITS.maxTopicLength || !TOPIC_PATTERN.test(value)) {
      invalidField(path, "owns", "a list of <domain>/<topic> slugs");
    }
    if (seen.has(value)) invalidField(path, "owns", "a list without duplicate topics");
    seen.add(value);
  }
  return Object.freeze([...values]);
}

function validateDate(value: string, path: string): string {
  const match = DATE_PATTERN.exec(value);
  if (match === null) invalidField(path, "last_verified", "an ISO-8601 date (YYYY-MM-DD)");
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 2000 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) {
    invalidField(path, "last_verified", "a real ISO-8601 calendar date between 2000-01-01 and 9999-12-31");
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    invalidField(path, "last_verified", "a real ISO-8601 calendar date");
  }
  return value;
}

function validateTitle(value: string, path: string): string {
  validateSemanticText(value, path, "title");
  if (value.length > CONTENT_LIMITS.maxTitleLength) {
    invalidField(path, "title", `a non-empty title of at most ${CONTENT_LIMITS.maxTitleLength} characters`);
  }
  return value;
}

function assertBody(body: string, path: string): void {
  if (body.trim().length === 0) {
    throw new ContentError("EMPTY_BODY", "document body must not be empty", { path });
  }
}

/**
 * Parse one skill document.
 *
 * `path` is the POSIX path of the document inside a corpus. It must be
 * `skills/SKILL.md` for the router or `skills/<name>/SKILL.md` for a domain
 * skill; a domain path must match the declared `name`.
 */
export function parseSkill(text: string, path: string): Skill {
  const source = normalizeDocumentText(text, path);
  assertSafePath(path);
  const { fields, body } = parseFrontmatter(source, path);
  checkAllowedFields(fields, path, SKILL_FIELDS);

  const name = validateSlug(
    requireScalar(fields, path, "name"),
    path,
    "name",
    CONTENT_LIMITS.maxNameLength,
  );
  const description = validateDescription(requireScalar(fields, path, "description"), path);
  const triggers = validateTriggers(requireList(fields, path, "triggers"), path);
  const sources = validateSources(requireList(fields, path, "sources"), path);
  const license = validateLicense(requireScalar(fields, path, "license"), path);
  const owns = validateTopics(optionalList(fields, path, "owns"), path);
  const roleValue = optionalScalar(fields, path, "role");
  const role: SkillRole =
    roleValue === null
      ? "domain"
      : roleValue === "router" || roleValue === "domain"
        ? roleValue
        : invalidField(path, "role", '"router" or "domain"');

  const pathInfo = skillPathInfo(path);
  if (pathInfo.role !== role) {
    invalidPath(path, `a ${role} skill cannot use this path`);
  }
  if (role === "domain" && pathInfo.directory !== name) {
    invalidPath(path, `the directory name must match the skill name ${JSON.stringify(name)}`);
  }
  assertBody(body, path);

  return Object.freeze({
    kind: "skill",
    path,
    name,
    description,
    role,
    triggers,
    sources,
    license,
    owns,
    body,
  });
}

/**
 * Parse one reference document.
 *
 * `path` is the POSIX path of the document inside a corpus and must be
 * `references/<domain>/<topic>.md`.
 */
export function parseReference(text: string, path: string): Reference {
  const source = normalizeDocumentText(text, path);
  assertSafePath(path);
  const { fields, body } = parseFrontmatter(source, path);
  assertReferencePath(path);
  checkAllowedFields(fields, path, REFERENCE_FIELDS);

  const titleValue = optionalScalar(fields, path, "title");
  const title = titleValue === null ? null : validateTitle(titleValue, path);
  const sources = validateSources(requireList(fields, path, "sources"), path);
  const license = validateLicense(requireScalar(fields, path, "license"), path);
  const lastVerified = validateDate(requireScalar(fields, path, "last_verified"), path);
  assertBody(body, path);

  return Object.freeze({
    kind: "reference",
    path,
    title,
    sources,
    license,
    lastVerified,
    body,
  });
}

function resolveInsideRoot(root: string, relativePath: string): string {
  assertSafePath(relativePath);
  const resolved = resolve(root, relativePath);
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  if (resolved !== root && !resolved.startsWith(prefix)) {
    throw new ContentError("INVALID_PATH", "path escapes the corpus root", {
      path: relativePath,
    });
  }
  return resolved;
}

function entryStats(fullPath: string, relativePath: string): Stats {
  let stats: Stats;
  try {
    stats = lstatSync(fullPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      throw new ContentError("MISSING_ENTRY", "required entry is missing", {
        path: relativePath,
      });
    }
    throw new ContentError("CONTENT_READ_FAILED", "entry cannot be read", {
      path: relativePath,
    });
  }
  if (stats.isSymbolicLink()) {
    throw new ContentError(
      "SYMLINK_NOT_ALLOWED",
      "symbolic links are not allowed in the corpus",
      { path: relativePath },
    );
  }
  return stats;
}

function requireDirectory(fullPath: string, relativePath: string): void {
  const stats = entryStats(fullPath, relativePath);
  if (!stats.isDirectory()) {
    throw new ContentError("UNEXPECTED_ENTRY", "expected a directory", {
      path: relativePath,
    });
  }
}

function optionalDirectory(fullPath: string, relativePath: string): boolean {
  let stats: Stats;
  try {
    stats = lstatSync(fullPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw new ContentError("CONTENT_READ_FAILED", "entry cannot be read", {
      path: relativePath,
    });
  }
  if (stats.isSymbolicLink()) {
    throw new ContentError(
      "SYMLINK_NOT_ALLOWED",
      "symbolic links are not allowed in the corpus",
      { path: relativePath },
    );
  }
  if (!stats.isDirectory()) {
    throw new ContentError("UNEXPECTED_ENTRY", "expected a directory", {
      path: relativePath,
    });
  }
  return true;
}

function readEntries(directory: string, relativePath: string): readonly Dirent[] {
  try {
    return [...readdirSync(directory, { withFileTypes: true })].sort((left, right) =>
      compareStrings(left.name, right.name),
    );
  } catch {
    throw new ContentError("CONTENT_READ_FAILED", "directory cannot be read", {
      path: relativePath,
    });
  }
}

function decodeDocument(bytes: Uint8Array, path: string): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ContentError("INVALID_ENCODING", "document is not valid UTF-8", { path });
  }
  if (text.includes("\0")) {
    throw new ContentError("INVALID_ENCODING", "document contains a NUL byte", { path });
  }
  return text.replace(/\r\n?/g, "\n");
}

function readDocument(fullPath: string, relativePath: string): string {
  const stats = entryStats(fullPath, relativePath);
  if (!stats.isFile()) {
    throw new ContentError("UNEXPECTED_ENTRY", "expected a regular file", {
      path: relativePath,
    });
  }
  if (stats.size > CONTENT_LIMITS.maxDocumentBytes) {
    throw new ContentError("CONTENT_TOO_LARGE", "document exceeds the supported size limit", {
      path: relativePath,
      details: { maxBytes: CONTENT_LIMITS.maxDocumentBytes },
    });
  }
  // Re-open the document with O_NOFOLLOW|O_NONBLOCK and fstat it before
  // reading: a component swapped for a symbolic link or a FIFO after the
  // lstat above can neither escape the corpus nor block this call.
  let bytes: Uint8Array;
  try {
    bytes = readFileNoFollow(fullPath, CONTENT_LIMITS.maxDocumentBytes);
  } catch (error) {
    if (error instanceof FsSafeError) {
      if (error.code === "SYMLINK_NOT_ALLOWED") {
        throw new ContentError("SYMLINK_NOT_ALLOWED", "symbolic links are not allowed in the corpus", {
          path: relativePath,
        });
      }
      if (error.code === "TOO_LARGE") {
        throw new ContentError("CONTENT_TOO_LARGE", "document exceeds the supported size limit", {
          path: relativePath,
          details: { maxBytes: CONTENT_LIMITS.maxDocumentBytes },
        });
      }
      if (error.code === "NOT_REGULAR_FILE") {
        throw new ContentError("UNEXPECTED_ENTRY", "expected a regular file", {
          path: relativePath,
        });
      }
    }
    throw new ContentError("CONTENT_READ_FAILED", "document cannot be read", {
      path: relativePath,
    });
  }
  if (bytes.byteLength > CONTENT_LIMITS.maxDocumentBytes) {
    throw new ContentError("CONTENT_TOO_LARGE", "document exceeds the supported size limit", {
      path: relativePath,
      details: { maxBytes: CONTENT_LIMITS.maxDocumentBytes },
    });
  }
  return decodeDocument(bytes, relativePath);
}

function resolveCorpusRoot(root: string): string {
  if (typeof root !== "string" || root.length === 0) {
    throw new ContentError("CORPUS_NOT_FOUND", "corpus root must be a non-empty path", {});
  }
  let real: string;
  try {
    real = realpathSync(root);
  } catch {
    throw new ContentError("CORPUS_NOT_FOUND", "corpus root does not exist", {});
  }
  let stats: Stats;
  try {
    stats = lstatSync(real);
  } catch {
    throw new ContentError("CORPUS_NOT_FOUND", "corpus root does not exist", {});
  }
  if (!stats.isDirectory()) {
    throw new ContentError("CONTENT_READ_FAILED", "corpus root is not a directory", {});
  }
  return real;
}

function loadSkills(root: string): Skill[] {
  const relativeRoot = "skills";
  const directory = resolveInsideRoot(root, relativeRoot);
  requireDirectory(directory, relativeRoot);
  const skills: Skill[] = [];
  for (const entry of readEntries(directory, relativeRoot)) {
    if (entry.name !== "SKILL.md" && !SLUG_PATTERN.test(entry.name)) {
      unexpectedEntry(
        relativeRoot,
        entry.name,
        "skills/ may only contain SKILL.md and lowercase domain directories",
      );
    }
    const relativePath = `${relativeRoot}/${entry.name}`;
    const fullPath = resolveInsideRoot(root, relativePath);
    const stats = entryStats(fullPath, relativePath);
    if (stats.isFile()) {
      if (entry.name !== "SKILL.md") {
        unexpectedEntry(relativeRoot, entry.name, "only SKILL.md is allowed at the top of skills/");
      }
      skills.push(parseSkill(readDocument(fullPath, relativePath), relativePath));
      continue;
    }
    if (!stats.isDirectory()) {
      unexpectedEntry(relativeRoot, entry.name, "expected a file or directory");
    }
    if (!SLUG_PATTERN.test(entry.name)) {
      unexpectedEntry(relativeRoot, entry.name, "skill directory names must be lowercase slugs");
    }
    const children = readEntries(fullPath, relativePath);
    if (children.length === 0) {
      throw new ContentError("MISSING_ENTRY", "skill directory must contain SKILL.md", {
        path: relativePath,
      });
    }
    for (const child of children) {
      if (child.name !== "SKILL.md") {
        unexpectedEntry(relativePath, child.name, "only SKILL.md is allowed inside a skill directory");
      }
      const childRelative = `${relativePath}/${child.name}`;
      const childFull = resolveInsideRoot(root, childRelative);
      const childStats = entryStats(childFull, childRelative);
      if (!childStats.isFile()) {
        unexpectedEntry(relativePath, child.name, "only SKILL.md is allowed inside a skill directory");
      }
      skills.push(parseSkill(readDocument(childFull, childRelative), childRelative));
    }
  }
  return skills;
}

function loadReferences(root: string): Reference[] {
  const relativeRoot = "references";
  const directory = resolveInsideRoot(root, relativeRoot);
  if (!optionalDirectory(directory, relativeRoot)) return [];
  const references: Reference[] = [];
  for (const domainEntry of readEntries(directory, relativeRoot)) {
    if (!SLUG_PATTERN.test(domainEntry.name)) {
      unexpectedEntry(
        relativeRoot,
        domainEntry.name,
        "references/ may only contain lowercase domain directories",
      );
    }
    const domainRelative = `${relativeRoot}/${domainEntry.name}`;
    const domainFull = resolveInsideRoot(root, domainRelative);
    const domainStats = entryStats(domainFull, domainRelative);
    if (!domainStats.isDirectory()) {
      unexpectedEntry(
        relativeRoot,
        domainEntry.name,
        "references/ may only contain lowercase domain directories",
      );
    }
    const children = readEntries(domainFull, domainRelative);
    if (children.length === 0) {
      throw new ContentError("MISSING_ENTRY", "reference directory must contain at least one document", {
        path: domainRelative,
      });
    }
    for (const child of children) {
      if (!child.name.endsWith(".md") || !SLUG_PATTERN.test(child.name.slice(0, -3))) {
        unexpectedEntry(domainRelative, child.name, "reference documents must be <topic>.md files");
      }
      const childRelative = `${domainRelative}/${child.name}`;
      const childFull = resolveInsideRoot(root, childRelative);
      const childStats = entryStats(childFull, childRelative);
      if (!childStats.isFile()) {
        unexpectedEntry(domainRelative, child.name, "reference documents must be <topic>.md files");
      }
      references.push(parseReference(readDocument(childFull, childRelative), childRelative));
    }
  }
  return references;
}

function assembleCorpus(
  skills: readonly Skill[],
  references: readonly Reference[],
): Corpus {
  const sortedSkills = Object.freeze(
    [...skills].sort((left, right) => compareStrings(left.path, right.path)),
  );
  const sortedReferences = Object.freeze(
    [...references].sort((left, right) => compareStrings(left.path, right.path)),
  );

  // The path convention allows at most one router (skills/SKILL.md), so a
  // missing router is the only reachable failure here.
  const routers = sortedSkills.filter((skill) => skill.role === "router");
  if (routers.length === 0) {
    throw new ContentError("ROUTER_MISSING", "the corpus must contain exactly one router skill", {});
  }
  const router = routers[0];
  if (router === undefined) {
    throw new ContentError("ROUTER_MISSING", "the corpus must contain exactly one router skill", {});
  }

  const pathsByName = new Map<string, string[]>();
  for (const skill of sortedSkills) {
    const paths = pathsByName.get(skill.name) ?? [];
    paths.push(skill.path);
    pathsByName.set(skill.name, paths);
  }
  for (const name of [...pathsByName.keys()].sort(compareStrings)) {
    const paths = pathsByName.get(name) ?? [];
    if (paths.length > 1) {
      throw new ContentError(
        "DUPLICATE_SKILL_NAME",
        `skill name ${JSON.stringify(name)} is declared more than once`,
        {
          field: "name",
          details: {
            name,
            paths: Object.freeze([...paths].sort(compareStrings)),
          },
        },
      );
    }
  }

  if (router.owns.length > 0) {
    throw new ContentError(
      "ROUTER_OWNS_TOPIC",
      "the router must not own topics; assign them to domain skills",
      {
        path: router.path,
        details: { topics: Object.freeze([...router.owns].sort(compareStrings)) },
      },
    );
  }

  const ownersByTopic = new Map<string, string[]>();
  for (const skill of sortedSkills) {
    for (const topic of skill.owns) {
      const owners = ownersByTopic.get(topic) ?? [];
      owners.push(skill.name);
      ownersByTopic.set(topic, owners);
    }
  }
  const ownership: TopicOwner[] = [];
  for (const topic of [...ownersByTopic.keys()].sort(compareStrings)) {
    const owners = ownersByTopic.get(topic) ?? [];
    const uniqueOwners = Object.freeze([...new Set(owners)].sort(compareStrings));
    if (uniqueOwners.length > 1) {
      throw new ContentError(
        "DUPLICATE_TOPIC_OWNER",
        `topic ${JSON.stringify(topic)} is owned by more than one skill`,
        { details: { topic, owners: uniqueOwners } },
      );
    }
    const skill = uniqueOwners[0];
    if (skill === undefined) continue;
    ownership.push(Object.freeze({ topic, skill }));
  }

  return Object.freeze({
    skills: sortedSkills,
    references: sortedReferences,
    router,
    ownership: Object.freeze(ownership),
  });
}

/**
 * Load and validate a corpus from a directory tree.
 *
 * Layout:
 *
 * ```text
 * skills/SKILL.md                 router (exactly one)
 * skills/<name>/SKILL.md          domain skill
 * references/<domain>/<topic>.md  reference (optional directory)
 * ```
 *
 * Only regular files and directories are read: symbolic links are rejected.
 * Any invalid document fails the whole load with a `ContentError`; a partial
 * corpus is never returned.
 */
export function loadCorpus(root: string): Corpus {
  const rootPath = resolveCorpusRoot(root);
  return assembleCorpus(loadSkills(rootPath), loadReferences(rootPath));
}