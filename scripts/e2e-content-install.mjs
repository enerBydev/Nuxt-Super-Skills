#!/usr/bin/env node
/**
 * End-to-end content distribution evidence.
 *
 * Packs every publishable workspace, installs only those tarballs into a
 * temporary prefix with a clean HOME, then runs `init` and `search` offline
 * (inside `unshare -rn` when the host allows it) and asserts that the query
 * "route middleware" returns skills/nuxt-routing/SKILL.md.
 *
 * This is the acceptance path of ISS-H1-001: before the content package
 * existed, `init` in this sandbox failed with USAGE_SNAPSHOT_REQUIRED because
 * the tarballs carried no snapshot.
 *
 * Usage: node scripts/e2e-content-install.mjs [--json] [--keep]
 *
 * Prerequisites: `npm ci` and `npm run build`. Offline only; the npm install
 * is --offline and the CLI runs under a network namespace when available.
 *
 * Exit codes: 0 the expected hit was returned, 1 any assertion or step
 * failed, 2 usage.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { packRelease, readWorkspacePackages, sha256 } from "./release-check.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const QUERY = "route middleware";
const EXPECTED_DOCUMENT = "skills/nuxt-routing/SKILL.md";

function parseArgs(argv) {
  const options = { json: false, keep: false };
  for (const argument of argv) {
    if (argument === "--json") options.json = true;
    else if (argument === "--keep") options.keep = true;
    else throw new Error("unknown argument: " + argument);
  }
  return options;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 180_000, ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      command + " " + args.join(" ") + " failed (" + result.status + ")\n" + (result.stdout ?? "") + (result.stderr ?? ""),
    );
  }
  return result;
}

function networkGuard() {
  const probe = spawnSync("unshare", ["-rn", "true"], { encoding: "utf8", timeout: 10_000 });
  return probe.status === 0 ? ["unshare", ["-rn"]] : null;
}

function cli(guard, bin, project, home, argv) {
  const command = guard === null ? process.execPath : guard[0];
  const args = guard === null ? [bin, ...argv] : [...guard[1], process.execPath, bin, ...argv];
  return run(command, args, {
    cwd: project,
    env: {
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      NUXT_SKILLS_HOME: home,
      NUXT_SKILLS_SNAPSHOT: "",
      PATH: process.env.PATH ?? "",
    },
  });
}

function main(argv) {
  const options = parseArgs(argv);
  const root = mkdtempSync(path.join(tmpdir(), "nuxt-skills-e2e-"));
  try {
    const artifacts = path.join(root, "artifacts");
    const prefix = path.join(root, "app");
    const home = path.join(root, "home");
    const project = path.join(root, "project");
    mkdirSync(home);
    mkdirSync(project);

    const packages = readWorkspacePackages(REPO_ROOT);
    const packed = packRelease({ root: REPO_ROOT, packages, destination: artifacts });
    const tarballs = packed.map((entry) => entry.path);
    run("npm", ["install", "--prefix", prefix, "--offline", "--ignore-scripts", "--no-package-lock", "--no-audit", "--no-fund", ...tarballs], {
      cwd: root,
      env: { ...process.env, HOME: home, npm_config_cache: path.join(home, ".npm") },
    });

    const bin = path.join(prefix, "node_modules", ".bin", "nuxt-skills");
    const guard = networkGuard();
    const initResult = cli(guard, bin, project, home, ["--json", "init"]);
    const init = JSON.parse(initResult.stdout);
    if (init.ok !== true) throw new Error("init failed: " + initResult.stdout);
    const searchResult = cli(guard, bin, project, home, ["--json", "search", QUERY]);
    const search = JSON.parse(searchResult.stdout);
    if (search.ok !== true) throw new Error("search failed: " + searchResult.stdout);
    const documents = search.data.hits.map((hit) => hit.documentId);
    if (!documents.includes(EXPECTED_DOCUMENT)) {
      throw new Error("expected " + EXPECTED_DOCUMENT + " in " + JSON.stringify(documents));
    }

    const report = {
      ok: true,
      command: "e2e-content-install",
      networkGuard: guard === null ? "unavailable" : "unshare -rn",
      packages: packed.map((entry) => ({
        name: entry.name,
        version: entry.version,
        tarball: entry.filename,
        sha256: sha256(readFileSync(entry.path)),
      })),
      init: {
        snapshotId: init.snapshotId,
        configAction: init.data.configAction,
        sessionAction: init.data.sessionAction,
      },
      search: {
        query: QUERY,
        totalHits: search.data.totalHits,
        firstHit: documents[0],
        expectedDocument: EXPECTED_DOCUMENT,
        expectedHit: true,
      },
    };
    if (options.json) {
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    } else {
      process.stdout.write("e2e content install: PASS\n");
      process.stdout.write("  network guard: " + report.networkGuard + "\n");
      process.stdout.write("  snapshot: " + report.init.snapshotId + "\n");
      process.stdout.write("  query: " + QUERY + " -> " + search.data.totalHits + " hits, first " + documents[0] + "\n");
      for (const entry of report.packages) {
        process.stdout.write("  " + entry.tarball + "  " + entry.sha256 + "\n");
      }
    }
    return 0;
  } finally {
    if (!options.keep) rmSync(root, { recursive: true, force: true });
    else process.stderr.write("kept " + root + "\n");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
    process.exitCode = 1;
  }
}
