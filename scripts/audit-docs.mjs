#!/usr/bin/env node
/**
 * Documentation audit for the Nuxt Super Skills repositories.
 *
 * Validates, without npm dependencies:
 *   - FILE-MANIFEST.md completeness and existence of every entry;
 *   - local Markdown links and README reachability;
 *   - unique REQ/ADR/ISS (plus DEC/RISK) IDs and resolvable references;
 *   - absence of pending-work markers outside code;
 *   - .gitmodules mapping, gitlinks and submodule origins;
 *   - high-confidence secret patterns.
 *
 * Public-only operation never reads docs/internal. See AGENTS.md.
 */
import { readFile, readdir } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const EXPECTED_SUBMODULES = Object.freeze({
  "docs/public": "https://github.com/enerBydev/Nuxt-Super-Skills-docs.git",
  "docs/internal": "git@github.com:enerBydev/Nuxt-Super-Skills-docs-internal.git",
});

const MANIFEST = "FILE-MANIFEST.md";
// Canonical issue IDs: milestones M0-M5 plus post-readiness hardening H1, H2, ...
const ISSUE_ID = "ISS-(?:M[0-5]|H[0-9]+)-\\d{3}";
// Generated content bundle: built from the canonical corpus, ignored by git.
const GENERATED_SKIP_PATHS = ["packages/content/snapshot"];
const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "coverage",
  "dist",
  "reports",
  "snapshots",
  ".nuxt-skills",
]);
const PLACEHOLDER_PATTERNS = [
  [/\b(?:TODO|TBD|FIXME|HACK|XXX)\b/, "pending-work marker"],
  [/lorem ipsum/i, "lorem ipsum filler"],
  [/\{\{[^}\n]{1,80}\}\}/, "template placeholder"],
  [/<placeholder>/i, "placeholder tag"],
  [/\bcoming soon\b/i, "coming-soon claim"],
];
const SECRET_PATTERNS = [
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/, "GitHub token"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/, "GitHub fine-grained token"],
  [/\bAKIA[0-9A-Z]{16}\b/, "AWS access key"],
  [/\bASIA[0-9A-Z]{16}\b/, "AWS temporary access key"],
  [/-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/, "private key"],
  [/-----BEGIN PGP\s+PRIVATE\s+KEY\s+BLOCK-----/, "PGP private key block"],
  [/-----BEGIN SSH2\s+ENCRYPTED\s+PRIVATE\s+KEY-----/, "SSH2 encrypted private key"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/, "Slack token"],
  [/\bnpm_[A-Za-z0-9]{36}\b/, "npm token"],
  [/\bglpat-[A-Za-z0-9_-]{20,}\b/, "GitLab token"],
  [/\bsk_live_[A-Za-z0-9]{20,}\b/, "Stripe live secret key"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, "Google API key"],
];
const MARKDOWN = /\.md$/i;
const DEFAULT_MAX_FILE_BYTES = 16 * 1024 * 1024;

function toPosix(value) {
  return value.split(path.sep).join("/");
}

function isInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function lineAt(text, index) {
  return text.slice(0, index).split("\n").length;
}

function pushError(result, code, file, message) {
  result.errors.push({ code, file: file ?? ".", message });
}

function pushWarning(result, code, file, message) {
  result.warnings.push({ code, file: file ?? ".", message });
}

function pushErrorOnce(result, code, file, message) {
  if (!result.errors.some((error) => error.code === code && error.file === file)) {
    pushError(result, code, file, message);
  }
}

async function hasContent(directory) {
  try {
    return (await readdir(directory)).length > 0;
  } catch {
    return false;
  }
}

async function readText(file, maxBytes = DEFAULT_MAX_FILE_BYTES) {
  const buffer = await readFile(file);
  if (buffer.length > maxBytes) {
    return null;
  }
  return buffer.toString("utf8").replace(/\r\n?/g, "\n");
}

async function walkFiles(repoRoot, skipPaths = new Set()) {
  const files = [];
  async function walk(current) {
    const entries = await readdir(current, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      const absolute = path.join(current, entry.name);
      const relative = toPosix(path.relative(repoRoot, absolute));
      if (skipPaths.has(relative)) continue;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        await walk(absolute);
      } else {
        files.push(relative);
      }
    }
  }
  await walk(repoRoot);
  return files.sort();
}

function parseGitmodules(text) {
  const entries = new Map();
  let name = null;
  let current = null;
  const flush = () => {
    if (name && current && current.path) entries.set(current.path, current.url ?? "");
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const section = line.match(/^\[submodule "(.+)"\]$/);
    if (section) {
      flush();
      name = section[1];
      current = {};
      continue;
    }
    const pair = line.match(/^([A-Za-z0-9-]+)\s*=\s*(.+)$/);
    if (pair && current) {
      if (pair[1] === "path") current.path = pair[2].trim();
      if (pair[1] === "url") current.url = pair[2].trim();
    }
  }
  flush();
  return entries;
}

function parseManifest(text) {
  const entries = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim().startsWith("|")) continue;
    const cells = line.split("|").slice(1, -1).map((cell) => cell.trim());
    if (cells.length < 3) continue;
    const match = cells[0].match(/^`([^`]+)`$/);
    if (!match) continue;
    const raw = match[1];
    entries.push({
      raw,
      path: raw.replace(/\/+$/, ""),
      isDir: raw.endsWith("/"),
      line: index + 1,
      purpose: cells[1],
      verification: cells[2],
    });
  }
  return entries;
}

/** Remove inline code spans of any backtick length, preserving length. */
function stripInlineCode(line) {
  let output = "";
  let index = 0;
  while (index < line.length) {
    if (line[index] !== "`") {
      output += line[index];
      index += 1;
      continue;
    }
    let end = index;
    while (line[end] === "`") end += 1;
    const ticks = line.slice(index, end);
    const close = line.indexOf(ticks, end);
    if (close === -1) {
      output += ticks;
      index = end;
      continue;
    }
    output += " ".repeat(close + ticks.length - index);
    index = close + ticks.length;
  }
  return output;
}

/**
 * Remove fenced code, indented code and inline code while preserving line
 * numbers. Indented code follows CommonMark closely enough for audits: a line
 * indented four spaces (or a tab) starts code after a blank line or while an
 * indented block is open.
 */
function stripCode(markdown) {
  const output = [];
  let fence = null;
  let indented = false;
  let previousBlank = true;
  for (const line of markdown.split("\n")) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) {
        fence = { char: marker[1][0], length: marker[1].length };
      } else if (marker[1][0] === fence.char && marker[1].length >= fence.length) {
        fence = null;
      }
      output.push("");
      previousBlank = false;
      continue;
    }
    if (fence) {
      output.push("");
      previousBlank = false;
      continue;
    }
    const isIndented = /^(?: {4}|\t)/.test(line);
    if (isIndented && (indented || previousBlank)) {
      indented = true;
      output.push("");
      previousBlank = false;
      continue;
    }
    if (line.trim() !== "") {
      indented = false;
      previousBlank = false;
    } else {
      previousBlank = true;
    }
    output.push(stripInlineCode(line));
  }
  return output.join("\n");
}

/** Blank fenced code (markers and content) while preserving line lengths. */
function maskFencedCode(markdown) {
  const output = [];
  let fence = null;
  for (const line of markdown.split("\n")) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) {
        fence = { char: marker[1][0], length: marker[1].length };
      } else if (marker[1][0] === fence.char && marker[1].length >= fence.length) {
        fence = null;
      }
      output.push(" ".repeat(line.length));
      continue;
    }
    output.push(fence ? " ".repeat(line.length) : line);
  }
  return output.join("\n");
}

/**
 * GitHub heading slug: lowercase, drop punctuation except `-` and `_`, keep
 * letters, marks, numbers and spaces, then turn every space into `-`.
 */
function slugifyHeading(text) {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
    .replace(/ /g, "-");
}

/** Visible text of a heading: inline code, links, emphasis and HTML removed. */
function headingText(line) {
  return line
    .replace(/^ {0,3}#{1,6}(?:[ \t]+|$)/, "")
    .replace(/[ \t]+#+[ \t]*$/, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\[[^\]]*\]/g, "$1")
    .replace(/`+([^`]*)`+/g, "$1")
    .replace(/<[^>]+>/g, "");
}

/**
 * Heading anchors of a Markdown document, following GitHub: ATX and setext
 * headings outside fenced code, slugified, with duplicate slugs suffixed
 * `-1`, `-2`, ... in document order. Explicit HTML `id`/`name` anchors and
 * generated footnote anchors are accepted too.
 */
function documentAnchors(markdown) {
  const anchors = new Set();
  const counts = new Map();
  const addHeading = (raw) => {
    const slug = slugifyHeading(headingText(raw));
    if (slug === "") return;
    const count = counts.get(slug) ?? 0;
    counts.set(slug, count + 1);
    anchors.add(count === 0 ? slug : `${slug}-${count}`);
  };
  let fence = null;
  let paragraph = null;
  for (const line of markdown.split("\n")) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = { char: marker[1][0], length: marker[1].length };
      else if (marker[1][0] === fence.char && marker[1].length >= fence.length) fence = null;
      paragraph = null;
      continue;
    }
    if (fence) continue;
    const atx = line.match(/^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/);
    if (atx) {
      addHeading(atx[2] ?? "");
      paragraph = null;
      continue;
    }
    const setext = line.match(/^ {0,3}(=+|-+)[ \t]*$/);
    if (setext && paragraph !== null) {
      addHeading(paragraph);
      paragraph = null;
      continue;
    }
    if (line.trim() === "" || /^ {0,3}(?:[-*+] |>|\||\d+[.)] )/.test(line) || /^(?: {4}|\t)/.test(line)) {
      paragraph = null;
      continue;
    }
    paragraph = line;
  }
  for (const match of markdown.matchAll(/\b(?:id|name)\s*=\s*["']([^"']+)["']/g)) {
    anchors.add(match[1]);
  }
  for (const match of markdown.matchAll(/\[\^([^\]\s]+)\]/g)) {
    anchors.add(`user-content-fn-${slugifyHeading(match[1])}`);
    anchors.add(`user-content-fnref-${slugifyHeading(match[1])}`);
  }
  return anchors;
}

function normalizeReferenceLabel(label) {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Extract inline and reference-style links: [text](target), [text][label],
 * [label][], shortcut [label] and their image forms. Shortcut brackets count
 * only when a matching definition exists, so ordinary bracket text and task
 * checkboxes are not links.
 */
function extractLinks(markdown) {
  const definitions = new Map();
  const lines = markdown.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const definition = lines[index].match(/^ {0,3}\[([^\]]+)\]:\s*(<[^>]+>|\S+)/);
    if (!definition) continue;
    const label = normalizeReferenceLabel(definition[1]);
    if (!label || label.startsWith("^")) continue;
    if (!definitions.has(label)) definitions.set(label, definition[2]);
    lines[index] = " ".repeat(lines[index].length);
  }
  const text = lines.join("\n");
  const links = [];
  const pattern = /(?<!\\)(!?)\[([^\]]*)\](?:\(\s*(<[^>]+>|[^)\s]+)(?:\s+["'][^"']*["'])?\s*\)|\[([^\]]*)\])?/g;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    let target = match[3];
    if (target === undefined && match[4] !== undefined) {
      target = definitions.get(normalizeReferenceLabel(match[4] || match[2]));
    } else if (target === undefined && match[4] === undefined) {
      target = definitions.get(normalizeReferenceLabel(match[2]));
    }
    if (!target) continue;
    if (target.startsWith("<") && target.endsWith(">")) target = target.slice(1, -1);
    links.push({ target, index: match.index });
  }
  return links;
}

function isExternal(target) {
  return /^(?:https?|mailto|tel|data):/i.test(target) || target === "";
}

function tableCells(line) {
  if (!line.trim().startsWith("|")) return [];
  return line.split("|").slice(1, -1).map((cell) => cell.trim());
}

function isGitRepository(root) {
  try {
    const output = execFileSync("git", ["-C", root, "rev-parse", "--is-inside-work-tree"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return output === "true";
  } catch {
    return false;
  }
}

function git(root, args) {
  try {
    return execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

async function validateSubmodules({ root, result, rootIsGit }) {
  const summary = { expected: Object.keys(EXPECTED_SUBMODULES).length, configured: [], gitlinks: {}, origins: {} };
  result.summary.submodules = summary;
  const gitmodules = path.join(root, ".gitmodules");
  if (!existsSync(gitmodules)) {
    pushError(result, "SUBMODULE_MISSING_ENTRY", ".gitmodules", "missing .gitmodules");
    return new Map();
  }
  const entries = parseGitmodules((await readText(gitmodules)) ?? "");
  summary.configured = [...entries.keys()].sort();
  const expected = Object.keys(EXPECTED_SUBMODULES).sort();
  for (const submodulePath of expected) {
    if (!entries.has(submodulePath)) {
      pushError(result, "SUBMODULE_MISSING_ENTRY", ".gitmodules", `missing entry for ${submodulePath}`);
    }
  }
  for (const [submodulePath, url] of entries) {
    if (!(submodulePath in EXPECTED_SUBMODULES)) {
      pushError(result, "SUBMODULE_UNEXPECTED_ENTRY", ".gitmodules", `unexpected submodule ${submodulePath}`);
      continue;
    }
    if (url !== EXPECTED_SUBMODULES[submodulePath]) {
      pushError(
        result,
        "SUBMODULE_MAPPING",
        ".gitmodules",
        `${submodulePath} maps to ${url || "(empty)"}, expected ${EXPECTED_SUBMODULES[submodulePath]}`,
      );
    }
    if (/^https?:\/\/[^/]*@/.test(url) || /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/.test(url)) {
      pushError(result, "SUBMODULE_CREDENTIALS", ".gitmodules", `${submodulePath} URL embeds credentials`);
    }
  }

  if (rootIsGit) {
    for (const submodulePath of expected) {
      const staged = git(root, ["ls-files", "--stage", "--", submodulePath]);
      const match = staged ? staged.match(/^160000 ([0-9a-f]{40}) 0\t/m) : null;
      if (!match) {
        pushError(result, "SUBMODULE_GITLINK_MISSING", submodulePath, "no gitlink (mode 160000) recorded");
      } else {
        summary.gitlinks[submodulePath] = match[1];
      }
      const absolute = path.join(root, submodulePath);
      if (existsSync(path.join(absolute, ".git"))) {
        const origin = git(absolute, ["config", "--get", "remote.origin.url"]);
        summary.origins[submodulePath] = origin;
        if (origin && origin !== EXPECTED_SUBMODULES[submodulePath]) {
          pushError(result, "SUBMODULE_ORIGIN_MISMATCH", submodulePath, `origin is ${origin}, expected ${EXPECTED_SUBMODULES[submodulePath]}`);
        }
        const head = git(absolute, ["rev-parse", "HEAD"]);
        if (match && head && head !== match[1]) {
          pushWarning(result, "SUBMODULE_HEAD_MISMATCH", submodulePath, `HEAD ${head.slice(0, 12)} differs from gitlink ${match[1].slice(0, 12)}; commit the gitlink`);
        }
      }
    }
  }
  return entries;
}

async function validateManifest({ repoRoot, label, files, submodulePaths, result, isMain, maxFileBytes }) {
  const manifestPath = path.join(repoRoot, MANIFEST);
  result.summary[label] = { ...(result.summary[label] ?? {}), files: files.length, manifestEntries: 0 };
  if (!existsSync(manifestPath)) {
    pushError(result, "MANIFEST_MISSING", MANIFEST, `${label}: missing ${MANIFEST}`);
    return;
  }
  const manifestText = await readText(manifestPath, maxFileBytes);
  if (manifestText === null) {
    pushErrorOnce(result, "FILE_TOO_LARGE", MANIFEST, `${label}: manifest exceeds the audit size limit`);
    return;
  }
  const entries = parseManifest(manifestText);
  result.summary[label].manifestEntries = entries.length;
  const seen = new Set();
  const directoryEntries = [];
  for (const entry of entries) {
    if (seen.has(entry.path)) {
      pushError(result, "MANIFEST_DUPLICATE_ENTRY", MANIFEST, `${label}: duplicate entry ${entry.raw}`);
    }
    seen.add(entry.path);
    if (!entry.purpose || !entry.verification) {
      pushError(result, "MANIFEST_BAD_ROW", MANIFEST, `${label}: entry ${entry.raw} needs purpose and verification`);
    }
    const virtualSubmodule = isMain && submodulePaths.has(entry.path);
    const resolved = path.resolve(repoRoot, entry.path);
    if (path.isAbsolute(entry.path) || !isInside(repoRoot, resolved)) {
      pushError(result, "MANIFEST_PATH_OUTSIDE", MANIFEST, `${label}: entry ${entry.raw} escapes the repository root`);
    } else {
      if (!existsSync(resolved) && !virtualSubmodule) {
        pushError(result, "MANIFEST_ENTRY_MISSING", MANIFEST, `${label}: entry ${entry.raw} does not exist`);
      }
      if (!entry.isDir && (virtualSubmodule || (existsSync(resolved) && statSync(resolved).isDirectory()))) {
        pushError(result, "MANIFEST_DIRECTORY_WITHOUT_SLASH", MANIFEST, `${label}: directory ${entry.raw} needs a trailing slash`);
      }
    }
    if (entry.isDir) {
      if (!virtualSubmodule) {
        pushError(result, "MANIFEST_DIRECTORY_NOT_ALLOWED", MANIFEST, `${label}: directory entry ${entry.raw} is only allowed for submodules`);
      }
      directoryEntries.push(entry.path);
    }
  }
  for (const file of files) {
    if (seen.has(file)) continue;
    if (directoryEntries.some((directory) => file.startsWith(`${directory}/`))) continue;
    pushError(result, "MANIFEST_UNLISTED_FILE", MANIFEST, `${label}: file ${file} is not listed`);
  }
}

async function validateMarkdown({ repoRoot, label, files, result, maxFileBytes }) {
  const markdownFiles = files.filter((file) => MARKDOWN.test(file));
  const graph = new Map();
  let linkCount = 0;
  for (const file of markdownFiles) {
    const text = await readText(path.join(repoRoot, file), maxFileBytes);
    if (text === null) {
      pushErrorOnce(result, "FILE_TOO_LARGE", file, `${label}: file exceeds the audit size limit`);
      continue;
    }
    const prose = stripCode(text);
    for (const [pattern, description] of PLACEHOLDER_PATTERNS) {
      const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
      const global = new RegExp(pattern.source, flags);
      let match;
      while ((match = global.exec(prose)) !== null) {
        pushError(result, "PLACEHOLDER_FOUND", file, `line ${lineAt(prose, match.index)}: ${description} (${match[0]})`);
      }
    }
    const targets = [];
    const anchors = new Map([[path.resolve(repoRoot, file), documentAnchors(text)]]);
    const anchorsFor = async (absolute) => {
      if (anchors.has(absolute)) return anchors.get(absolute);
      const targetText = await readText(absolute, maxFileBytes);
      const set = targetText === null ? null : documentAnchors(targetText);
      anchors.set(absolute, set);
      return set;
    };
    for (const link of extractLinks(prose)) {
      if (isExternal(link.target)) continue;
      const hash = link.target.indexOf("#");
      const withoutAnchor = hash === -1 ? link.target : link.target.slice(0, hash);
      const rawAnchor = hash === -1 ? "" : link.target.slice(hash + 1);
      let anchor = rawAnchor;
      try {
        anchor = decodeURIComponent(rawAnchor);
      } catch {
        // Keep the raw anchor; it simply will not match a heading slug.
      }
      const checkAnchor = async (absolute) => {
        if (anchor === "") return;
        const set = await anchorsFor(absolute);
        if (set === null) return;
        if (!set.has(anchor)) {
          const target = toPosix(path.relative(repoRoot, absolute)) || file;
          pushError(
            result,
            "LINK_ANCHOR_BROKEN",
            file,
            `line ${lineAt(prose, link.index)}: ${link.target} has no heading slug "${anchor}" in ${target}`,
          );
        }
      };
      if (!withoutAnchor) {
        await checkAnchor(path.resolve(repoRoot, file));
        continue;
      }
      let decoded = withoutAnchor;
      try {
        decoded = decodeURIComponent(withoutAnchor);
      } catch {
        // Keep the raw target; it will fail as a broken link if it is invalid.
      }
      const resolved = path.resolve(path.dirname(path.join(repoRoot, file)), decoded);
      if (!isInside(repoRoot, resolved)) {
        pushError(result, "LINK_OUTSIDE_ROOT", file, `line ${lineAt(prose, link.index)}: ${link.target} escapes the repository`);
        continue;
      }
      linkCount += 1;
      if (!existsSync(resolved)) {
        pushError(result, "LINK_BROKEN", file, `line ${lineAt(prose, link.index)}: ${link.target} does not exist`);
      } else if (MARKDOWN.test(resolved) && statSync(resolved).isFile()) {
        targets.push(resolved);
        await checkAnchor(resolved);
      }
    }
    graph.set(path.resolve(repoRoot, file), targets);
  }
  result.summary[label] = { ...(result.summary[label] ?? {}), markdownFiles: markdownFiles.length, links: linkCount };

  const readme = path.resolve(repoRoot, "README.md");
  if (existsSync(readme)) {
    const reached = new Set([readme]);
    const queue = [readme];
    while (queue.length > 0) {
      const current = queue.shift();
      for (const target of graph.get(current) ?? []) {
        if (!reached.has(target)) {
          reached.add(target);
          queue.push(target);
        }
      }
    }
    for (const file of markdownFiles) {
      const absolute = path.resolve(repoRoot, file);
      if (!reached.has(absolute)) {
        pushError(result, "DOC_UNREACHABLE", file, `${label}: document is not reachable from README.md`);
      }
    }
  }
}

async function validatePublic({ repoRoot, files, result, maxFileBytes }) {
  const requirementsPath = path.join(repoRoot, "REQUIREMENTS.md");
  if (!existsSync(requirementsPath)) {
    pushError(result, "REQUIRED_DOC_MISSING", "REQUIREMENTS.md", "public docs require REQUIREMENTS.md");
    return null;
  }
  const text = await readText(requirementsPath, maxFileBytes);
  if (text === null) {
    pushErrorOnce(result, "FILE_TOO_LARGE", "REQUIREMENTS.md", "requirements exceed the audit size limit");
    return null;
  }
  const definitions = new Map();
  for (const line of text.split(/\r?\n/)) {
    const cells = tableCells(line);
    if (cells.length === 0 || !cells[0].startsWith("REQ-")) continue;
    const id = cells[0];
    if (!/^REQ-(?:F|NF)-\d{3}$/.test(id)) {
      pushError(result, "ID_INVALID", "REQUIREMENTS.md", `invalid requirement ID ${id}`);
      continue;
    }
    if (definitions.has(id)) {
      pushError(result, "ID_DUPLICATE", "REQUIREMENTS.md", `duplicate requirement ID ${id}`);
    }
    if (cells.length < 4 || !cells[2]) {
      pushError(result, "REQ_ROW_INVALID", "REQUIREMENTS.md", `${id} needs requirement, verification and phase columns`);
    }
    definitions.set(id, cells[1] ?? "");
  }
  if (![...definitions.keys()].some((id) => id.startsWith("REQ-F-"))) {
    pushError(result, "REQ_CATEGORY_MISSING", "REQUIREMENTS.md", "no functional requirement defined");
  }
  if (![...definitions.keys()].some((id) => id.startsWith("REQ-NF-"))) {
    pushError(result, "REQ_CATEGORY_MISSING", "REQUIREMENTS.md", "no non-functional requirement defined");
  }
  for (const file of files.filter((candidate) => MARKDOWN.test(candidate))) {
    const content = await readText(path.join(repoRoot, file), maxFileBytes);
    if (content === null) {
      pushErrorOnce(result, "FILE_TOO_LARGE", file, "public: file exceeds the audit size limit");
      continue;
    }
    for (const match of content.matchAll(/\bREQ-[A-Z]+-\d{3}\b/g)) {
      if (!definitions.has(match[0])) {
        pushError(result, "ID_UNKNOWN_REFERENCE", file, `requirement ${match[0]} is not defined`);
      }
    }
  }

  const adrDirectory = path.join(repoRoot, "adr");
  const adrIds = new Map();
  if (!existsSync(adrDirectory)) {
    pushError(result, "ADR_MISSING", "adr", "public docs require an adr/ directory");
  } else {
    const entries = (await readdir(adrDirectory)).filter((name) => MARKDOWN.test(name)).sort();
    for (const name of entries) {
      const file = `adr/${name}`;
      const filename = name.match(/^(\d{4})-[a-z0-9][a-z0-9-]*\.md$/);
      const content = await readText(path.join(adrDirectory, name), maxFileBytes);
      if (content === null) {
        pushErrorOnce(result, "FILE_TOO_LARGE", file, "ADR exceeds the audit size limit");
        continue;
      }
      const heading = content.match(/^# ADR-(\d{4}):\s+\S/m);
      if (!filename) {
        pushError(result, "ADR_FILENAME_INVALID", file, "expected NNNN-slug.md");
      }
      if (!heading) {
        pushError(result, "ADR_HEADING_MISSING", file, "expected '# ADR-NNNN: Title'");
        continue;
      }
      if (filename && filename[1] !== heading[1]) {
        pushError(result, "ADR_FILENAME_MISMATCH", file, `filename says ${filename[1]}, heading says ${heading[1]}`);
      }
      if (adrIds.has(heading[1])) {
        pushError(result, "ID_DUPLICATE", file, `duplicate ADR ID ADR-${heading[1]}`);
      }
      adrIds.set(heading[1], file);
    }
  }
  result.summary.public = {
    ...(result.summary.public ?? {}),
    requirements: definitions.size,
    adrs: adrIds.size,
  };
  return new Set(definitions.keys());
}

function detectDependencyCycle(dependencies) {
  const state = new Map();
  const stack = [];
  let cycle = null;
  function visit(id) {
    if (cycle) return;
    const current = state.get(id) ?? 0;
    if (current === 1) {
      const start = stack.indexOf(id);
      cycle = [...stack.slice(start), id];
      return;
    }
    if (current === 2) return;
    state.set(id, 1);
    stack.push(id);
    for (const dependency of dependencies.get(id) ?? []) visit(dependency);
    stack.pop();
    state.set(id, 2);
  }
  for (const id of dependencies.keys()) visit(id);
  return cycle;
}

function isDependencyAncestor(dependencies, ancestor, descendant) {
  if (ancestor === descendant) return true;
  const seen = new Set();
  const stack = [descendant];
  while (stack.length > 0) {
    const current = stack.pop();
    if (seen.has(current)) continue;
    seen.add(current);
    for (const dependency of dependencies.get(current) ?? []) {
      if (dependency === ancestor) return true;
      stack.push(dependency);
    }
  }
  return false;
}

async function validateInternal({ repoRoot, result, requirementIds, maxFileBytes }) {
  const catalogPath = path.join(repoRoot, "ISSUE-CATALOG.md");
  if (!existsSync(catalogPath)) {
    pushError(result, "REQUIRED_DOC_MISSING", "ISSUE-CATALOG.md", "internal docs require ISSUE-CATALOG.md");
    return;
  }
  const catalog = await readText(catalogPath, maxFileBytes);
  if (catalog === null) {
    pushErrorOnce(result, "FILE_TOO_LARGE", "ISSUE-CATALOG.md", "issue catalog exceeds the audit size limit");
    return;
  }
  const maskedCatalog = maskFencedCode(catalog);
  for (const [index, line] of maskedCatalog.split("\n").entries()) {
    if (!/^#{1,6}\s+ISS-/.test(line)) continue;
    if (!new RegExp(`^### ${ISSUE_ID} · .+$`).test(line)) {
      pushError(result, "ISSUE_HEADING_INVALID", "ISSUE-CATALOG.md", `line ${index + 1}: expected '### <ISS-M0-5|ISS-Hn>-<NNN> · Title'`);
    }
  }
  const headings = [...maskedCatalog.matchAll(new RegExp(`^### (${ISSUE_ID}) · .+$`, "gm"))];
  const ids = new Map();
  const dependencies = new Map();
  for (let index = 0; index < headings.length; index += 1) {
    const match = headings[index];
    const id = match[1];
    const blockEnd = index + 1 < headings.length ? headings[index + 1].index : maskedCatalog.length;
    const block = maskedCatalog.slice(match.index, blockEnd);
    if (ids.has(id)) {
      pushError(result, "ID_DUPLICATE", "ISSUE-CATALOG.md", `duplicate issue ID ${id}`);
    }
    ids.set(id, block);
    const missing = [];
    const phase = block.match(/^- Fase: ((?:M[0-5]|H[0-9]+))$/m);
    const milestone = id.slice(4).split("-")[0];
    if (!phase) missing.push("Fase");
    else if (milestone !== phase[1]) {
      pushError(result, "ISSUE_PHASE_MISMATCH", "ISSUE-CATALOG.md", `${id} declares ${phase[1]} but its ID says ${milestone}`);
    }
    const depends = block.match(/^- Depende: (.+)$/m);
    if (!depends) missing.push("Depende");
    if (!block.match(/^- Requisitos: \S/m)) missing.push("Requisitos");
    if (!block.match(/^- Alcance: \S/m)) missing.push("Alcance");
    if (!block.match(/^- Entregables: \S/m)) missing.push("Entregables");
    const acceptance = block.match(/^- Aceptación:\n((?:[ \t]+- \[ \] .*\n?)+)/m);
    const acceptanceCount = acceptance ? (acceptance[1].match(/- \[ \]/g) ?? []).length : 0;
    if (!acceptance || acceptanceCount < 2) missing.push("Aceptación (al menos 2 criterios)");
    if (missing.length > 0) {
      pushError(result, "ISSUE_SECTION_INCOMPLETE", "ISSUE-CATALOG.md", `${id} missing: ${missing.join(", ")}`);
    }
    const deps = depends && depends[1].trim() !== "ninguna" ? [...depends[1].matchAll(/ISS-(?:M[0-9]+|H[0-9]+)-\d{3}/g)].map((entry) => entry[0]) : [];
    dependencies.set(id, deps);
    const requirements = block.match(/^- Requisitos: (.+)$/m);
    if (requirements) {
      const value = requirements[1].trim();
      if (value !== "ALL" && !/REQ-[A-Z]+-\d{3}/.test(value)) {
        pushError(result, "ISSUE_REQUIREMENT_INVALID", "ISSUE-CATALOG.md", `${id} needs requirement IDs or ALL`);
      }
      if (requirementIds) {
        const tokens = value === "ALL"
          ? [...requirementIds]
          : [...value.matchAll(/REQ-[A-Z]+-\d{3}/g)].map((requirement) => requirement[0]);
        if (tokens.length === 0) {
          pushError(result, "ISSUE_REQUIREMENT_UNKNOWN", "ISSUE-CATALOG.md", `${id} declares no requirement`);
        }
        for (const requirement of tokens) {
          if (!requirementIds.has(requirement)) {
            pushError(result, "ISSUE_REQUIREMENT_UNKNOWN", "ISSUE-CATALOG.md", `${id} references undefined ${requirement}`);
          }
        }
      }
    }
  }
  if (ids.size === 0) {
    pushError(result, "ISSUE_MILESTONE_EMPTY", "ISSUE-CATALOG.md", "no issue definitions found");
  }
  for (const milestone of ["M0", "M1", "M2", "M3", "M4", "M5"]) {
    if (![...ids.keys()].some((id) => id.startsWith(`ISS-${milestone}-`))) {
      pushError(result, "ISSUE_MILESTONE_EMPTY", "ISSUE-CATALOG.md", `no issue for ${milestone}`);
    }
  }
  for (const [id, deps] of dependencies) {
    for (const dependency of deps) {
      if (dependency === id) {
        pushError(result, "ISSUE_DEPENDENCY_SELF", "ISSUE-CATALOG.md", `${id} depends on itself`);
      } else if (!ids.has(dependency)) {
        pushError(result, "ISSUE_DEPENDENCY_UNKNOWN", "ISSUE-CATALOG.md", `${id} depends on unknown ${dependency}`);
      }
    }
  }
  const cycle = detectDependencyCycle(dependencies);
  if (cycle) {
    pushError(result, "ISSUE_DEPENDENCY_CYCLE", "ISSUE-CATALOG.md", cycle.join(" -> "));
  }

  const filePlanPath = path.join(repoRoot, "FILE-PLAN.md");
  if (!existsSync(filePlanPath)) {
    pushError(result, "REQUIRED_DOC_MISSING", "FILE-PLAN.md", "internal docs require FILE-PLAN.md");
  } else {
    const filePlan = await readText(filePlanPath, maxFileBytes);
    if (filePlan === null) {
      pushErrorOnce(result, "FILE_TOO_LARGE", "FILE-PLAN.md", "file plan exceeds the audit size limit");
    } else {
      const planned = new Set();
      for (const line of filePlan.split("\n")) {
        const row = line.match(/^\| `([^`]+)` \|/);
        if (row && !row[1].endsWith("/")) planned.add(row[1]);
      }
      const delivered = new Set();
      const deliveredByIssue = new Map();
      for (const [id, block] of ids) {
        const issueDelivered = new Set();
        const line = block.match(/^- Entregables: (.+)$/m);
        if (line) {
          for (const token of line[1].matchAll(/`([^`]+)`/g)) {
            const deliveredPath = token[1].replace(/\/+$/, "");
            delivered.add(deliveredPath);
            issueDelivered.add(deliveredPath);
          }
        }
        deliveredByIssue.set(id, issueDelivered);
      }
      for (const plannedPath of planned) {
        if (!delivered.has(plannedPath)) {
          pushError(result, "PLAN_FILE_UNOWNED", "FILE-PLAN.md", `${plannedPath} has no delivering issue`);
        }
      }
      let inReleaseSection = false;
      for (const line of filePlan.split("\n")) {
        if (/^## \d+\. Insumos críticos del release/.test(line)) {
          inReleaseSection = true;
          continue;
        }
        if (!inReleaseSection) continue;
        if (/^## /.test(line)) break;
        const row = line.match(new RegExp(`^\\| \`([^\`]+)\` \\| (${ISSUE_ID}) \\| (${ISSUE_ID}) \\|$`));
        if (!row) continue;
        const [, plannedPath, creator, consumer] = row;
        if (!planned.has(plannedPath)) {
          pushError(result, "PLAN_FILE_NOT_DELIVERED", "FILE-PLAN.md", `release input ${plannedPath} is not in the file plan`);
        }
        if (!ids.has(creator)) {
          pushError(result, "PLAN_FILE_CREATOR_UNKNOWN", "FILE-PLAN.md", `release input ${plannedPath} names unknown creator ${creator}`);
        } else if (!deliveredByIssue.get(creator)?.has(plannedPath)) {
          pushError(result, "PLAN_FILE_NOT_DELIVERED", "FILE-PLAN.md", `${creator} does not deliver ${plannedPath}`);
        }
        if (!ids.has(consumer)) {
          pushError(result, "PLAN_FILE_CONSUMER_UNKNOWN", "FILE-PLAN.md", `release input ${plannedPath} names unknown consumer ${consumer}`);
        }
        if (ids.has(creator) && ids.has(consumer) && !isDependencyAncestor(dependencies, creator, consumer)) {
          pushError(result, "PLAN_FILE_OWNER_ORDER", "FILE-PLAN.md", `${plannedPath} is created by ${creator}, which is not an ancestor of ${consumer}`);
        }
      }
    }
  }

  const decisionPath = path.join(repoRoot, "DECISION-LOG.md");
  const decisionIds = new Set();
  if (!existsSync(decisionPath)) {
    pushError(result, "REQUIRED_DOC_MISSING", "DECISION-LOG.md", "internal docs require DECISION-LOG.md");
  } else {
    const decisions = (await readText(decisionPath)) ?? "";
    for (const match of decisions.matchAll(/^### (DEC-\d{3}) · /gm)) {
      if (decisionIds.has(match[1])) {
        pushError(result, "ID_DUPLICATE", "DECISION-LOG.md", `duplicate decision ID ${match[1]}`);
      }
      decisionIds.add(match[1]);
    }
  }

  const riskPath = path.join(repoRoot, "RISK-REGISTER.md");
  const riskIds = new Set();
  if (!existsSync(riskPath)) {
    pushError(result, "REQUIRED_DOC_MISSING", "RISK-REGISTER.md", "internal docs require RISK-REGISTER.md");
  } else {
    const risks = (await readText(riskPath)) ?? "";
    for (const match of risks.matchAll(/^\| (RISK-\d{3}) \|/gm)) {
      if (riskIds.has(match[1])) {
        pushError(result, "ID_DUPLICATE", "RISK-REGISTER.md", `duplicate risk ID ${match[1]}`);
      }
      riskIds.add(match[1]);
    }
  }
  result.summary.internal = {
    ...(result.summary.internal ?? {}),
    issues: ids.size,
    decisions: decisionIds.size,
    risks: riskIds.size,
  };
}

async function validateSecrets({ repoRoot, files, result, maxFileBytes }) {
  let scanned = 0;
  for (const file of files) {
    const absolute = path.join(repoRoot, file);
    let buffer;
    try {
      buffer = await readFile(absolute);
    } catch {
      continue;
    }
    if (buffer.length > maxFileBytes) {
      pushErrorOnce(result, "FILE_TOO_LARGE", file, "file exceeds the audit size limit");
      continue;
    }
    const text = buffer.toString("utf8");
    scanned += 1;
    for (const [pattern, description] of SECRET_PATTERNS) {
      const match = text.match(pattern);
      if (match) {
        pushError(result, "SECRET_FOUND", file, `possible ${description} at line ${lineAt(text, match.index)}`);
      }
    }
  }
  return scanned;
}

/**
 * Run the documentation audit.
 * @param {object} options
 * @param {string} [options.root]
 * @param {"public"|"all"} [options.scope]
 * @param {boolean} [options.requireInternal]
 * @param {boolean} [options.requirePublic]
 * @param {boolean} [options.checkGit]
 * @returns {Promise<object>}
 */
export async function audit(options = {}) {
  const root = path.resolve(options.root ?? process.cwd());
  const scope = options.scope ?? "all";
  const requireInternal = options.requireInternal ?? false;
  const requirePublic = options.requirePublic ?? false;
  const checkGit = options.checkGit ?? true;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const result = {
    root,
    scope,
    errors: [],
    warnings: [],
    summary: { main: {}, public: null, internal: null, submodules: null },
  };
  const rootIsGit = checkGit && isGitRepository(root);
  const submodules = await validateSubmodules({ root, result, rootIsGit });
  const submodulePaths = new Set(submodules.keys());

  const mainFiles = await walkFiles(root, new Set([...submodulePaths, ...GENERATED_SKIP_PATHS]));
  await validateManifest({ repoRoot: root, label: "main", files: mainFiles, submodulePaths, result, isMain: true, maxFileBytes });
  await validateMarkdown({ repoRoot: root, label: "main", files: mainFiles, result, maxFileBytes });
  await validateSecrets({ repoRoot: root, files: mainFiles, result, maxFileBytes });

  const publicRoot = path.join(root, "docs/public");
  let requirementIds = null;
  if (await hasContent(publicRoot)) {
    const publicFiles = await walkFiles(publicRoot);
    await validateManifest({ repoRoot: publicRoot, label: "public", files: publicFiles, submodulePaths: new Set(), result, isMain: false, maxFileBytes });
    await validateMarkdown({ repoRoot: publicRoot, label: "public", files: publicFiles, result, maxFileBytes });
    requirementIds = await validatePublic({ repoRoot: publicRoot, files: publicFiles, result, maxFileBytes });
    await validateSecrets({ repoRoot: publicRoot, files: publicFiles, result, maxFileBytes });
  } else if (requirePublic) {
    pushError(result, "PUBLIC_DOCS_MISSING", "docs/public", "docs/public is required but not checked out");
  } else {
    pushWarning(result, "PUBLIC_DOCS_ABSENT", "docs/public", "docs/public is not checked out; public documentation was not audited");
  }

  if (scope === "public") {
    // Public scope must never read the private submodule.
  } else {
    const internalRoot = path.join(root, "docs/internal");
    if (await hasContent(internalRoot)) {
      const internalFiles = await walkFiles(internalRoot);
      await validateManifest({ repoRoot: internalRoot, label: "internal", files: internalFiles, submodulePaths: new Set(), result, isMain: false, maxFileBytes });
      await validateMarkdown({ repoRoot: internalRoot, label: "internal", files: internalFiles, result, maxFileBytes });
      await validateInternal({ repoRoot: internalRoot, result, requirementIds, maxFileBytes });
      await validateSecrets({ repoRoot: internalRoot, files: internalFiles, result, maxFileBytes });
    } else if (requireInternal) {
      pushError(result, "INTERNAL_DOCS_MISSING", "docs/internal", "docs/internal is required but not checked out");
    } else {
      pushWarning(result, "INTERNAL_DOCS_ABSENT", "docs/internal", "docs/internal is not checked out; internal documentation was not audited");
    }
  }

  result.ok = result.errors.length === 0;
  return result;
}

function parseArgs(argv) {
  const options = { scope: "all", requireInternal: false, requirePublic: false, checkGit: true, json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--root") options.root = argv[++index];
    else if (argument === "--scope") options.scope = argv[++index];
    else if (argument === "--require-internal") options.requireInternal = true;
    else if (argument === "--require-public") options.requirePublic = true;
    else if (argument === "--no-git") options.checkGit = false;
    else if (argument === "--json") options.json = true;
    else if (argument === "--help" || argument === "-h") options.help = true;
    else throw new Error(`unknown argument: ${argument}`);
  }
  if (!["public", "all"].includes(options.scope)) throw new Error(`invalid scope: ${options.scope}`);
  return options;
}

function printHuman(result) {
  const lines = [];
  lines.push("Documentation audit");
  lines.push(`root: ${result.root}`);
  lines.push(`scope: ${result.scope}`);
  const submodules = result.summary.submodules;
  if (submodules) {
    lines.push(`submodules: configured=${submodules.configured.join(",")} gitlinks=${Object.keys(submodules.gitlinks).join(",")}`);
  }
  for (const label of ["main", "public", "internal"]) {
    const summary = result.summary[label];
    if (!summary) continue;
    lines.push(`${label}: files=${summary.files ?? 0} manifest=${summary.manifestEntries ?? 0} md=${summary.markdownFiles ?? 0} links=${summary.links ?? 0}`);
  }
  if (result.summary.public) lines.push(`public: requirements=${result.summary.public.requirements ?? 0} adrs=${result.summary.public.adrs ?? 0}`);
  if (result.summary.internal) lines.push(`internal: issues=${result.summary.internal.issues ?? 0} decisions=${result.summary.internal.decisions ?? 0} risks=${result.summary.internal.risks ?? 0}`);
  lines.push(`errors: ${result.errors.length} warnings: ${result.warnings.length}`);
  for (const error of result.errors) lines.push(`  ERROR [${error.code}] ${error.file}: ${error.message}`);
  for (const warning of result.warnings) lines.push(`  WARN  [${warning.code}] ${warning.file}: ${warning.message}`);
  lines.push(result.ok ? "Result: PASS" : "Result: FAIL");
  return lines.join("\n");
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    process.stdout.write(
      "Usage: node scripts/audit-docs.mjs [--root <dir>] [--scope public|all] [--require-public] [--require-internal] [--no-git] [--json]\n",
    );
    return;
  }
  const result = await audit(options);
  if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else process.stdout.write(`${printHuman(result)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}