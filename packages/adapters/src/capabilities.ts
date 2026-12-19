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
import { dirname, join } from "node:path";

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
 * verification.ts: OpenCode is L1 (fixture-home install), Claude Code is L2
 * (the real host loaded the installed MCP entry and completed initialize +
 * tools/list), and Codex CLI and Gemini CLI stay L0 because their skills
 * surface is unverified and no host MCP client was exercised.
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
      keyPath: Object.freeze(["mcp", "nuxt-skills"]),
      note: "Local stdio server under the mcp object: type local, command array, enabled.",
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
    level: "L0",
    skills: Object.freeze({
      supported: false,
      path: null,
      note: "No Agent Skills directory is verified; skills are delivered through the instruction block.",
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
    supports: Object.freeze(["instructions", "mcp"] as const),
    detectionPaths: Object.freeze([HOME(".codex")]),
  }),
  [GEMINI_CLI]: Object.freeze({
    host: GEMINI_CLI,
    displayName: "Gemini CLI",
    level: "L0",
    skills: Object.freeze({
      supported: false,
      path: null,
      note: "Gemini CLI extensions are not the Agent Skills directory format; skills are delivered through the instruction block.",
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
    supports: Object.freeze(["instructions", "mcp"] as const),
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

/** Resolved absolute paths of one host installation. */
export interface HostPaths {
  readonly host: AdapterHost;
  /** Directory that owns the instruction file. */
  readonly root: string;
  readonly skillsDir: string | null;
  readonly instructionsFile: string;
  readonly mcpFile: string;
  readonly detectionPaths: readonly string[];
}

/** Resolve every declared surface of a host. */
export function resolveHostPaths(host: AdapterHost, location: HostLocation): HostPaths {
  const capability = capabilityFor(host);
  const instructionsFile = resolveHostPath(location, capability.instructions.path);
  const skillsDir =
    capability.skills.path === null ? null : resolveHostPath(location, capability.skills.path);
  return Object.freeze({
    host,
    root: dirname(instructionsFile),
    skillsDir,
    instructionsFile,
    mcpFile: resolveHostPath(location, capability.mcp.path),
    detectionPaths: Object.freeze(
      capability.detectionPaths.map((spec) => resolveHostPath(location, spec)),
    ),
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
