/**
 * Local-first observability: structured logs, metrics and spans.
 *
 * ## Contract
 *
 * - **Logs** are one JSON object per line with a fixed field order: `ts`,
 *   `level`, `event`, `component`, `traceId`, `spanId`, `parentSpanId` and
 *   `attributes`. The event name must belong to the frozen `LOG_EVENT_CATALOG`;
 *   the catalog owns the level, the component and the attribute allowlist.
 * - **Metrics** use exactly the names, types, units and label sets of
 *   `METRIC_CATALOG`. Label values are bounded and shape-checked; no free-form
 *   user value is accepted.
 * - **Spans** use exactly the names and parent relationships of
 *   `SPAN_CATALOG`. A span starts only under its catalog parent (or as a root
 *   when the catalog says none), gets a random per-run trace ID and one
 *   identifier per span, and records its duration when it finishes.
 * - **Redaction** is central: every log attribute, metric label and span
 *   attribute passes through the same text redactor. Values under a
 *   secret-shaped key, values whose environment variable name is on the
 *   denylist, bearer/basic authorization headers, credential-bearing URLs and
 *   well-known token shapes become `[REDACTED]`.
 * - **Local only**: signals go to the sinks the caller passes (memory, a JSON
 *   Lines callback, or files under an artifact directory). This module opens
 *   no socket and calls no network API; there is no exporter and no remote
 *   endpoint in the MVP.
 *
 * Telemetry is best effort: a sink that throws never fails the operation being
 * observed. Invalid *input* (an unknown event, metric or span, a label outside
 * the catalog, an oversized attribute) is a programming error and throws an
 * `ObservabilityError` with a stable code.
 *
 * ## Determinism
 *
 * The clock (`now`) and the identifier source (`randomHex`) are injectable.
 * Attribute keys are sorted by UTF-16 code unit, strings compare without
 * `localeCompare`, timestamps are UTC ISO-8601 and metric/trace artifacts are
 * canonical JSON, so the same logical input produces the same bytes.
 */
import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, writeSync } from "node:fs";
import type { Stats } from "node:fs";
import { join, resolve } from "node:path";
import { ensureDirectory, isFsSafeError, realpathRoot } from "./fs-safe.js";
import { canonicalJson } from "./json.js";

/* ------------------------------------------------------------------ */
/* Signals, levels and attribute values                                */
/* ------------------------------------------------------------------ */

/** Schema version of every artifact this module writes. */
export const OBSERVABILITY_SCHEMA_VERSION = 1 as const;

/** The three signals the module produces. */
export const OBSERVABILITY_SIGNALS = Object.freeze(["log", "metric", "span"] as const);
export type ObservabilitySignal = (typeof OBSERVABILITY_SIGNALS)[number];

/** Log levels, least to most severe. */
export const LOG_LEVELS = Object.freeze(["debug", "info", "warn", "error"] as const);
export type LogLevel = (typeof LOG_LEVELS)[number];

const LOG_LEVEL_RANK: Readonly<Record<LogLevel, number>> = Object.freeze({
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
});

/** Metric instrument types; the catalog fixes which one a name uses. */
export type MetricType = "counter" | "histogram" | "gauge";

/** One typed attribute value: a JSON primitive or a bounded nested container. */
export type AttributeValue =
  | string
  | number
  | boolean
  | null
  | readonly AttributeValue[]
  | { readonly [key: string]: AttributeValue };

/** An attribute record: string keys mapped to typed values. */
export type Attributes = Readonly<Record<string, AttributeValue>>;

/* ------------------------------------------------------------------ */
/* Limits                                                              */
/* ------------------------------------------------------------------ */

/** Hard bounds applied to every signal. A value over a limit is rejected. */
export const OBSERVABILITY_LIMITS = Object.freeze({
  /** Maximum length of one attribute key. */
  maxAttributeKeyLength: 64,
  /** Maximum length of one attribute string. */
  maxAttributeStringLength: 512,
  /** Maximum number of top-level attributes per signal. */
  maxAttributes: 16,
  /** Maximum nesting of attribute containers below the top level. */
  maxAttributeDepth: 4,
  /** Maximum items of one attribute array. */
  maxArrayItems: 32,
  /** Maximum keys of one nested attribute object. */
  maxObjectKeys: 32,
  /** Maximum length of one metric label value. */
  maxLabelValueLength: 64,
  /** Maximum length of a catalog name echoed into an artifact. */
  maxNameLength: 64,
  /** Maximum length of an artifact run identifier. */
  maxRunIdLength: 64,
  /** Maximum length of the artifact directory path. */
  maxDirectoryLength: 4096,
});

/* ------------------------------------------------------------------ */
/* Catalogs                                                            */
/* ------------------------------------------------------------------ */

/** One log event: its level, component and the exact attributes it carries. */
export interface LogEventDefinition {
  readonly level: LogLevel;
  readonly component: string;
  readonly attributes: readonly string[];
}

/** One metric: instrument type, unit and the exact label names it accepts. */
export interface MetricDefinition {
  readonly type: MetricType;
  readonly unit: string;
  readonly labels: readonly string[];
}

/** One span: its catalog parent (or `null` for a root) and its attributes. */
export interface SpanDefinition {
  readonly parent: string | null;
  readonly attributes: readonly string[];
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

/**
 * Frozen catalog of log events. Adding an event is a contract change in
 * docs/public/OBSERVABILITY.md; emitting an unknown event is an error.
 */
export const LOG_EVENT_CATALOG: Readonly<Record<string, LogEventDefinition>> = deepFreeze({
  "cli.command.started": { level: "debug", component: "cli.main", attributes: ["command"] },
  "cli.command.completed": { level: "info", component: "cli.main", attributes: ["command", "exitCode"] },
  "cli.command.failed": { level: "error", component: "cli.main", attributes: ["command", "exitCode", "errorCode"] },
  "mcp.request.started": { level: "debug", component: "mcp.server", attributes: ["method", "tool"] },
  "mcp.request.completed": { level: "info", component: "mcp.server", attributes: ["method", "tool"] },
  "mcp.request.failed": { level: "error", component: "mcp.server", attributes: ["method", "errorCode"] },
  "mcp.tool.completed": { level: "info", component: "mcp.server", attributes: ["tool"] },
  "mcp.tool.failed": { level: "error", component: "mcp.server", attributes: ["tool", "errorCode"] },
  "mcp.server.shutdown": { level: "info", component: "mcp.server", attributes: ["reason", "exitCode"] },
});

/**
 * Frozen metric catalog, copied from docs/public/OBSERVABILITY.md section 5.
 * The label list is exact: a missing or extra label is rejected.
 */
export const METRIC_CATALOG: Readonly<Record<string, MetricDefinition>> = deepFreeze({
  nss_query_total: { type: "counter", unit: "requests", labels: ["command", "status"] },
  nss_query_duration_ms: { type: "histogram", unit: "ms", labels: ["command"] },
  nss_index_build_duration_ms: { type: "histogram", unit: "ms", labels: ["snapshot"] },
  nss_snapshot_count: { type: "gauge", unit: "snapshots", labels: ["state"] },
  nss_snapshot_bytes: { type: "gauge", unit: "bytes", labels: [] },
  nss_mcp_request_total: { type: "counter", unit: "requests", labels: ["tool", "status"] },
  nss_mcp_request_duration_ms: { type: "histogram", unit: "ms", labels: ["tool"] },
  nss_error_total: { type: "counter", unit: "errors", labels: ["code"] },
  nss_pack_truncated_total: { type: "counter", unit: "results", labels: [] },
});

/**
 * Frozen span catalog, copied from docs/public/OBSERVABILITY.md section 6.
 * A child starts only under the catalog parent; a root only without a parent.
 */
export const SPAN_CATALOG: Readonly<Record<string, SpanDefinition>> = deepFreeze({
  "cli.command": { parent: null, attributes: ["command", "exitCode"] },
  "core.session.load": { parent: "cli.command", attributes: ["snapshotId"] },
  "core.index.load": { parent: "core.session.load", attributes: ["terms", "postings"] },
  "core.query": { parent: "cli.command", attributes: ["queryLength", "hitCount"] },
  "core.rank": { parent: "core.query", attributes: ["candidateCount", "rankingVersion"] },
  "core.pack": { parent: "core.query", attributes: ["budget", "selected"] },
  "mcp.request": { parent: null, attributes: ["method", "tool"] },
  "mcp.tool": { parent: "mcp.request", attributes: ["tool", "status"] },
  "snapshot.verify": { parent: "cli.command", attributes: ["units", "result"] },
});

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

/** Stable error codes of this module. */
export const OBSERVABILITY_ERROR_CODES = Object.freeze([
  "OBSERVABILITY_INPUT_INVALID",
  "OBSERVABILITY_EVENT_UNKNOWN",
  "OBSERVABILITY_METRIC_UNKNOWN",
  "OBSERVABILITY_METRIC_LABELS_INVALID",
  "OBSERVABILITY_METRIC_VALUE_INVALID",
  "OBSERVABILITY_SPAN_UNKNOWN",
  "OBSERVABILITY_SPAN_PARENT_INVALID",
  "OBSERVABILITY_SPAN_CHILDREN_OPEN",
  "OBSERVABILITY_SPAN_ALREADY_FINISHED",
  "OBSERVABILITY_ATTRIBUTE_INVALID",
  "OBSERVABILITY_RECORD_INVALID",
  "OBSERVABILITY_SINK_INVALID",
  "OBSERVABILITY_ID_INVALID",
  "OBSERVABILITY_CLOCK_INVALID",
] as const);
export type ObservabilityErrorCode = (typeof OBSERVABILITY_ERROR_CODES)[number];

/** Machine-readable details of an `ObservabilityError`. */
export interface ObservabilityErrorDetails {
  readonly field?: string;
  readonly signal?: ObservabilitySignal;
  readonly name?: string;
  readonly limit?: number;
}

/** Typed error with a stable code; consumers match on `code`, never a message. */
export class ObservabilityError extends Error {
  readonly code: ObservabilityErrorCode;
  readonly details: ObservabilityErrorDetails;

  constructor(code: ObservabilityErrorCode, message: string, details: ObservabilityErrorDetails = {}) {
    super(message);
    this.name = "ObservabilityError";
    this.code = code;
    this.details = Object.freeze({ ...details });
  }
}

/** Narrow an unknown value to `ObservabilityError`. */
export function isObservabilityError(value: unknown): value is ObservabilityError {
  return value instanceof ObservabilityError;
}

/* ------------------------------------------------------------------ */
/* Redaction                                                           */
/* ------------------------------------------------------------------ */

/** Replacement written wherever a secret was removed. */
export const REDACTION_MARKER = "[REDACTED]";

/**
 * Attribute or label names whose value is a secret regardless of its shape.
 * The pattern matches the normalised tail of a camelCase or snake_case name:
 * `accessToken`, `access_token`, `X-Api-Key`, `clientSecret`, `privateKey`,
 * `authorization`, `cookie` and similar.
 */
export const SECRET_KEY_PATTERN =
  /(?:token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|session[_-]?key|credentials?|cookie|authorization|auth)$/i;

/**
 * Environment variable names whose value is treated as a secret: a component
 * `TOKEN`, `SECRET`, `PASSWORD`, `API_KEY`, `ACCESS_KEY`, `AUTH`, `COOKIE`
 * and the other credential words, separated by `_`.
 */
export const SECRET_ENV_NAME_PATTERN =
  /(?:^|_)(?:TOKEN|SECRET|SECRETS|PASSWORD|PASSWD|API_KEY|ACCESS_KEY|PRIVATE_KEY|SESSION_KEY|CREDENTIAL|CREDENTIALS|AUTH|COOKIE)(?:_|$)/i;

/** Options shared by the redaction helpers. */
export interface RedactionOptions {
  /** Environment to collect secret values from. Defaults to none. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Pre-collected secret values; takes precedence over `env`. */
  readonly envValues?: readonly string[];
}

function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * Collect the values of environment variables whose name is on the secret
 * denylist. Values shorter than 8 characters are ignored: replacing them
 * everywhere would corrupt unrelated text without protecting a real secret.
 * The result is sorted longest first so a value is never partially replaced
 * by a shorter one.
 */
export function collectSecretEnvValues(
  env: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  const values = new Set<string>();
  for (const name of Object.keys(env).sort(compareCodeUnits)) {
    if (!SECRET_ENV_NAME_PATTERN.test(name)) continue;
    const value = env[name];
    if (typeof value !== "string" || value.length < 8 || value === REDACTION_MARKER) continue;
    values.add(value);
  }
  return Object.freeze(
    [...values].sort((left, right) => right.length - left.length || compareCodeUnits(left, right)),
  );
}

const REDACTION_RULES: readonly (readonly [RegExp, string])[] = Object.freeze([
  // Authorization headers keep the scheme and lose the credential.
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]"],
  [/\b(Basic)\s+[A-Za-z0-9+/=]{8,}/gi, "$1 [REDACTED]"],
  // key=value / key: value pairs under a secret-shaped key.
  [
    /\b(password|passwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|auth(?:orization)?|cookie|credentials?)\s*[:=]\s*("?)([^\s"',;]{4,})\2/gi,
    "$1=[REDACTED]",
  ],
  // Credentials embedded in a URL: scheme://user:password@host.
  [/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1[REDACTED]@"],
  // Well-known token shapes.
  [/\b(?:gh[pousr]_|github_pat_|npm_|glpat-|xox[baprs]-)[A-Za-z0-9_-]{8,}/g, REDACTION_MARKER],
  [/\bsk-[A-Za-z0-9_-]{8,}/g, REDACTION_MARKER],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTION_MARKER],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, REDACTION_MARKER],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, REDACTION_MARKER],
  // A PEM private key block, complete or truncated at the end of the text.
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    REDACTION_MARKER,
  ],
]);

/**
 * Redact secrets from one string: environment values first, then the
 * credential patterns. The result is stable under repetition (a marker is
 * never redacted again) and locale-independent.
 */
export function redactText(text: string, options: RedactionOptions = {}): string {
  if (typeof text !== "string") {
    throw new ObservabilityError("OBSERVABILITY_INPUT_INVALID", "text must be a string");
  }
  if (text.length === 0 || text === REDACTION_MARKER) return text;
  let result = text;
  const envValues = options.envValues ?? collectSecretEnvValues(options.env ?? {});
  for (const secret of envValues) {
    if (result.includes(secret)) result = result.split(secret).join(REDACTION_MARKER);
  }
  for (const [pattern, replacement] of REDACTION_RULES) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

function isSecretKeyName(name: string): boolean {
  return SECRET_KEY_PATTERN.test(name);
}

const HOSTILE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

function assertRedactionKey(key: string): void {
  if (HOSTILE_KEYS.has(key)) {
    throw new ObservabilityError(
      "OBSERVABILITY_ATTRIBUTE_INVALID",
      `attribute key ${JSON.stringify(key)} is not allowed`,
      { field: key },
    );
  }
}

function redactAttributeValue(
  value: AttributeValue,
  envValues: readonly string[],
): AttributeValue {
  if (typeof value === "string") return redactText(value, { envValues });
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    return Object.freeze(value.map((item) => redactAttributeValue(item, envValues)));
  }
  const redacted: Record<string, AttributeValue> = {};
  for (const key of Object.keys(value).sort(compareCodeUnits)) {
    assertRedactionKey(key);
    const child = (value as Readonly<Record<string, AttributeValue>>)[key];
    redacted[key] =
      child === undefined || isSecretKeyName(key)
        ? REDACTION_MARKER
        : redactAttributeValue(child, envValues);
  }
  return Object.freeze(redacted);
}

/**
 * Apply the central redaction layer to an attribute record: a secret-shaped
 * key replaces its whole value and every string leaf is redacted. The input is
 * not mutated; keys of the result are sorted.
 */
export function redactAttributes(
  attributes: Attributes,
  options: RedactionOptions = {},
): Attributes {
  if (!isPlainObject(attributes)) {
    throw new ObservabilityError("OBSERVABILITY_INPUT_INVALID", "attributes must be an object");
  }
  const envValues = options.envValues ?? collectSecretEnvValues(options.env ?? {});
  const redacted: Record<string, AttributeValue> = {};
  for (const key of Object.keys(attributes).sort(compareCodeUnits)) {
    assertRedactionKey(key);
    const value = attributes[key];
    if (value === undefined) continue;
    redacted[key] = isSecretKeyName(key) ? REDACTION_MARKER : redactAttributeValue(value, envValues);
  }
  return Object.freeze(redacted);
}

/* ------------------------------------------------------------------ */
/* Attribute normalization                                            */
/* ------------------------------------------------------------------ */

const ATTRIBUTE_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]*$/;

interface AttributeScope {
  readonly signal: ObservabilitySignal;
  readonly field: string;
  readonly allowed: readonly string[] | null;
  readonly envValues: readonly string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function attributeError(message: string, scope: AttributeScope, field: string): ObservabilityError {
  return new ObservabilityError("OBSERVABILITY_ATTRIBUTE_INVALID", message, {
    field,
    signal: scope.signal,
  });
}

function assertAttributeKey(key: string, scope: AttributeScope): void {
  if (key.length === 0 || key.length > OBSERVABILITY_LIMITS.maxAttributeKeyLength) {
    throw attributeError(
      `attribute keys must be 1-${OBSERVABILITY_LIMITS.maxAttributeKeyLength} characters`,
      scope,
      key,
    );
  }
  if (HOSTILE_KEYS.has(key)) {
    throw attributeError(`attribute key ${JSON.stringify(key)} is not allowed`, scope, key);
  }
  if (!ATTRIBUTE_KEY_PATTERN.test(key)) {
    throw attributeError(
      `attribute key ${JSON.stringify(key)} must match ${String(ATTRIBUTE_KEY_PATTERN)}`,
      scope,
      key,
    );
  }
}

function normalizeAttributeValue(
  value: unknown,
  depth: number,
  scope: AttributeScope,
  field: string,
): AttributeValue {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw attributeError(`${field} must be a finite number`, scope, field);
    }
    return value;
  }
  if (typeof value === "string") {
    if (value.length > OBSERVABILITY_LIMITS.maxAttributeStringLength) {
      throw attributeError(
        `${field} exceeds ${OBSERVABILITY_LIMITS.maxAttributeStringLength} characters`,
        scope,
        field,
      );
    }
    return redactText(value, { envValues: scope.envValues });
  }
  if (Array.isArray(value)) {
    if (depth >= OBSERVABILITY_LIMITS.maxAttributeDepth) {
      throw attributeError(`${field} exceeds the nesting limit`, scope, field);
    }
    if (value.length > OBSERVABILITY_LIMITS.maxArrayItems) {
      throw attributeError(
        `${field} has more than ${OBSERVABILITY_LIMITS.maxArrayItems} items`,
        scope,
        field,
      );
    }
    return Object.freeze(
      value.map((item, index) => normalizeAttributeValue(item, depth + 1, scope, `${field}[${index}]`)),
    );
  }
  if (isPlainObject(value)) {
    if (depth >= OBSERVABILITY_LIMITS.maxAttributeDepth) {
      throw attributeError(`${field} exceeds the nesting limit`, scope, field);
    }
    const keys = Object.keys(value);
    if (keys.length > OBSERVABILITY_LIMITS.maxObjectKeys) {
      throw attributeError(
        `${field} has more than ${OBSERVABILITY_LIMITS.maxObjectKeys} keys`,
        scope,
        field,
      );
    }
    const normalized: Record<string, AttributeValue> = {};
    for (const key of keys.sort(compareCodeUnits)) {
      assertAttributeKey(key, scope);
      const childField = `${field}.${key}`;
      const child = value[key];
      normalized[key] = isSecretKeyName(key)
        ? REDACTION_MARKER
        : normalizeAttributeValue(child, depth + 1, scope, childField);
    }
    return Object.freeze(normalized);
  }
  throw attributeError(`${field} has an unsupported value type`, scope, field);
}

function normalizeAttributes(input: unknown, scope: AttributeScope): Attributes {
  if (input === undefined) return Object.freeze({});
  if (!isPlainObject(input)) {
    throw attributeError(`${scope.field} must be an object`, scope, scope.field);
  }
  const keys = Object.keys(input);
  if (keys.length > OBSERVABILITY_LIMITS.maxAttributes) {
    throw attributeError(
      `${scope.field} has more than ${OBSERVABILITY_LIMITS.maxAttributes} attributes`,
      scope,
      scope.field,
    );
  }
  const normalized: Record<string, AttributeValue> = {};
  for (const key of keys.sort(compareCodeUnits)) {
    assertAttributeKey(key, scope);
    if (scope.allowed !== null && !scope.allowed.includes(key)) {
      throw attributeError(
        `${scope.signal} ${scope.field} does not accept the attribute ${JSON.stringify(key)}`,
        scope,
        key,
      );
    }
    const value = input[key];
    normalized[key] = isSecretKeyName(key)
      ? REDACTION_MARKER
      : normalizeAttributeValue(value, 0, scope, `${scope.field}.${key}`);
  }
  return Object.freeze(normalized);
}

function assertRequiredAttributes(
  attributes: Attributes,
  required: readonly string[],
  signal: ObservabilitySignal,
  name: string,
): void {
  for (const key of required) {
    if (!Object.hasOwn(attributes, key)) {
      throw new ObservabilityError(
        "OBSERVABILITY_ATTRIBUTE_INVALID",
        `${signal} ${JSON.stringify(name)} is missing the attribute ${JSON.stringify(key)}`,
        { field: key, signal, name },
      );
    }
  }
}

/* ------------------------------------------------------------------ */
/* Records                                                             */
/* ------------------------------------------------------------------ */

/** One structured log line. */
export interface LogRecord {
  readonly ts: string;
  readonly level: LogLevel;
  readonly event: string;
  readonly component: string;
  readonly traceId: string | null;
  readonly spanId: string | null;
  readonly parentSpanId: string | null;
  readonly attributes: Attributes;
}

/** One metric observation; histograms and counters are aggregated by the consumer. */
export interface MetricRecord {
  readonly name: string;
  readonly type: MetricType;
  readonly unit: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly value: number;
}

/** One finished span with its duration and final attributes. */
export interface SpanRecord {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | null;
  readonly name: string;
  readonly startTime: string;
  readonly endTime: string;
  readonly durationMs: number;
  readonly attributes: Attributes;
}

const LOG_RECORD_FIELDS = Object.freeze([
  "attributes",
  "component",
  "event",
  "level",
  "parentSpanId",
  "spanId",
  "traceId",
  "ts",
] as const);
const METRIC_RECORD_FIELDS = Object.freeze(["labels", "name", "type", "unit", "value"] as const);
const SPAN_RECORD_FIELDS = Object.freeze([
  "attributes",
  "durationMs",
  "endTime",
  "name",
  "parentSpanId",
  "spanId",
  "startTime",
  "traceId",
] as const);

const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/;
const SPAN_ID_PATTERN = /^[0-9a-f]{16}$/;
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function recordError(message: string, signal: ObservabilitySignal, field: string): ObservabilityError {
  return new ObservabilityError("OBSERVABILITY_RECORD_INVALID", message, { field, signal });
}

function assertExactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
  signal: ObservabilitySignal,
): void {
  const actual = Object.keys(value).sort(compareCodeUnits);
  const wanted = [...expected].sort(compareCodeUnits);
  if (actual.length !== wanted.length || actual.some((key, index) => key !== wanted[index])) {
    throw recordError(
      `${signal} record fields must be exactly ${wanted.join(", ")}; received ${actual.join(", ") || "none"}`,
      signal,
      "record",
    );
  }
}

function assertRecordObject(value: unknown, signal: ObservabilitySignal): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw recordError(`${signal} record must be a plain object`, signal, "record");
  }
  return value;
}

function assertIsoTimestamp(value: unknown, signal: ObservabilitySignal, field: string): string {
  if (typeof value !== "string" || !ISO_TIMESTAMP_PATTERN.test(value)) {
    throw recordError(`${field} must be a UTC ISO-8601 timestamp with milliseconds`, signal, field);
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString() !== value) {
    throw recordError(`${field} is not a real timestamp`, signal, field);
  }
  return value;
}

function assertNullableId(
  value: unknown,
  pattern: RegExp,
  signal: ObservabilitySignal,
  field: string,
): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || !pattern.test(value)) {
    throw recordError(`${field} has an invalid identifier`, signal, field);
  }
  return value;
}

/**
 * Validate one log record against the schema and the event catalog and return
 * a normalized frozen copy. A value that still contains a secret-shaped string
 * is rejected: records must already be redacted.
 */
export function validateLogRecord(value: unknown): LogRecord {
  const record = assertRecordObject(value, "log");
  assertExactKeys(record, LOG_RECORD_FIELDS, "log");
  const ts = assertIsoTimestamp(record["ts"], "log", "ts");
  const level = record["level"];
  if (typeof level !== "string" || !(LOG_LEVELS as readonly string[]).includes(level)) {
    throw recordError("level must be one of debug, info, warn, error", "log", "level");
  }
  const event = record["event"];
  if (typeof event !== "string") throw recordError("event must be a string", "log", "event");
  const definition = LOG_EVENT_CATALOG[event];
  if (definition === undefined) {
    throw new ObservabilityError("OBSERVABILITY_EVENT_UNKNOWN", `unknown log event ${JSON.stringify(event)}`, {
      signal: "log",
      name: event,
    });
  }
  if (record["component"] !== definition.component) {
    throw recordError(`component must be ${definition.component} for ${event}`, "log", "component");
  }
  const traceId = assertNullableId(record["traceId"], TRACE_ID_PATTERN, "log", "traceId");
  const spanId = assertNullableId(record["spanId"], SPAN_ID_PATTERN, "log", "spanId");
  const parentSpanId = assertNullableId(record["parentSpanId"], SPAN_ID_PATTERN, "log", "parentSpanId");
  if (spanId === null && parentSpanId !== null) {
    throw recordError("parentSpanId requires a spanId", "log", "parentSpanId");
  }
  if (spanId !== null && traceId === null) {
    throw recordError("spanId requires a traceId", "log", "traceId");
  }
  const scope: AttributeScope = {
    signal: "log",
    field: event,
    allowed: definition.attributes,
    envValues: [],
  };
  const rawAttributes = record["attributes"];
  const attributes = normalizeAttributes(rawAttributes, scope);
  if (canonicalJson(attributes) !== canonicalJson(rawAttributes)) {
    throw recordError("attributes still contain a secret-shaped value", "log", "attributes");
  }
  assertRequiredAttributes(attributes, definition.attributes, "log", event);
  return Object.freeze({
    ts,
    level: level as LogLevel,
    event,
    component: definition.component,
    traceId,
    spanId,
    parentSpanId,
    attributes,
  });
}

/** Validate one metric record against the schema and the metric catalog. */
export function validateMetricRecord(value: unknown): MetricRecord {
  const record = assertRecordObject(value, "metric");
  assertExactKeys(record, METRIC_RECORD_FIELDS, "metric");
  const name = record["name"];
  if (typeof name !== "string") throw recordError("name must be a string", "metric", "name");
  const definition = METRIC_CATALOG[name];
  if (definition === undefined) {
    throw new ObservabilityError("OBSERVABILITY_METRIC_UNKNOWN", `unknown metric ${JSON.stringify(name)}`, {
      signal: "metric",
      name,
    });
  }
  if (record["type"] !== definition.type) {
    throw recordError(`type must be ${definition.type} for ${name}`, "metric", "type");
  }
  if (record["unit"] !== definition.unit) {
    throw recordError(`unit must be ${definition.unit} for ${name}`, "metric", "unit");
  }
  const labels = normalizeLabels(definition.labels, record["labels"], []);
  const metricValue = assertMetricValue(definition.type, record["value"], name);
  return Object.freeze({ name, type: definition.type, unit: definition.unit, labels, value: metricValue });
}

/** Validate one span record against the schema and the span catalog. */
export function validateSpanRecord(value: unknown): SpanRecord {
  const record = assertRecordObject(value, "span");
  assertExactKeys(record, SPAN_RECORD_FIELDS, "span");
  const traceId = assertNullableId(record["traceId"], TRACE_ID_PATTERN, "span", "traceId");
  if (traceId === null) throw recordError("traceId is required", "span", "traceId");
  const spanId = assertNullableId(record["spanId"], SPAN_ID_PATTERN, "span", "spanId");
  if (spanId === null) throw recordError("spanId is required", "span", "spanId");
  const parentSpanId = assertNullableId(record["parentSpanId"], SPAN_ID_PATTERN, "span", "parentSpanId");
  const name = record["name"];
  if (typeof name !== "string") throw recordError("name must be a string", "span", "name");
  const definition = SPAN_CATALOG[name];
  if (definition === undefined) {
    throw new ObservabilityError("OBSERVABILITY_SPAN_UNKNOWN", `unknown span ${JSON.stringify(name)}`, {
      signal: "span",
      name,
    });
  }
  if (definition.parent === null && parentSpanId !== null) {
    throw recordError(`${name} is a root span and cannot have a parent`, "span", "parentSpanId");
  }
  const startTime = assertIsoTimestamp(record["startTime"], "span", "startTime");
  const endTime = assertIsoTimestamp(record["endTime"], "span", "endTime");
  if (Date.parse(endTime) < Date.parse(startTime)) {
    throw recordError("endTime cannot precede startTime", "span", "endTime");
  }
  const durationMs = record["durationMs"];
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) {
    throw recordError("durationMs must be a finite non-negative number", "span", "durationMs");
  }
  const scope: AttributeScope = {
    signal: "span",
    field: name,
    allowed: definition.attributes,
    envValues: [],
  };
  const rawAttributes = record["attributes"];
  const attributes = normalizeAttributes(rawAttributes, scope);
  if (canonicalJson(attributes) !== canonicalJson(rawAttributes)) {
    throw recordError("attributes still contain a secret-shaped value", "span", "attributes");
  }
  assertRequiredAttributes(attributes, definition.attributes, "span", name);
  return Object.freeze({
    traceId,
    spanId,
    parentSpanId,
    name,
    startTime,
    endTime,
    durationMs,
    attributes,
  });
}

/* ------------------------------------------------------------------ */
/* Label and metric value rules                                         */
/* ------------------------------------------------------------------ */

const LABEL_VALUE_PATTERNS: Readonly<Record<string, RegExp>> = Object.freeze({
  command: /^[a-z][a-z0-9-]{0,31}$/,
  status: /^(?:ok|error)$/,
  code: /^[A-Z][A-Z0-9_]{0,63}$/,
  snapshot: /^[0-9a-f]{1,12}$/,
  state: /^(?:verified|broken)$/,
  tool: /^[a-z][a-z0-9_-]{0,63}$/,
});

function normalizeLabels(
  expected: readonly string[],
  input: unknown,
  envValues: readonly string[],
): Readonly<Record<string, string>> {
  const labels = input === undefined ? {} : input;
  if (!isPlainObject(labels)) {
    throw new ObservabilityError("OBSERVABILITY_METRIC_LABELS_INVALID", "labels must be an object", {
      signal: "metric",
      field: "labels",
    });
  }
  for (const key of Object.keys(labels)) {
    if (!expected.includes(key)) {
      throw new ObservabilityError(
        "OBSERVABILITY_METRIC_LABELS_INVALID",
        `unknown label ${JSON.stringify(key)}; expected ${expected.join(", ") || "none"}`,
        { signal: "metric", field: key },
      );
    }
  }
  const normalized: Record<string, string> = {};
  for (const label of expected) {
    if (!Object.hasOwn(labels, label)) {
      throw new ObservabilityError(
        "OBSERVABILITY_METRIC_LABELS_INVALID",
        `missing label ${JSON.stringify(label)}`,
        { signal: "metric", field: label },
      );
    }
    const raw = labels[label];
    if (typeof raw !== "string") {
      throw new ObservabilityError(
        "OBSERVABILITY_METRIC_LABELS_INVALID",
        `label ${JSON.stringify(label)} must be a string`,
        { signal: "metric", field: label },
      );
    }
    if (raw.length > OBSERVABILITY_LIMITS.maxLabelValueLength) {
      throw new ObservabilityError(
        "OBSERVABILITY_METRIC_LABELS_INVALID",
        `label ${JSON.stringify(label)} exceeds ${OBSERVABILITY_LIMITS.maxLabelValueLength} characters`,
        { signal: "metric", field: label, limit: OBSERVABILITY_LIMITS.maxLabelValueLength },
      );
    }
    const redacted = redactText(raw, { envValues });
    if (redacted !== raw) {
      normalized[label] = REDACTION_MARKER;
      continue;
    }
    const pattern = LABEL_VALUE_PATTERNS[label];
    if (pattern !== undefined && !pattern.test(raw)) {
      throw new ObservabilityError(
        "OBSERVABILITY_METRIC_LABELS_INVALID",
        `label ${JSON.stringify(label)} must match ${String(pattern)}`,
        { signal: "metric", field: label },
      );
    }
    normalized[label] = raw;
  }
  return Object.freeze(normalized);
}

function assertMetricValue(type: MetricType, value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ObservabilityError(
      "OBSERVABILITY_METRIC_VALUE_INVALID",
      `${name} value must be a finite number`,
      { signal: "metric", name },
    );
  }
  if (type === "counter" && (!Number.isSafeInteger(value) || value <= 0)) {
    throw new ObservabilityError(
      "OBSERVABILITY_METRIC_VALUE_INVALID",
      `${name} is a counter: value must be a positive safe integer`,
      { signal: "metric", name },
    );
  }
  if (type === "histogram" && value < 0) {
    throw new ObservabilityError(
      "OBSERVABILITY_METRIC_VALUE_INVALID",
      `${name} is a histogram: value must be non-negative`,
      { signal: "metric", name },
    );
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* Clock and identifiers                                               */
/* ------------------------------------------------------------------ */

function readClock(now: () => number): number {
  const value = now();
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ObservabilityError("OBSERVABILITY_CLOCK_INVALID", "the clock must return a finite number");
  }
  return value;
}

function isoTimestamp(milliseconds: number): string {
  const date = new Date(milliseconds);
  if (Number.isNaN(date.getTime())) {
    throw new ObservabilityError("OBSERVABILITY_CLOCK_INVALID", "the clock returned an unrepresentable time");
  }
  return date.toISOString();
}

function createIdentifier(
  randomHex: (byteLength: number) => string,
  byteLength: number,
  pattern: RegExp,
  field: string,
): string {
  const candidate = randomHex(byteLength);
  if (typeof candidate !== "string" || !pattern.test(candidate)) {
    throw new ObservabilityError(
      "OBSERVABILITY_ID_INVALID",
      `${field} must be ${byteLength * 2} lowercase hexadecimal characters`,
      { field },
    );
  }
  return candidate;
}

/* ------------------------------------------------------------------ */
/* Sinks                                                               */
/* ------------------------------------------------------------------ */

/** Destination of the three signals. `flush` is called at shutdown. */
export interface ObservabilitySink {
  writeLog(record: LogRecord): void;
  writeMetric(record: MetricRecord): void;
  writeSpan(record: SpanRecord): void;
  flush?(): void;
}

/** In-memory sink for tests and embedders; it keeps every record in arrival order. */
export interface MemorySink extends ObservabilitySink {
  logs(): readonly LogRecord[];
  metrics(): readonly MetricRecord[];
  spans(): readonly SpanRecord[];
  clear(): void;
}

/** Create an in-memory sink. */
export function createMemorySink(): MemorySink {
  const logs: LogRecord[] = [];
  const metrics: MetricRecord[] = [];
  const spans: SpanRecord[] = [];
  return Object.freeze({
    writeLog(record: LogRecord): void {
      logs.push(record);
    },
    writeMetric(record: MetricRecord): void {
      metrics.push(record);
    },
    writeSpan(record: SpanRecord): void {
      spans.push(record);
    },
    logs(): readonly LogRecord[] {
      return Object.freeze([...logs]);
    },
    metrics(): readonly MetricRecord[] {
      return Object.freeze([...metrics]);
    },
    spans(): readonly SpanRecord[] {
      return Object.freeze([...spans]);
    },
    clear(): void {
      logs.length = 0;
      metrics.length = 0;
      spans.length = 0;
    },
  });
}

/**
 * Sink that writes log records as JSON Lines to a callback and drops metrics
 * and spans. The callback receives one line without a trailing newline.
 */
export function createLogLineSink(write: (line: string) => void): ObservabilitySink {
  if (typeof write !== "function") {
    throw new ObservabilityError("OBSERVABILITY_SINK_INVALID", "write must be a function");
  }
  return Object.freeze({
    writeLog(record: LogRecord): void {
      write(serializeLogRecord(record));
    },
    writeMetric(): void {
      return;
    },
    writeSpan(): void {
      return;
    },
  });
}

/** Options of the file sink. */
export interface FileSinkOptions {
  /** Artifact root; `logs/`, `metrics/` and `traces/` are created below it. */
  readonly directory: string;
  /** Run identifier used in filenames. Defaults to a UTC timestamp plus PID. */
  readonly runId?: string;
  /** Clock used for the default run identifier; injectable for tests. */
  readonly now?: () => number;
  /** Process identifier used for the default run identifier; injectable for tests. */
  readonly pid?: number;
}

/** File sink: JSON Lines logs immediately, canonical JSON metrics/traces on flush. */
export interface FileSink extends ObservabilitySink {
  readonly directory: string;
  readonly runId: string;
  readonly paths: Readonly<{ logs: string; metrics: string; traces: string }>;
  flush(): void;
}

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

type ArtifactSignal = "logs" | "metrics" | "traces";

function sinkError(message: string): ObservabilityError {
  return new ObservabilityError("OBSERVABILITY_SINK_INVALID", message);
}

function sinkErrorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) return null;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

function effectiveUserId(): number | null {
  return typeof process.geteuid === "function" ? process.geteuid() : null;
}

/**
 * A directory or file the sink writes to must belong to the invoking user and
 * must not be reachable by group or others: a shared directory lets another
 * local user plant a link between a check and the open. Root is exempt from
 * the ownership rule because it can write anywhere anyway.
 */
function assertPrivateEntry(
  stats: Stats,
  kind: "directory" | "file",
  label: string,
  forbiddenMode: number,
): void {
  if (kind === "directory" ? !stats.isDirectory() : !stats.isFile()) {
    throw sinkError(`${label} must be a ${kind}`);
  }
  const uid = effectiveUserId();
  if (uid !== null && uid !== 0 && stats.uid !== uid) {
    throw sinkError(`${label} must be owned by the current user`);
  }
  if ((stats.mode & forbiddenMode) !== 0) {
    throw sinkError(`${label} must not be accessible by group or others`);
  }
}

function writeAll(descriptor: number, text: string): void {
  const bytes = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < bytes.byteLength) {
    offset += writeSync(descriptor, bytes, offset, bytes.byteLength - offset);
  }
}

/** Open an artifact without following a final symlink and re-check the descriptor. */
function openArtifact(path: string, flags: number): number {
  let descriptor: number | null = null;
  try {
    descriptor = openSync(path, flags | (constants.O_NOFOLLOW ?? 0), 0o600);
    assertPrivateEntry(fstatSync(descriptor), "file", "artifact", 0o077);
    return descriptor;
  } catch (error) {
    if (descriptor !== null) {
      try {
        closeSync(descriptor);
      } catch {
        // The original failure is the one that matters.
      }
    }
    if (error instanceof ObservabilityError) throw error;
    if (sinkErrorCode(error) === "ELOOP") throw sinkError("artifact must not be a symbolic link");
    throw sinkError("artifact cannot be opened");
  }
}

function defaultRunId(now: () => number, pid: number): string {
  const stamp = isoTimestamp(readClock(now)).replace(/[-:]/g, "").replace(".", "");
  return `${stamp}-${String(pid)}`;
}

/**
 * Create a file sink under `directory` with the layout of
 * docs/public/OBSERVABILITY.md section 7:
 *
 * ```text
 * <directory>/logs/<run-id>.jsonl
 * <directory>/metrics/<run-id>.json
 * <directory>/traces/<run-id>.json
 * ```
 *
 * Log lines are appended as they arrive; metrics and spans are buffered and
 * written as canonical JSON by `flush()`. Artifact content never contains the
 * run identifier or the process identifier.
 *
 * The artifact directories are created with `0700` and every entry is checked
 * to be owned by the invoking user and inaccessible to group and others. Each
 * file is opened with `O_NOFOLLOW` and its descriptor is `fstat`ed, so a
 * symlink planted at a directory or a file name is refused instead of
 * redirecting a log, metric or trace write. Node has no `openat`, so a hostile
 * process that can replace a parent directory between the check and the open
 * is not fully excluded; the private mode is what rules that out in practice.
 */
export function createFileSink(options: FileSinkOptions): FileSink {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new ObservabilityError("OBSERVABILITY_SINK_INVALID", "options must be an object");
  }
  if (typeof options.directory !== "string") {
    throw new ObservabilityError("OBSERVABILITY_SINK_INVALID", "directory is required");
  }
  const directory = options.directory;
  if (directory.length === 0 || directory.length > OBSERVABILITY_LIMITS.maxDirectoryLength) {
    throw new ObservabilityError(
      "OBSERVABILITY_SINK_INVALID",
      `directory must be 1-${OBSERVABILITY_LIMITS.maxDirectoryLength} characters`,
    );
  }
  if (directory.includes("\u0000")) {
    throw new ObservabilityError("OBSERVABILITY_SINK_INVALID", "directory cannot contain NUL");
  }
  const now = options.now ?? (() => Date.now());
  const runId = options.runId ?? defaultRunId(now, options.pid ?? process.pid);
  if (!RUN_ID_PATTERN.test(runId)) {
    throw new ObservabilityError(
      "OBSERVABILITY_SINK_INVALID",
      "runId must be 1-64 characters of letters, digits, dot, dash or underscore",
    );
  }
  const root = resolve(directory);
  const paths = Object.freeze({
    logs: join(root, "logs", `${runId}.jsonl`),
    metrics: join(root, "metrics", `${runId}.json`),
    traces: join(root, "traces", `${runId}.json`),
  });
  const metricRecords: MetricRecord[] = [];
  const spanRecords: SpanRecord[] = [];

  const artifactRoot = (): string => {
    try {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      const real = realpathRoot(root);
      const stats = lstatSync(real);
      if (!stats.isDirectory()) throw sinkError("artifact root must be a directory");
      const uid = effectiveUserId();
      if (uid !== null && uid !== 0 && stats.uid !== uid) {
        throw sinkError("artifact root must be owned by the current user");
      }
      if ((stats.mode & 0o022) !== 0) {
        throw sinkError("artifact root must not be writable by group or others");
      }
      return real;
    } catch (error) {
      if (error instanceof ObservabilityError) throw error;
      throw sinkError("artifact root is not usable");
    }
  };

  const artifactDirectory = (kind: ArtifactSignal): string => {
    const realRoot = artifactRoot();
    let directory: string;
    try {
      directory = ensureDirectory(realRoot, kind, 0o700);
    } catch (error) {
      if (isFsSafeError(error) && error.code === "SYMLINK_NOT_ALLOWED") {
        throw sinkError(`${kind} directory must not be a symbolic link`);
      }
      throw sinkError(`${kind} directory is not usable`);
    }
    try {
      assertPrivateEntry(lstatSync(directory), "directory", `${kind} directory`, 0o077);
    } catch (error) {
      if (error instanceof ObservabilityError) throw error;
      throw sinkError(`${kind} directory cannot be inspected`);
    }
    return directory;
  };

  const writeArtifact = (kind: ArtifactSignal, path: string, value: unknown): void => {
    artifactDirectory(kind);
    const descriptor = openArtifact(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC);
    try {
      writeAll(descriptor, `${canonicalJson(value)}\n`);
    } finally {
      closeSync(descriptor);
    }
  };

  return Object.freeze({
    directory: root,
    runId,
    paths,
    writeLog(record: LogRecord): void {
      const line = serializeLogRecord(record);
      artifactDirectory("logs");
      const descriptor = openArtifact(
        paths.logs,
        constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT,
      );
      try {
        writeAll(descriptor, `${line}\n`);
      } finally {
        closeSync(descriptor);
      }
    },
    writeMetric(record: MetricRecord): void {
      metricRecords.push(record);
    },
    writeSpan(record: SpanRecord): void {
      spanRecords.push(record);
    },
    flush(): void {
      if (metricRecords.length > 0) {
        writeArtifact("metrics", paths.metrics, {
          schemaVersion: OBSERVABILITY_SCHEMA_VERSION,
          records: metricRecords,
        });
      }
      if (spanRecords.length > 0) {
        writeArtifact("traces", paths.traces, {
          schemaVersion: OBSERVABILITY_SCHEMA_VERSION,
          records: spanRecords,
        });
      }
    },
  });
}

/* ------------------------------------------------------------------ */
/* Serialization                                                       */
/* ------------------------------------------------------------------ */

function sortAttributeValue(value: AttributeValue): AttributeValue {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return Object.freeze(value.map((item) => sortAttributeValue(item)));
  const sorted: Record<string, AttributeValue> = {};
  for (const key of Object.keys(value).sort(compareCodeUnits)) {
    const child = (value as Readonly<Record<string, AttributeValue>>)[key];
    if (child !== undefined) sorted[key] = sortAttributeValue(child);
  }
  return Object.freeze(sorted);
}

function sortedAttributes(attributes: Attributes): Attributes {
  const sorted: Record<string, AttributeValue> = {};
  for (const key of Object.keys(attributes).sort(compareCodeUnits)) {
    const value = attributes[key];
    if (value !== undefined) sorted[key] = sortAttributeValue(value);
  }
  return Object.freeze(sorted);
}

/**
 * Serialize one validated log record as a single JSON line with the fixed
 * field order `ts, level, event, component, traceId, spanId, parentSpanId,
 * attributes`. Attribute keys are sorted, so equal records serialize equal.
 */
export function serializeLogRecord(record: LogRecord): string {
  const valid = validateLogRecord(record);
  return JSON.stringify({
    ts: valid.ts,
    level: valid.level,
    event: valid.event,
    component: valid.component,
    traceId: valid.traceId,
    spanId: valid.spanId,
    parentSpanId: valid.parentSpanId,
    attributes: sortedAttributes(valid.attributes),
  });
}

/* ------------------------------------------------------------------ */
/* Recorder                                                            */
/* ------------------------------------------------------------------ */

/** Options accepted by `createObservability`. */
export interface ObservabilityOptions {
  /** Sinks to write to, in order. Defaults to none: nothing is written. */
  readonly sinks?: readonly ObservabilitySink[];
  /** Minimum level written; lower levels are validated and dropped. Defaults to `info`. */
  readonly level?: LogLevel;
  /** Clock in milliseconds since the epoch. Defaults to `Date.now`. */
  readonly now?: () => number;
  /** Lowercase hex identifier source. Defaults to `crypto.randomBytes`. */
  readonly randomHex?: (byteLength: number) => string;
  /** Environment whose secret values are redacted. Defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** Explicit context of one log record. */
export interface LogContext {
  /** Span to attach; `null` detaches, omission uses the active span. */
  readonly span?: SpanHandle | null;
}

/** Options of `startSpan`. */
export interface StartSpanOptions {
  /** Explicit parent: a handle, or `null` for a root. Omission uses the active span. */
  readonly parent?: SpanHandle | null;
}

/** Handle of one open span. */
export interface SpanHandle {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | null;
  readonly name: string;
  /** Merge validated attributes; the span must still be open. */
  setAttributes(attributes: Attributes): void;
  /** Close the span, record its duration and return the artifact record. */
  finish(attributes?: Attributes): SpanRecord;
}

/** Local-first observability recorder. */
export interface Observability {
  /** Trace identifier shared by every span of this recorder. */
  readonly traceId: string;
  /** Write one catalog event; returns `null` when the level filter drops it. */
  log(event: string, attributes?: Attributes, context?: LogContext): LogRecord | null;
  /** Open one catalog span. */
  startSpan(name: string, attributes?: Attributes, options?: StartSpanOptions): SpanHandle;
  /** Record a counter increment. */
  count(name: string, labels?: Readonly<Record<string, string>>): MetricRecord;
  /** Record a histogram observation. */
  observe(name: string, value: number, labels?: Readonly<Record<string, string>>): MetricRecord;
  /** Record a gauge value. */
  gauge(name: string, value: number, labels?: Readonly<Record<string, string>>): MetricRecord;
  /** Innermost open span, or `null`. */
  activeSpan(): SpanHandle | null;
  /** Flush every sink that buffers. */
  flush(): void;
}

interface SpanState {
  readonly name: string;
  readonly spanId: string;
  readonly parentSpanId: string | null;
  readonly startMs: number;
  readonly children: Set<string>;
  attributes: Attributes;
  finished: boolean;
}

function spanDefinition(name: string): SpanDefinition {
  const definition = SPAN_CATALOG[name];
  if (definition === undefined) {
    throw new ObservabilityError("OBSERVABILITY_SPAN_UNKNOWN", `unknown span ${JSON.stringify(name)}`, {
      signal: "span",
      name,
    });
  }
  return definition;
}

function roundDuration(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * Create a recorder. With no sinks it writes nothing anywhere (the default);
 * with a memory, line or file sink it writes exactly there. It never opens a
 * network connection.
 */
export function createObservability(options: ObservabilityOptions = {}): Observability {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new ObservabilityError("OBSERVABILITY_INPUT_INVALID", "options must be an object");
  }
  const now = options.now ?? (() => Date.now());
  const randomHex = options.randomHex ?? ((byteLength: number) => randomBytes(byteLength).toString("hex"));
  const sinks = Object.freeze([...(options.sinks ?? [])]);
  for (const sink of sinks) {
    if (sink === null || typeof sink !== "object") {
      throw new ObservabilityError("OBSERVABILITY_SINK_INVALID", "every sink must be an object");
    }
  }
  const level = options.level ?? "info";
  if (!(LOG_LEVELS as readonly string[]).includes(level)) {
    throw new ObservabilityError("OBSERVABILITY_INPUT_INVALID", `unknown level ${JSON.stringify(level)}`);
  }
  const threshold = LOG_LEVEL_RANK[level];
  const envValues = collectSecretEnvValues(options.env ?? process.env);
  const traceId = createIdentifier(randomHex, 16, TRACE_ID_PATTERN, "traceId");
  const stack: SpanState[] = [];
  const openSpans = new Map<string, SpanState>();

  const writeLogRecord = (record: LogRecord): void => {
    for (const sink of sinks) {
      try {
        sink.writeLog(record);
      } catch {
        // A sink failure never fails the observed operation.
      }
    }
  };
  const writeMetricRecord = (record: MetricRecord): void => {
    for (const sink of sinks) {
      try {
        sink.writeMetric(record);
      } catch {
        // A sink failure never fails the observed operation.
      }
    }
  };
  const writeSpanRecord = (record: SpanRecord): void => {
    for (const sink of sinks) {
      try {
        sink.writeSpan(record);
      } catch {
        // A sink failure never fails the observed operation.
      }
    }
  };

  const finishSpan = (state: SpanState, extra: Attributes): SpanRecord => {
    if (state.finished) {
      throw new ObservabilityError(
        "OBSERVABILITY_SPAN_ALREADY_FINISHED",
        `span ${JSON.stringify(state.name)} is already finished`,
        { signal: "span", name: state.name },
      );
    }
    if (state.children.size > 0) {
      throw new ObservabilityError(
        "OBSERVABILITY_SPAN_CHILDREN_OPEN",
        `span ${JSON.stringify(state.name)} still has ${state.children.size} open child span(s)`,
        { signal: "span", name: state.name },
      );
    }
    const definition = spanDefinition(state.name);
    const extraAttributes = normalizeAttributes(extra, {
      signal: "span",
      field: state.name,
      allowed: definition.attributes,
      envValues,
    });
    const attributes = Object.freeze({ ...state.attributes, ...extraAttributes });
    assertRequiredAttributes(attributes, definition.attributes, "span", state.name);
    const endMs = readClock(now);
    const record: SpanRecord = Object.freeze({
      traceId,
      spanId: state.spanId,
      parentSpanId: state.parentSpanId,
      name: state.name,
      startTime: isoTimestamp(state.startMs),
      endTime: isoTimestamp(endMs),
      durationMs: roundDuration(Math.max(0, endMs - state.startMs)),
      attributes,
    });
    state.finished = true;
    openSpans.delete(state.spanId);    const index = stack.indexOf(state);
    if (index !== -1) stack.splice(index, 1);
    if (state.parentSpanId !== null) openSpans.get(state.parentSpanId)?.children.delete(state.spanId);
    writeSpanRecord(record);
    return record;
  };

  const createHandle = (state: SpanState): SpanHandle => {
    const handle: SpanHandle = {
      traceId,
      spanId: state.spanId,
      parentSpanId: state.parentSpanId,
      name: state.name,
      setAttributes(attributes: Attributes): void {
        if (state.finished) {
          throw new ObservabilityError(
            "OBSERVABILITY_SPAN_ALREADY_FINISHED",
            `span ${JSON.stringify(state.name)} is already finished`,
            { signal: "span", name: state.name },
          );
        }
        const definition = spanDefinition(state.name);
        const extra = normalizeAttributes(attributes, {
          signal: "span",
          field: state.name,
          allowed: definition.attributes,
          envValues,
        });
        state.attributes = Object.freeze({ ...state.attributes, ...extra });
      },
      finish(attributes: Attributes = {}): SpanRecord {
        return finishSpan(state, attributes);
      },
    };
    return Object.freeze(handle);
  };

  const resolveParent = (
    name: string,
    definition: SpanDefinition,
    options: StartSpanOptions,
  ): SpanState | null => {
    let parent: SpanState | null;
    if (options.parent === undefined) {
      parent = stack.at(-1) ?? null;
    } else if (options.parent === null) {
      parent = null;
    } else {
      if (options.parent.traceId !== traceId) {
        throw new ObservabilityError(
          "OBSERVABILITY_SPAN_PARENT_INVALID",
          "the parent span belongs to another trace",
          { signal: "span", name },
        );
      }
      parent = openSpans.get(options.parent.spanId) ?? null;
      if (parent === null) {
        throw new ObservabilityError(
          "OBSERVABILITY_SPAN_PARENT_INVALID",
          `parent span ${JSON.stringify(options.parent.name)} is not open`,
          { signal: "span", name },
        );
      }
    }
    if (definition.parent === null) {
      if (parent !== null) {
        throw new ObservabilityError(
          "OBSERVABILITY_SPAN_PARENT_INVALID",
          `span ${JSON.stringify(name)} is a root and cannot start inside ${JSON.stringify(parent.name)}`,
          { signal: "span", name },
        );
      }
    } else if (parent === null || parent.name !== definition.parent) {
      throw new ObservabilityError(
        "OBSERVABILITY_SPAN_PARENT_INVALID",
        `span ${JSON.stringify(name)} requires an open parent ${JSON.stringify(definition.parent)}`,
        { signal: "span", name },
      );
    }
    return parent;
  };

  const span = (
    name: string,
    attributes: Attributes = {},
    options: StartSpanOptions = {},
  ): SpanHandle => {
    const definition = spanDefinition(name);
    if (options === null || typeof options !== "object" || Array.isArray(options)) {
      throw new ObservabilityError("OBSERVABILITY_INPUT_INVALID", "span options must be an object");
    }
    const parent = resolveParent(name, definition, options);
    const spanId = createIdentifier(randomHex, 8, SPAN_ID_PATTERN, "spanId");
    if (openSpans.has(spanId)) {
      throw new ObservabilityError("OBSERVABILITY_ID_INVALID", "duplicate span id", { field: "spanId" });
    }
    const normalized = normalizeAttributes(attributes, {
      signal: "span",
      field: name,
      allowed: definition.attributes,
      envValues,
    });
    const state: SpanState = {
      name,
      spanId,
      parentSpanId: parent === null ? null : parent.spanId,
      startMs: readClock(now),
      children: new Set<string>(),
      attributes: normalized,
      finished: false,
    };
    openSpans.set(spanId, state);
    stack.push(state);
    if (parent !== null) parent.children.add(spanId);
    return createHandle(state);
  };

  const log = (
    event: string,
    attributes: Attributes = {},
    context: LogContext = {},
  ): LogRecord | null => {
    const definition = LOG_EVENT_CATALOG[event];
    if (definition === undefined) {
      throw new ObservabilityError("OBSERVABILITY_EVENT_UNKNOWN", `unknown log event ${JSON.stringify(event)}`, {
        signal: "log",
        name: event,
      });
    }
    if (context === null || typeof context !== "object" || Array.isArray(context)) {
      throw new ObservabilityError("OBSERVABILITY_INPUT_INVALID", "log context must be an object");
    }
    const active = stack.at(-1);
    let spanHandle: SpanHandle | null;
    if (Object.hasOwn(context, "span")) {
      const requested = context["span"] ?? null;
      if (
        requested !== null &&
        (typeof requested !== "object" ||
          typeof requested.traceId !== "string" ||
          typeof requested.spanId !== "string" ||
          (requested.parentSpanId !== null && typeof requested.parentSpanId !== "string"))
      ) {
        throw new ObservabilityError(
          "OBSERVABILITY_INPUT_INVALID",
          "context.span must be a span handle or null",
        );
      }
      spanHandle = requested;
    } else {
      spanHandle = active === undefined ? null : createHandle(active);
    }
    const normalized = normalizeAttributes(attributes, {
      signal: "log",
      field: event,
      allowed: definition.attributes,
      envValues,
    });
    assertRequiredAttributes(normalized, definition.attributes, "log", event);
    if (LOG_LEVEL_RANK[definition.level] < threshold) return null;
    const record: LogRecord = Object.freeze({
      ts: isoTimestamp(readClock(now)),
      level: definition.level,
      event,
      component: definition.component,
      traceId: spanHandle === null ? null : spanHandle.traceId,
      spanId: spanHandle === null ? null : spanHandle.spanId,
      parentSpanId: spanHandle === null ? null : spanHandle.parentSpanId,
      attributes: normalized,
    });
    writeLogRecord(record);
    return record;
  };

  const recordMetric = (
    name: string,
    value: unknown,
    labels: Readonly<Record<string, string>>,
    expectedType: MetricType | null,
  ): MetricRecord => {
    const definition = METRIC_CATALOG[name];
    if (definition === undefined) {
      throw new ObservabilityError("OBSERVABILITY_METRIC_UNKNOWN", `unknown metric ${JSON.stringify(name)}`, {
        signal: "metric",
        name,
      });
    }
    if (expectedType !== null && definition.type !== expectedType) {
      throw new ObservabilityError(
        "OBSERVABILITY_METRIC_VALUE_INVALID",
        `${name} is a ${definition.type}, not a ${expectedType}`,
        { signal: "metric", name },
      );
    }
    const normalizedLabels = normalizeLabels(definition.labels, labels, envValues);
    const metricValue = assertMetricValue(definition.type, value, name);
    const record: MetricRecord = Object.freeze({
      name,
      type: definition.type,
      unit: definition.unit,
      labels: normalizedLabels,
      value: metricValue,
    });
    writeMetricRecord(record);
    return record;
  };

  const observability: Observability = {
    traceId,
    log,
    startSpan: span,
    count(name: string, labels: Readonly<Record<string, string>> = {}): MetricRecord {
      return recordMetric(name, 1, labels, "counter");
    },
    observe(
      name: string,
      value: number,
      labels: Readonly<Record<string, string>> = {},
    ): MetricRecord {
      return recordMetric(name, value, labels, "histogram");
    },
    gauge(name: string, value: number, labels: Readonly<Record<string, string>> = {}): MetricRecord {
      return recordMetric(name, value, labels, "gauge");
    },
    activeSpan(): SpanHandle | null {
      const state = stack.at(-1);
      return state === undefined ? null : createHandle(state);
    },
    flush(): void {
      for (const sink of sinks) {
        try {
          sink.flush?.();
        } catch {
          // A sink failure never fails the observed operation.
        }
      }
    },
  };
  return Object.freeze(observability);
}
