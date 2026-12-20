/**
 * Typed capability matrix for the four host adapters.
 *
 * One record per host states exactly which integration surfaces it exposes,
 * where each surface lives relative to the user's home or configuration
 * home, and which capability level (HARNESSES.md §4) has actual evidence.
 * The matrix is the single source of host paths and formats: detection,
 * planning, merging and the CLI all read it instead of hard-coding a path.
 *
 * Paths are declarations, not promises: a host that moves its configuration
 * breaks the adapter, which is why every entry carries a `note` and a level
 * that is never raised without reproducible evidence.
 */
import { basename, dirname, isAbsolute, join, normalize, relative } from "node:path";

/** Hosts with an adapter module, in matrix order. */
export const ADAPTER_HOSTS = ["opencode", "claude-code", "codex", "gemini-cli"] as const;

/** A supported host identifier. */
export type AdapterHost = (typeof ADAPTER_HOSTS)[number];

/** Integration surfaces an adapter can manage. */
export const ADAPTER_SURFACES = ["skills", "instructions", "mcp"] as const;

/** One integration surface. */
export type AdapterSurface = (typeof ADAPTER_SURFACES)[number];

/** Capability levels from HARNESSES.md §4, weakest first. */
export const CAPABILITY_LEVELS = ["L0", "L1", "L2", "L3"] as const;

/** A capability level. */
export type CapabilityLevel = (typeof CAPABILITY_LEVELS)[number];

/** What each level means; copied from HARNESSES.md §4. */
export const CAPABILITY_LEVEL_MEANINGS: Readonly<Record<CapabilityLevel, string>> = Object.freeze({
  L0: "Documented only: design note, no claim of support",
  L1: "Skills installed: adapter test in a fixture home",
  L2: "MCP registered and reachable: MCP client test against the host config",
  L3: "End-to-end verified: real host run with a recorded transcript and version",
});

/** MCP configuration formats used by the hosts. */
export const MCP_CONFIG_FORMATS = ["json", "toml"] as const;

/** A host MCP configuration format. */
export type McpConfigFormat = (typeof MCP_CONFIG_FORMATS)[number];

/** Base directory a host path is resolved against. */
export type HostPathBase = "home" | "configHome";

/** One declared host path, relative to a base directory. */
export interface HostPathSpec {
  readonly base: HostPathBase;
  /** POSIX-style relative path below the base. */
  readonly path: string;
}

/** The user directories a host path can be resolved against. */
export interface HostLocation {
  /** Absolute user home directory. */
  readonly home: string;
  /** Absolute XDG configuration home; defaults to `<home>/.config`. */
  readonly configHome?: string;
  /**
   * Host configuration environment, read exactly like the host reads it.
   * Only the variables declared in `HOST_ENV_OVERRIDES` are ever inspected;
   * an empty value is treated as unset. The adapters never read
   * `process.env` themselves, so a caller decides which environment applies.
   */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** Declared skills surface of a host. */
export interface SkillCapability {
  readonly supported: boolean;
  /** Skills directory, or `null` when the host has no verified skills surface. */
  readonly path: HostPathSpec | null;
  readonly note: string;
}

/** Declared instruction surface of a host. */
export interface InstructionCapability {
  readonly path: HostPathSpec;
  readonly format: "markdown";
  readonly note: string;
}

/** Declared MCP configuration surface of a host. */
export interface McpCapability {
  readonly path: HostPathSpec;
  readonly format: McpConfigFormat;
  /** Member path of this server's entry inside the configuration document. */
  readonly keyPath: readonly string[];
  /**
   * Other documents the host loads for the same surface. A managed entry found
   * there is never duplicated into the primary document, and a different one
   * is reported as a collision.
   */
  readonly alternatePaths?: readonly HostPathSpec[];
  /** Deprecated member path the host still accepts; an entry there is a collision. */
  readonly legacyKeyPath?: readonly string[];
  readonly note: string;
}

/** Everything the adapter knows about one host. */
export interface HostCapability {
  readonly host: AdapterHost;
  readonly displayName: string;
  /** Highest level with recorded evidence; never a promise. */
  readonly level: CapabilityLevel;
  readonly skills: SkillCapability;
  readonly instructions: InstructionCapability;
  readonly mcp: McpCapability;
  /** Surfaces the adapter manages for this host, in installation order. */
  readonly supports: readonly AdapterSurface[];
  /** Paths whose presence suggests the host is installed. */
  readonly detectionPaths: readonly HostPathSpec[];
}

const HOME = (path: string): HostPathSpec => Object.freeze({ base: "home", path });
const CONFIG = (path: string): HostPathSpec => Object.freeze({ base: "configHome", path });

const OPENCODE = "opencode";
const CLAUDE_CODE = "claude-code";
const CODEX = "codex";
const GEMINI_CLI = "gemini-cli";

/**
 * The matrix. Levels stay low and are backed by HOST_VERIFICATION in
 * verification.ts: OpenCode, Codex CLI and Gemini CLI are L1 (fixture-home
 * install of the instruction block, MCP entry and skills) and Claude Code is
 * L2 (the real host loaded the installed MCP entry and completed initialize +
 * tools/list). No host is above L2.
 */
export const HOST_CAPABILITIES: Readonly<Record<AdapterHost, HostCapability>> = Object.freeze({
  [OPENCODE]: Object.freeze({
    host: OPENCODE,
    displayName: "OpenCode",
    level: "L1",
    skills: Object.freeze({
      supported: true,
      path: CONFIG("opencode/skills"),
      note: "Agent Skills directory: one directory per skill with a SKILL.md.",
    }),
    instructions: Object.freeze({
      path: CONFIG("opencode/AGENTS.md"),
      format: "markdown" as const,
      note: "Global instruction file; a project AGENTS.md is never touched.",
    }),
    mcp: Object.freeze({
      path: CONFIG("opencode/opencode.json"),
      format: "json" as const,
      keyPath: Object.freeze(["mcp", "servers", "nuxt-skills"]),
      alternatePaths: Object.freeze([CONFIG("opencode/opencode.jsonc")]),
      legacyKeyPath: Object.freeze(["mcp", "nuxt-skills"]),
      note: "OpenCode V2: a local stdio server under mcp.servers; it connects unless disabled is true.",
    }),
    supports: Object.freeze(["skills", "instructions", "mcp"] as const),
    detectionPaths: Object.freeze([CONFIG("opencode")]),
  }),
  [CLAUDE_CODE]: Object.freeze({
    host: CLAUDE_CODE,
    displayName: "Claude Code",
    level: "L2",
    skills: Object.freeze({
      supported: true,
      path: HOME(".claude/skills"),
      note: "Agent Skills directory: one directory per skill with a SKILL.md.",
    }),
    instructions: Object.freeze({
      path: HOME(".claude/CLAUDE.md"),
      format: "markdown" as const,
      note: "Global instruction file; a project CLAUDE.md is never touched.",
    }),
    mcp: Object.freeze({
      path: HOME(".claude.json"),
      format: "json" as const,
      keyPath: Object.freeze(["mcpServers", "nuxt-skills"]),
      note: "User-scope MCP servers in the Claude configuration document.",
    }),
    supports: Object.freeze(["skills", "instructions", "mcp"] as const),
    detectionPaths: Object.freeze([HOME(".claude"), HOME(".claude.json")]),
  }),
  [CODEX]: Object.freeze({
    host: CODEX,
    displayName: "Codex CLI",
    level: "L1",
    skills: Object.freeze({
      supported: true,
      path: HOME(".codex/skills"),
      note: "Agent Skills directory under CODEX_HOME (openai/codex docs/skills.md): one directory per skill with a SKILL.md; ~/.agents/skills is also read.",
    }),
    instructions: Object.freeze({
      path: HOME(".codex/AGENTS.md"),
      format: "markdown" as const,
      note: "Global instruction file; a project AGENTS.md is never touched.",
    }),
    mcp: Object.freeze({
      path: HOME(".codex/config.toml"),
      format: "toml" as const,
      keyPath: Object.freeze(["mcp_servers", "nuxt-skills"]),
      note: "MCP server table in the Codex TOML configuration.",
    }),
    supports: Object.freeze(["skills", "instructions", "mcp"] as const),
    detectionPaths: Object.freeze([HOME(".codex")]),
  }),
  [GEMINI_CLI]: Object.freeze({
    host: GEMINI_CLI,
    displayName: "Gemini CLI",
    level: "L1",
    skills: Object.freeze({
      supported: true,
      path: HOME(".gemini/skills"),
      note: "Agent Skills directory (gemini-cli docs/cli/skills.md): one directory per skill with a SKILL.md; the ~/.agents/skills alias takes precedence over it.",
    }),
    instructions: Object.freeze({
      path: HOME(".gemini/GEMINI.md"),
      format: "markdown" as const,
      note: "Global instruction file; a project GEMINI.md is never touched.",
    }),
    mcp: Object.freeze({
      path: HOME(".gemini/settings.json"),
      format: "json" as const,
      keyPath: Object.freeze(["mcpServers", "nuxt-skills"]),
      note: "MCP servers object in the Gemini CLI settings document.",
    }),
    supports: Object.freeze(["skills", "instructions", "mcp"] as const),
    detectionPaths: Object.freeze([HOME(".gemini")]),
  }),
});

/** True when `value` is one of the supported host identifiers. */
export function isAdapterHost(value: unknown): value is AdapterHost {
  return typeof value === "string" && (ADAPTER_HOSTS as readonly string[]).includes(value);
}

/** True when `value` is one of the integration surfaces. */
export function isAdapterSurface(value: unknown): value is AdapterSurface {
  return typeof value === "string" && (ADAPTER_SURFACES as readonly string[]).includes(value);
}

/** The capability record of one host. */
export function capabilityFor(host: AdapterHost): HostCapability {
  return HOST_CAPABILITIES[host];
}

/** The matrix in declaration order (a fresh frozen array). */
export function capabilitiesMatrix(): readonly HostCapability[] {
  return Object.freeze(ADAPTER_HOSTS.map((host) => HOST_CAPABILITIES[host]));
}

/** Resolve a declared path against a host location. */
export function resolveHostPath(location: HostLocation, spec: HostPathSpec): string {
  const base =
    spec.base === "home" ? location.home : (location.configHome ?? join(location.home, ".config"));
  return join(base, spec.path);
}

/* ------------------------------------------------------------------ */
/* Host environment overrides                                          */
/* ------------------------------------------------------------------ */

/** What a host environment variable names. */
export type HostEnvTarget = "hostDirectory" | "homeRoot" | "mcpFile";

/** One documented host environment variable. */
export interface HostEnvOverride {
  readonly variable: string;
  readonly target: HostEnvTarget;
  /**
   * Ordering among variables that select the same target: the highest set
   * and valid variable wins and the others are reported as superseded.
   */
  readonly precedence: number;
  /** Directory name appended to a `homeRoot` value (the host's own name). */
  readonly append?: string;
  /** Upstream behavior in one sentence, with the source that documents it. */
  readonly note: string;
}

/**
 * Every host environment variable the adapters honour. The host reads these
 * itself, so ignoring one would write configuration where the host never
 * looks. Values are always taken literally: a leading `~` is not expanded
 * (Claude Code warns about the same thing), and a value that is not an
 * absolute path is reported instead of guessed.
 */
export const HOST_ENV_OVERRIDES: Readonly<Record<AdapterHost, readonly HostEnvOverride[]>> =
  Object.freeze({
    opencode: Object.freeze([
      Object.freeze({
        variable: "OPENCODE_CONFIG",
        target: "mcpFile" as const,
        precedence: 1,
        note: "Explicit config document loaded after the global config; the MCP entry is managed there.",
      }),
      Object.freeze({
        variable: "OPENCODE_CONFIG_DIR",
        target: "hostDirectory" as const,
        precedence: 1,
        note: "Relocates the global config directory (skills, AGENTS.md and opencode.json).",
      }),
    ]),
    "claude-code": Object.freeze([
      Object.freeze({
        variable: "CLAUDE_CONFIG_DIR",
        target: "hostDirectory" as const,
        precedence: 1,
        note: "Replaces ~/.claude for instructions, skills and settings; .claude.json moves there too (verified with claude 2.1.337).",
      }),
    ]),
    codex: Object.freeze([
      Object.freeze({
        variable: "CODEX_HOME",
        target: "hostDirectory" as const,
        precedence: 1,
        note: "Root of the Codex user state: config.toml, AGENTS.md and skills live below it.",
      }),
    ]),
    "gemini-cli": Object.freeze([
      Object.freeze({
        variable: "GEMINI_CLI_HOME",
        target: "homeRoot" as const,
        precedence: 2,
        append: ".gemini",
        note: "Replaces the home directory used to locate .gemini (gemini-cli packages/core/src/utils/paths.ts).",
      }),
      Object.freeze({
        variable: "GEMINI_CONFIG_DIR",
        target: "hostDirectory" as const,
        precedence: 1,
        note: "Names the config directory directly (older gemini-cli releases); GEMINI_CLI_HOME wins.",
      }),
    ]),
  });

/** A host environment variable that was honoured. */
export interface HostEnvApplication {
  readonly variable: string;
  /** Raw value as the caller supplied it. */
  readonly value: string;
  /** Absolute path it selected. */
  readonly path: string;
  /**
   * Directory the variable itself names: the raw directory for a host
   * directory, the home root before the host directory is appended, and the
   * parent directory of an explicit MCP document. Writes are anchored here.
   */
  readonly root: string;
  readonly target: HostEnvTarget;
}

/** A host environment variable that was set but not honoured. */
export interface HostEnvIgnored {
  readonly variable: string;
  readonly value: string;
  readonly reason: string;
}

/** Effective host roots after applying the documented environment. */
export interface ResolvedHostEnvironment {
  readonly home: string;
  readonly configHome: string;
  /** Host configuration directory selected by an override, or null. */
  readonly hostDirectory: string | null;
  /** Explicit MCP document selected by an override, or null. */
  readonly mcpFile: string | null;
  readonly applied: readonly HostEnvApplication[];
  readonly ignored: readonly HostEnvIgnored[];
}

/** Prefix of the reason recorded for a variable a higher one superseded. */
export const HOST_ENV_SUPERSEDED = "superseded by ";

function isSafeAbsoluteEnvPath(value: string): boolean {
  if (!isAbsolute(value)) return false;
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

/**
 * Resolve the host environment overrides of one host. Only the variables
 * declared in `HOST_ENV_OVERRIDES` are read; empty values count as unset.
 * A set but unusable value is recorded in `ignored` (never silently
 * replaced): `install` and `uninstall` refuse to run on it while detection
 * keeps reporting the paths it can resolve.
 */
export function resolveHostEnvironment(
  host: AdapterHost,
  location: HostLocation,
): ResolvedHostEnvironment {
  const env = location.env ?? {};
  const applied: HostEnvApplication[] = [];
  const ignored: HostEnvIgnored[] = [];
  const winners = new Map<HostEnvTarget, string>();
  let hostDirectory: string | null = null;
  let mcpFile: string | null = null;
  const overrides = [...HOST_ENV_OVERRIDES[host]].sort(
    (left, right) => right.precedence - left.precedence,
  );
  for (const override of overrides) {
    const raw = env[override.variable];
    if (typeof raw !== "string" || raw === "") continue;
    // A home root and an explicit host directory select the same slot.
    const slot: HostEnvTarget = override.target === "homeRoot" ? "hostDirectory" : override.target;
    const winner = winners.get(slot);
    if (winner !== undefined) {
      ignored.push(
        Object.freeze({
          variable: override.variable,
          value: raw,
          reason: `${HOST_ENV_SUPERSEDED}${winner}`,
        }),
      );
      continue;
    }
    if (!isSafeAbsoluteEnvPath(raw)) {
      ignored.push(
        Object.freeze({
          variable: override.variable,
          value: raw,
          reason: "is not an absolute path; a leading ~ is not expanded",
        }),
      );
      continue;
    }
    const path = override.append === undefined ? normalize(raw) : join(normalize(raw), override.append);
    winners.set(slot, override.variable);
    if (slot === "hostDirectory") hostDirectory = path;
    else mcpFile = path;
    const root =
      override.target === "homeRoot"
        ? normalize(raw)
        : override.target === "mcpFile"
          ? dirname(path)
          : path;
    applied.push(
      Object.freeze({ variable: override.variable, value: raw, path, root, target: override.target }),
    );
  }
  const byVariable = (left: { variable: string }, right: { variable: string }): number =>
    left.variable < right.variable ? -1 : left.variable > right.variable ? 1 : 0;
  applied.sort(byVariable);
  ignored.sort(byVariable);
  return Object.freeze({
    home: location.home,
    configHome: location.configHome ?? join(location.home, ".config"),
    hostDirectory,
    mcpFile,
    applied: Object.freeze(applied),
    ignored: Object.freeze(ignored),
  });
}

/** Resolved absolute paths of one host installation. */
export interface HostPaths {
  readonly host: AdapterHost;
  /** Directory that owns the instruction file. */
  readonly root: string;
  readonly skillsDir: string | null;
  readonly instructionsFile: string;
  readonly mcpFile: string;
  /** Other documents the host also loads for the MCP surface. */
  readonly mcpAlternates: readonly string[];
  readonly detectionPaths: readonly string[];
  /** Environment overrides that shaped these paths. */
  readonly environment: ResolvedHostEnvironment;
}

/**
 * Resolve every declared surface of a host, applying the documented host
 * environment overrides. The matrix stays the source of the default paths:
 * an override only relocates the host's own directory (or names the MCP
 * document), and every surface that lived below the default directory keeps
 * its relative position below the relocated one.
 */
export function resolveHostPaths(host: AdapterHost, location: HostLocation): HostPaths {
  const capability = capabilityFor(host);
  const environment = resolveHostEnvironment(host, location);
  const defaults: HostLocation = { home: environment.home, configHome: environment.configHome };
  const instructions = resolveHostPath(defaults, capability.instructions.path);
  const defaultRoot = dirname(instructions);
  const directory = environment.hostDirectory;
  const relocate = (target: string): string => {
    if (directory === null) return target;
    const relativePath = relative(defaultRoot, target);
    if (relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath))) {
      return join(directory, relativePath);
    }
    // A surface outside the host directory (Claude Code keeps .claude.json at
    // the home root) moves to the same file name below the relocated one.
    return join(directory, basename(target));
  };
  const instructionsFile = relocate(instructions);
  const skillsDir =
    capability.skills.path === null
      ? null
      : relocate(resolveHostPath(defaults, capability.skills.path));
  const defaultMcp = relocate(resolveHostPath(defaults, capability.mcp.path));
  const mcpFile = environment.mcpFile ?? defaultMcp;
  const alternates = new Set<string>();
  for (const spec of capability.mcp.alternatePaths ?? []) {
    const path = relocate(resolveHostPath(defaults, spec));
    if (path !== mcpFile) alternates.add(path);
  }
  if (environment.mcpFile !== null && defaultMcp !== mcpFile) alternates.add(defaultMcp);
  return Object.freeze({
    host,
    root: dirname(instructionsFile),
    skillsDir,
    instructionsFile,
    mcpFile,
    mcpAlternates: Object.freeze([...alternates].sort()),
    detectionPaths: Object.freeze(
      capability.detectionPaths.map((spec) => relocate(resolveHostPath(defaults, spec))),
    ),
    environment,
  });
}

/** One host's executable adapter: its matrix record, paths and MCP entry. */
export interface HostAdapter {
  readonly capability: HostCapability;
  /** Stable MCP server name written into the host configuration. */
  readonly mcpServerName: string;
  /** JSON entry for JSON hosts, or `null` for TOML hosts. */
  readonly mcpServerJson: unknown;
  /** TOML table body for TOML hosts (without the header), or `null`. */
  readonly mcpServerToml: readonly string[] | null;
  /** Resolve the host's absolute paths for a user location. */
  resolvePaths(location: HostLocation): HostPaths;
}

/** Input of {@link createHostAdapter}. */
export interface HostAdapterInput {
  readonly capability: HostCapability;
  readonly mcpServerName: string;
  readonly mcpServerJson: unknown;
  readonly mcpServerToml: readonly string[] | null;
}

/** Build a frozen host adapter from its declaration. */
export function createHostAdapter(input: HostAdapterInput): HostAdapter {
  const capability = input.capability;
  return Object.freeze({
    capability,
    mcpServerName: input.mcpServerName,
    mcpServerJson: input.mcpServerJson,
    mcpServerToml:
      input.mcpServerToml === null ? null : Object.freeze([...input.mcpServerToml]),
    resolvePaths: (location: HostLocation) => resolveHostPaths(capability.host, location),
  });
}
