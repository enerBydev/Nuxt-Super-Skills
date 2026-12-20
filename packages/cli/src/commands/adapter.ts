/**
 * `adapter`: detect, plan, install and uninstall the host integration
 * surfaces (skills, instruction block and MCP configuration).
 *
 * Contract (docs/public/API.md §4.10):
 *
 * - `adapter detect [--host <name>] [--json]` inspects the user's host
 *   configuration without writing anything;
 * - `adapter plan <host> [--json]` prints every planned path with its exact
 *   unified diff and never writes;
 * - `adapter install <host> [--dry-run] [--force] [--skills-source <dir>] [--json]`
 *   merges the managed content atomically, idempotently and reversibly; an
 *   unmanaged collision is refused unless `--force` is explicit. The skills
 *   surface installs the canonical pack (router plus domains) when
 *   `--skills-source` is given or the product's canonical pack is available,
 *   and is only reported as skipped when neither exists;
 * - `adapter uninstall <host> [--json]` restores the recorded original bytes.
 *
 * The host may be given as the first positional after the subcommand or with
 * `--host`; both at once must agree. Every operation is offline and confined
 * to the host's declared user-level configuration and the adapter state below
 * the Nuxt Skills home.
 */
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ADAPTER_HOSTS,
  AdapterError,
  detectHosts,
  installAdapter,
  isAdapterHost,
  isCanonicalSkillsSource,
  planAdapterInstall,
  toPosixPath,
  uninstallAdapter,
  type AdapterCollision,
  type AdapterFilePlan,
  type AdapterHost,
  type AdapterPlan,
  type AdapterSkillsStatus,
  type HostDetection,
} from "@nuxt-skills/adapters";
import { isConfigError, resolveConfig } from "@nuxt-skills/core";
import { quoteForDisplay, type ParsedArgs } from "../args.js";
import { installedContentDirectory } from "./content-bundle.js";
import { IntegrityError, InternalError, NotFoundError, UsageError } from "../exit-codes.js";

/** Root of this CLI build: <repo>/packages/cli is four levels below it. */
const RUNTIME_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

/**
 * The canonical skills pack shipped with the product, or null. The repository
 * tree wins in a checkout (it is the reviewed source), then the skills carried
 * by the installed `@nuxt-skills/content` snapshot. A tree is only accepted
 * when it really is the canonical layout, so an unrelated directory named
 * `skills` is never installed.
 */
export function defaultSkillsSource(): string | null {
  const repository = join(RUNTIME_ROOT, "skills");
  if (isCanonicalSkillsSource(repository)) return repository;
  const content = installedContentDirectory();
  if (content !== null) {
    const bundled = join(content, "content", "skills");
    if (isCanonicalSkillsSource(bundled)) return bundled;
  }
  return null;
}

/** Adapter subcommands, in help order. */
export const ADAPTER_SUBCOMMANDS = ["detect", "plan", "install", "uninstall"] as const;

/** One adapter subcommand. */
export type AdapterSubcommand = (typeof ADAPTER_SUBCOMMANDS)[number];

/** Detection entry as serialized in the envelope. */
export interface AdapterHostDetection {
  readonly host: AdapterHost;
  readonly displayName: string;
  readonly level: string;
  readonly detected: boolean;
  readonly installed: boolean;
  readonly skillsDirectory: string | null;
  readonly instructionFile: string;
  readonly mcpFile: string;
  readonly mcpFormat: "json" | "toml";
  readonly evidence: readonly { readonly path: string; readonly kind: string }[];
}

/**
 * JSON payload of every adapter subcommand. Fields that do not apply are
 * `null` (or empty arrays) so the envelope shape is stable.
 */
export interface AdapterCommandData {
  readonly action: AdapterSubcommand;
  readonly host: AdapterHost | null;
  readonly operation: "install" | "uninstall" | null;
  readonly dryRun: boolean;
  readonly force: boolean;
  readonly stateDirectory: string | null;
  readonly requiresForce: boolean;
  readonly blocked: boolean;
  readonly upToDate: boolean;
  readonly skills: AdapterSkillsStatus | null;
  readonly files: readonly AdapterFilePlan[];
  readonly collisions: readonly AdapterCollision[];
  readonly hosts: readonly AdapterHostDetection[];
  readonly installed: boolean | null;
  readonly alreadyInstalled: boolean | null;
  readonly uninstalled: boolean | null;
}

/** Rendered outcome of an adapter subcommand. */
export interface AdapterOutcome {
  readonly data: AdapterCommandData;
  readonly human: string;
}

/** Options of `runAdapterCommand`; defaults come from the process. */
export interface AdapterCommandOptions {
  readonly toolVersion?: string;
  /** OS user home; defaults to `os.homedir()`. */
  readonly home?: string;
  /** XDG configuration home; defaults to `$XDG_CONFIG_HOME` when absolute. */
  readonly configHome?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
}

function parseSubcommand(parsed: ParsedArgs): AdapterSubcommand {
  const token = parsed.positionals[1];
  if (token === undefined) {
    throw new UsageError(
      "USAGE_ADAPTER_SUBCOMMAND_REQUIRED",
      `adapter requires a subcommand: ${ADAPTER_SUBCOMMANDS.join(", ")}`,
    );
  }
  if (!(ADAPTER_SUBCOMMANDS as readonly string[]).includes(token)) {
    throw new UsageError(
      "USAGE_ADAPTER_UNKNOWN_SUBCOMMAND",
      `unknown adapter subcommand: ${quoteForDisplay(token)}`,
    );
  }
  return token as AdapterSubcommand;
}

function parseHost(parsed: ParsedArgs, subcommand: AdapterSubcommand): AdapterHost | null {
  const positionals = parsed.positionals.slice(2);
  const option = parsed.options.host;
  if (positionals.length > 1) {
    throw new UsageError("USAGE_UNEXPECTED_ARGUMENT", "adapter accepts at most one host argument");
  }
  const positional = positionals[0] ?? null;
  if (positional !== null && option !== null && positional !== option) {
    throw new UsageError(
      "USAGE_ADAPTER_HOST_CONFLICT",
      `host given twice with different values: ${quoteForDisplay(positional)} and ${quoteForDisplay(option)}`,
    );
  }
  const host = option ?? positional;
  if (host === null) {
    if (subcommand === "detect") return null;
    throw new UsageError("USAGE_ADAPTER_HOST_REQUIRED", `adapter ${subcommand} requires a host`);
  }
  if (!isAdapterHost(host)) {
    throw new UsageError(
      "USAGE_ADAPTER_UNKNOWN_HOST",
      `unknown host ${quoteForDisplay(host)}; expected one of: ${ADAPTER_HOSTS.join(", ")}`,
    );
  }
  return host;
}

function validateOptions(parsed: ParsedArgs, subcommand: AdapterSubcommand): void {
  if (parsed.options.dryRun && subcommand !== "install") {
    throw new UsageError("USAGE_OPTION_NOT_ALLOWED", "--dry-run is only valid for: adapter install");
  }
  if (parsed.options.force && subcommand !== "install") {
    throw new UsageError("USAGE_OPTION_NOT_ALLOWED", "--force is only valid for: init, adapter install");
  }
  if (parsed.options.skillsSource !== null && subcommand !== "plan" && subcommand !== "install") {
    throw new UsageError("USAGE_OPTION_NOT_ALLOWED", "--skills-source is only valid for: adapter plan, adapter install");
  }
}

/** Explicit `--skills-source` (resolved from cwd) or the product default. */
function skillsSourceFor(parsed: ParsedArgs, options: AdapterCommandOptions): string | null {
  if (parsed.options.skillsSource !== null) {
    return resolve(options.cwd ?? process.cwd(), parsed.options.skillsSource);
  }
  return defaultSkillsSource();
}

interface ResolvedAdapterContext {
  readonly host: AdapterHost | null;
  readonly location: {
    readonly home: string;
    readonly configHome?: string;
    readonly env: Readonly<Record<string, string | undefined>>;
  };
  readonly nuxtHome: string;
  readonly toolVersion: string;
}

function resolveContext(
  parsed: ParsedArgs,
  subcommand: AdapterSubcommand,
  options: AdapterCommandOptions,
): ResolvedAdapterContext {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const configHome =
    options.configHome ??
    (typeof env["XDG_CONFIG_HOME"] === "string" && isAbsolute(env["XDG_CONFIG_HOME"])
      ? env["XDG_CONFIG_HOME"]
      : undefined);
  const overrides = parsed.options.home === null ? {} : { home: parsed.options.home };
  const config = resolveConfig({
    overrides,
    cwd: options.cwd ?? process.cwd(),
    env,
    homeDirectory: home,
  });
  return {
    host: parseHost(parsed, subcommand),
    location: configHome === undefined ? { home, env } : { home, configHome, env },
    nuxtHome: config.home,
    toolVersion: options.toolVersion ?? "0.0.0",
  };
}

function serializeDetection(detection: HostDetection): AdapterHostDetection {
  return Object.freeze({
    host: detection.host,
    displayName: detection.displayName,
    level: detection.level,
    detected: detection.detected,
    installed: detection.installed,
    skillsDirectory: detection.skillsDir === null ? null : toPosixPath(detection.skillsDir),
    instructionFile: toPosixPath(detection.instructionsFile),
    mcpFile: toPosixPath(detection.mcpFile),
    mcpFormat: detection.mcpFormat,
    evidence: Object.freeze(
      detection.evidence.map((entry) =>
        Object.freeze({ path: toPosixPath(entry.path), kind: entry.kind }),
      ),
    ),
  });
}

function planData(action: AdapterSubcommand, plan: AdapterPlan): AdapterCommandData {
  return Object.freeze({
    action,
    host: plan.host,
    operation: plan.operation,
    dryRun: plan.dryRun,
    force: plan.force,
    stateDirectory: plan.stateDirectory,
    requiresForce: plan.requiresForce,
    blocked: plan.blocked,
    upToDate: plan.upToDate,
    skills: plan.skills,
    files: plan.files,
    collisions: plan.collisions,
    hosts: Object.freeze([] as AdapterHostDetection[]),
    installed: null,
    alreadyInstalled: null,
    uninstalled: null,
  });
}

function renderDetection(detections: readonly AdapterHostDetection[]): string {
  if (detections.length === 0) return "no hosts detected\n";
  return detections
    .map((detection) => {
      const state = detection.detected ? "detected" : "not detected";
      const level = detection.detected ? detection.level : `${detection.level} when installed`;
      const installed = detection.installed ? ", nuxt-skills installed" : "";
      return `${detection.host}: ${state} (${level}${installed})`;
    })
    .join("\n") + "\n";
}

function renderPlan(data: AdapterCommandData): string {
  const lines: string[] = [];
  const title =
    data.action === "uninstall"
      ? `uninstall plan for ${data.host ?? "?"}`
      : data.action === "install" && data.dryRun
        ? `install plan for ${data.host ?? "?"} (dry run)`
        : data.action === "install"
          ? `install for ${data.host ?? "?"}`
          : `plan for ${data.host ?? "?"}`;
  lines.push(title);
  for (const file of data.files) {
    lines.push(`  ${file.action.padEnd(9)} ${file.role.padEnd(12)} ${file.path}`);
    if (file.diff !== "") {
      for (const line of file.diff.replace(/\n$/, "").split("\n")) lines.push(`    ${line}`);
    }
  }
  for (const collision of data.collisions) {
    lines.push(`  collision ${collision.kind}${collision.forceable ? " (forceable)" : ""}: ${collision.path}`);
    lines.push(`    ${collision.detail}`);
  }
  if (data.requiresForce) lines.push("  rerun with --force to replace the conflicting content");
  if (data.upToDate) lines.push("  already up to date");
  if (data.installed === true) lines.push("  installed");
  if (data.alreadyInstalled === true) lines.push("  already installed");
  if (data.uninstalled === true) lines.push("  uninstalled");
  return lines.join("\n") + "\n";
}

function adapterErrorFor(error: unknown): unknown {
  if (error instanceof AdapterError) {
    switch (error.code) {
      case "ADAPTER_UNMANAGED_COLLISION":
        return new UsageError(error.code, error.message);
      case "ADAPTER_NOT_INSTALLED":
        return new NotFoundError(error.code, error.message);
      case "ADAPTER_UNSAFE_PATH":
      case "ADAPTER_SYMLINK_NOT_ALLOWED":
      case "ADAPTER_NOT_REGULAR_FILE":
      case "ADAPTER_FILE_TOO_LARGE":
      case "ADAPTER_FILE_NOT_UTF8":
      case "ADAPTER_STATE_INVALID":
      case "ADAPTER_INSTALL_DRIFTED":
      case "ADAPTER_UNINSTALL_DRIFTED":
        return new IntegrityError(error.code, error.message);
      case "ADAPTER_SKILL_SOURCE_INVALID":
        return new UsageError(error.code, error.message);
      case "ADAPTER_WRITE_FAILED":
      case "ADAPTER_ROLLBACK_FAILED":
        return new InternalError(error.code, error.message);
    }
  }
  if (isConfigError(error)) return new UsageError(error.code, error.message);
  return error;
}

function run(parsed: ParsedArgs, options: AdapterCommandOptions): AdapterOutcome {
  const subcommand = parseSubcommand(parsed);
  validateOptions(parsed, subcommand);
  const context = resolveContext(parsed, subcommand, options);

  if (subcommand === "detect") {
    const detections = detectHosts(context.location).filter(
      (detection) => context.host === null || detection.host === context.host,
    );
    const data: AdapterCommandData = Object.freeze({
      action: "detect",
      host: context.host,
      operation: null,
      dryRun: false,
      force: false,
      stateDirectory: null,
      requiresForce: false,
      blocked: false,
      upToDate: false,
      skills: null,
      files: Object.freeze([] as AdapterFilePlan[]),
      collisions: Object.freeze([] as AdapterCollision[]),
      hosts: Object.freeze(detections.map(serializeDetection)),
      installed: null,
      alreadyInstalled: null,
      uninstalled: null,
    });
    return Object.freeze({ data, human: renderDetection(data.hosts) });
  }

  const host = context.host as AdapterHost;
  const common = {
    host,
    location: context.location,
    nuxtHome: context.nuxtHome,
    toolVersion: context.toolVersion,
    force: parsed.options.force,
  };
  const skillsSource =
    subcommand === "plan" || subcommand === "install" ? skillsSourceFor(parsed, options) : null;
  const installOptions = skillsSource === null ? common : { ...common, skillsSource };
  if (subcommand === "plan") {
    const plan = planAdapterInstall(installOptions);
    const data = planData("plan", plan);
    return Object.freeze({ data, human: renderPlan(data) });
  }
  if (subcommand === "install") {
    const result = installAdapter({ ...installOptions, dryRun: parsed.options.dryRun });
    const data: AdapterCommandData = Object.freeze({
      ...planData("install", result.plan),
      installed: result.installed,
      alreadyInstalled: result.alreadyInstalled,
    });
    return Object.freeze({ data, human: renderPlan(data) });
  }
  const result = uninstallAdapter(common);
  const data: AdapterCommandData = Object.freeze({
    ...planData("uninstall", result.plan),
    uninstalled: result.uninstalled,
  });
  return Object.freeze({ data, human: renderPlan(data) });
}

/**
 * Run one `adapter` invocation. Filesystem and state failures are mapped to
 * the documented CLI error classes.
 */
export function runAdapterCommand(
  parsed: ParsedArgs,
  options: AdapterCommandOptions = {},
): AdapterOutcome {
  try {
    return run(parsed, options);
  } catch (error) {
    throw adapterErrorFor(error);
  }
}
