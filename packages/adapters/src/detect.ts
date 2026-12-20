/**
 * Read-only host detection and filesystem inspection.
 *
 * Detection never writes: it stats declared paths with `lstat`, reads at most
 * a bounded amount of regular files without following a final symlink, and
 * reports evidence. The same bounded reader and the component walk are reused
 * by the installer so a path that detection refuses is never written.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import {
  ADAPTER_HOSTS,
  capabilityFor,
  type AdapterHost,
  type HostAdapter,
  type HostLocation,
} from "./capabilities.js";
import { claudeCode } from "./hosts/claude-code.js";
import { codex } from "./hosts/codex.js";
import { geminiCli } from "./hosts/gemini-cli.js";
import { opencode } from "./hosts/opencode.js";
import {
  hasManagedInstructionBlock,
  jsonEqual,
  parseJsonc,
  tomlMcpEntryMatches,
} from "./merge.js";

/** Every host adapter, keyed by host. */
export const HOST_ADAPTERS: Readonly<Record<AdapterHost, HostAdapter>> = Object.freeze({
  opencode,
  "claude-code": claudeCode,
  codex,
  "gemini-cli": geminiCli,
});

/** The adapter of one host. */
export function hostAdapterFor(host: AdapterHost): HostAdapter {
  return HOST_ADAPTERS[host];
}

/** Default read bound for host configuration and instruction files. */
export const MAX_HOST_FILE_BYTES = 8 * 1024 * 1024;

/** What an inspected path currently is. */
export type PathKind = "missing" | "file" | "directory" | "symlink" | "other";

/** Classify one path without following a symbolic link. */
export function pathKind(path: string): PathKind {
  try {
    const stats = lstatSync(path);
    if (stats.isSymbolicLink()) return "symlink";
    if (stats.isFile()) return "file";
    if (stats.isDirectory()) return "directory";
    return "other";
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? (error as { readonly code?: unknown }).code
        : null;
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    return "other";
  }
}

/**
 * First symbolic-link component of `target` below `anchor`, or `null` when the
 * path is lexically confined and every existing component is a real
 * file/directory. Missing components are fine (install creates them). `anchor`
 * itself is trusted; callers pass an already resolved user directory.
 */
export function firstSymlinkComponent(anchor: string, target: string): string | null {
  const path = relative(anchor, target);
  if (path === "") return null;
  if (path.startsWith("..") || isAbsolute(path)) return anchor;
  let current = anchor;
  for (const segment of path.split(sep)) {
    current = join(current, segment);
    const kind = pathKind(current);
    if (kind === "missing") return null;
    if (kind === "symlink") return current;
  }
  return null;
}

/** True when `target` is lexically inside `root` (or equal to it). */
export function isWithin(root: string, target: string): boolean {
  const path = relative(root, target);
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}

/** Outcome of a bounded, no-follow text read. */
export type InspectResult =
  | { readonly ok: true; readonly text: string; readonly mode: number; readonly bytes: number }
  | {
      readonly ok: false;
      readonly reason: "missing" | "symlink" | "not-regular" | "too-large" | "not-utf8" | "unreadable";
    };

/**
 * Read a regular text file without following a final symlink and without
 * blocking on special files. The size is checked before and after the read.
 */
export function inspectRegularTextFile(path: string, maxBytes = MAX_HOST_FILE_BYTES): InspectResult {
  const kind = pathKind(path);
  if (kind === "missing") return Object.freeze({ ok: false, reason: "missing" });
  if (kind === "symlink") return Object.freeze({ ok: false, reason: "symlink" });
  if (kind !== "file") return Object.freeze({ ok: false, reason: "not-regular" });
  let descriptor = -1;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = fstatSync(descriptor);
    if (!stats.isFile()) return Object.freeze({ ok: false, reason: "not-regular" });
    if (stats.size > maxBytes) return Object.freeze({ ok: false, reason: "too-large" });
    const buffer = Buffer.alloc(maxBytes + 1);
    let total = 0;
    for (;;) {
      const read = readSync(descriptor, buffer, total, buffer.length - total, null);
      if (read === 0) break;
      total += read;
      if (total > maxBytes) return Object.freeze({ ok: false, reason: "too-large" });
    }
    const bytes = buffer.subarray(0, total);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      return Object.freeze({ ok: false, reason: "not-utf8" });
    }
    if (text.includes("\u0000")) return Object.freeze({ ok: false, reason: "not-utf8" });
    return Object.freeze({ ok: true, text, mode: stats.mode & 0o777, bytes: total });
  } catch {
    return Object.freeze({ ok: false, reason: "unreadable" });
  } finally {
    if (descriptor >= 0) closeSync(descriptor);
  }
}

/** One inspected path in a detection report. */
export interface DetectionEvidence {
  readonly path: string;
  readonly kind: PathKind;
}

/** Detection report of one host. */
export interface HostDetection {
  readonly host: AdapterHost;
  readonly displayName: string;
  readonly level: string;
  readonly detected: boolean;
  /** True when managed content from this tool is already present. */
  readonly installed: boolean;
  readonly skillsDir: string | null;
  readonly instructionsFile: string;
  readonly mcpFile: string;
  readonly mcpFormat: "json" | "toml";
  readonly evidence: readonly DetectionEvidence[];
}

function jsonMcpEntryMatches(host: HostAdapter, text: string): boolean {
  try {
    let cursor: unknown = parseJsonc(text).value;
    for (const key of host.capability.mcp.keyPath) {
      if (typeof cursor !== "object" || cursor === null || Array.isArray(cursor)) return false;
      cursor = (cursor as Record<string, unknown>)[key];
    }
    return jsonEqual(cursor, host.mcpServerJson);
  } catch {
    return false;
  }
}

/**
 * True only for content this tool manages: a valid managed instruction block
 * (marker structure, body hash and host) or the exact declared MCP entry. A
 * skills directory, a lookalike marker or a same-named foreign MCP server is
 * never evidence of an install.
 */
function installedContent(host: HostAdapter, paths: ReturnType<HostAdapter["resolvePaths"]>): boolean {
  const instructions = inspectRegularTextFile(paths.instructionsFile);
  if (instructions.ok && hasManagedInstructionBlock(instructions.text, host.capability.host)) {
    return true;
  }
  const mcp = inspectRegularTextFile(paths.mcpFile);
  if (mcp.ok) {
    if (host.capability.mcp.format === "toml") {
      if (
        host.mcpServerToml !== null &&
        tomlMcpEntryMatches(mcp.text, host.capability.mcp.keyPath, host.mcpServerToml)
      ) {
        return true;
      }
    } else if (jsonMcpEntryMatches(host, mcp.text)) {
      return true;
    }
  }
  // The host loads these documents too: the same managed entry there is an
  // install even when the primary document has none.
  if (host.capability.mcp.format !== "json") return false;
  return paths.mcpAlternates.some((alternate) => {
    const text = inspectRegularTextFile(alternate);
    return text.ok && jsonMcpEntryMatches(host, text.text);
  });
}

/** Detect one host from a user location. Never writes. */
export function detectHost(host: AdapterHost, location: HostLocation): HostDetection {
  const adapter = hostAdapterFor(host);
  const capability = capabilityFor(host);
  const paths = adapter.resolvePaths(location);
  const seen = new Set<string>();
  const evidence: DetectionEvidence[] = [];
  const record = (path: string): void => {
    if (seen.has(path)) return;
    seen.add(path);
    evidence.push(Object.freeze({ path, kind: pathKind(path) }));
  };
  for (const path of paths.detectionPaths) record(path);
  record(paths.instructionsFile);
  record(paths.mcpFile);
  if (paths.skillsDir !== null) record(paths.skillsDir);
  evidence.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const detected = evidence.some((entry) => entry.kind !== "missing");
  return Object.freeze({
    host,
    displayName: capability.displayName,
    level: capability.level,
    detected,
    installed: installedContent(adapter, paths),
    skillsDir: paths.skillsDir,
    instructionsFile: paths.instructionsFile,
    mcpFile: paths.mcpFile,
    mcpFormat: capability.mcp.format,
    evidence: Object.freeze(evidence),
  });
}

/** Detect every supported host, in matrix order. Never writes. */
export function detectHosts(location: HostLocation): readonly HostDetection[] {
  return Object.freeze(ADAPTER_HOSTS.map((host) => detectHost(host, location)));
}
