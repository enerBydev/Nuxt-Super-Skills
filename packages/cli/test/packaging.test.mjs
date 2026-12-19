import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { buildSnapshot, toPosixPath, verifySnapshot } from "@nuxt-skills/core";
import { binaryPath, cliRoot, indexUrl, parseJson, repoRoot, runBinary } from "../test-support/cli.mjs";
import { validateEnvelope } from "../dist/index.js";

const cliPackage = JSON.parse(readFileSync(path.join(cliRoot, "package.json"), "utf8"));
const corePackage = JSON.parse(readFileSync(path.join(repoRoot, "packages", "core", "package.json"), "utf8"));
const mcpPackage = JSON.parse(readFileSync(path.join(repoRoot, "packages", "mcp", "package.json"), "utf8"));
const adaptersPackage = JSON.parse(readFileSync(path.join(repoRoot, "packages", "adapters", "package.json"), "utf8"));
const contentPackage = JSON.parse(readFileSync(path.join(repoRoot, "packages", "content", "package.json"), "utf8"));
const FIXTURE_CORPUS = path.join(repoRoot, "packages", "core", "test", "fixtures", "corpus");

const compareStrings = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
const posix = (value) => value.split(path.sep).join("/");

/* ------------------------------------------------------------------ */
/* workspace binary                                                    */
/* ------------------------------------------------------------------ */

test("the built entry point exists and keeps the node shebang", () => {
  assert.ok(existsSync(binaryPath), "npm test must build packages/cli before testing");
  assert.equal(readFileSync(binaryPath, "utf8").split("\n", 1)[0], "#!/usr/bin/env node");
});

test("--help prints the usage on stdout and exits 0", () => {
  const result = runBinary(["--help"]);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout.split("\n", 1)[0], `nuxt-skills ${cliPackage.version}`);
  assert.match(result.stdout, /Usage: nuxt-skills \[global options\] <command> \[command options\]/);
  for (const fragment of [
    "--home <dir>",
    "--config <path>",
    "--snapshot <id>",
    "--json",
    "--quiet",
    "--no-color",
    "--help",
    "--version",
    "Commands:",
    "  init",
  ]) {
    assert.ok(result.stdout.includes(fragment), fragment);
  }
});

test("--version prints the package version and exits 0", () => {
  const result = runBinary(["--version"]);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout, `nuxt-skills ${cliPackage.version}\n`);
});

test("--json --help emits a valid help envelope on stdout", () => {
  const result = runBinary(["--json", "--help"]);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  const envelope = parseJson(result);
  assert.deepEqual(validateEnvelope(envelope), []);
  assert.equal(envelope.command, "help");
  assert.equal(envelope.ok, true);
  assert.equal(envelope.data.name, "nuxt-skills");
  assert.equal(envelope.data.version, cliPackage.version);
  assert.deepEqual(envelope.data.commands, [
    "init",
    "list",
    "get",
    "search",
    "source",
    "snapshot",
    "update",
    "verify",
    "doctor",
    "adapter",
    "mcp",
  ]);
  assert.equal(envelope.data.globalOptions.length, 8);
  assert.equal(envelope.data.exitCodes.length, 7);
});

test("--json --version emits a valid version envelope on stdout", () => {
  const result = runBinary(["--json", "--version"]);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  const envelope = parseJson(result);
  assert.deepEqual(validateEnvelope(envelope), []);
  assert.deepEqual(envelope, {
    schemaVersion: "1",
    command: "version",
    ok: true,
    data: { name: "nuxt-skills", version: cliPackage.version },
  });
});

test("error envelopes from the binary validate against the schema", () => {
  for (const argv of [["--json", "frobnicate"], ["--json", "--bogus"], ["--bogus", "--json"]]) {
    const result = runBinary(argv);
    assert.equal(result.status, 2, argv.join(" "));
    const envelope = parseJson(result);
    assert.deepEqual(validateEnvelope(envelope), [], argv.join(" "));
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error.exitCode, 2);
  }
});

test("the same invocation is byte-identical across runs", () => {
  for (const argv of [["--help"], ["--json", "--help"], ["--json", "frobnicate"]]) {
    const first = runBinary(argv);
    const second = runBinary(argv);
    assert.equal(first.stdout, second.stdout, argv.join(" "));
    assert.equal(first.stderr, second.stderr, argv.join(" "));
    assert.equal(first.status, second.status, argv.join(" "));
  }
});

test("JSON output carries no host path, host name, platform or timestamp", () => {
  const sandbox = mkdtempSync(path.join(tmpdir(), "nuxt-skills-cli-"));
  try {
    const result = runBinary(["--json", "--help"], {
      cwd: sandbox,
      env: { HOME: sandbox, NUXT_SKILLS_HOME: sandbox, NUXT_SKILLS_SNAPSHOT: `sha256:${"b".repeat(64)}` },
    });
    assert.equal(result.status, 0);
    for (const value of [sandbox, process.env.HOME ?? "", tmpdir(), "linux", "darwin", "win32"]) {
      if (value.length > 0) assert.ok(!result.stdout.includes(value), `leaked ${value}`);
    }
    assert.doesNotMatch(result.stdout, /\d{4}-\d{2}-\d{2}T/);
    assert.doesNotMatch(result.stdout, /"(?:cwd|home|hostname|platform|timestamp)"/);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("importing the programmatic entry point performs no I/O", () => {
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `await import(${JSON.stringify(indexUrl)});`],
    { cwd: repoRoot, encoding: "utf8" },
  );
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "");
});

/* ------------------------------------------------------------------ */
/* packaging helpers                                                   */
/* ------------------------------------------------------------------ */

function npmInvocation() {
  const execPath = process.env.npm_execpath;
  if (execPath && execPath.endsWith(".js")) return { command: process.execPath, args: [execPath] };
  return { command: process.platform === "win32" ? "npm.cmd" : "npm", args: [] };
}

function runNpm(args, options = {}) {
  const invocation = npmInvocation();
  const result = spawnSync(invocation.command, [...invocation.args, ...args], {
    encoding: "utf8",
    timeout: 120_000,
    ...options,
  });
  if (result.error) throw result.error;
  assert.equal(
    result.status,
    0,
    `npm ${args.join(" ")} failed (${result.status}):\n${result.stdout}\n${result.stderr}`,
  );
  return result;
}

function packWorkspace(directory, destination) {
  const result = runNpm(["pack", "--json", "--pack-destination", destination, "--loglevel", "error"], {
    cwd: directory,
  });
  const parsed = JSON.parse(result.stdout);
  // npm 10 prints an array; npm 12 prints an object keyed by package name.
  const record = Array.isArray(parsed) ? parsed.at(-1) : Object.values(parsed).at(-1);
  const tarball = path.join(destination, record.filename);
  assert.ok(existsSync(tarball), `npm pack produced no tarball: ${result.stdout}`);
  return tarball;
}

function tarballEntries(tarball) {
  return execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean)
    .map((entry) => entry.replace(/^package\//, ""))
    .filter((entry) => entry.length > 0 && !entry.endsWith("/"))
    .sort(compareStrings);
}

function tarballFile(tarball, file) {
  return execFileSync("tar", ["-xzf", tarball, "-O", `package/${file}`], { encoding: "utf8" });
}

function expectedPackedEntries() {
  const distRoot = path.join(cliRoot, "dist");
  const distFiles = readdirSync(distRoot, { recursive: true })
    .map((entry) => posix(entry))
    .filter((entry) => entry.endsWith(".js") || entry.endsWith(".d.ts"))
    .map((entry) => `dist/${entry}`);
  return ["LICENSE", "README.md", "package.json", ...distFiles].sort(compareStrings);
}

function installedBin(prefix) {
  return path.join(prefix, "node_modules", ".bin", process.platform === "win32" ? "nuxt-skills.cmd" : "nuxt-skills");
}

function runInstalled(bin, args, options = {}) {
  const result = spawnSync(bin, args, {
    encoding: "utf8",
    timeout: 30_000,
    shell: process.platform === "win32",
    ...options,
  });
  if (result.error) throw result.error;
  return result;
}

function collectAbsolutePathStrings(value, trail = "$", found = []) {
  if (typeof value === "string") {
    if (/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(value)) found.push({ trail, value });
  } else if (Array.isArray(value)) {
    value.forEach((entry, index) => collectAbsolutePathStrings(entry, `${trail}[${index}]`, found));
  } else if (value !== null && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      collectAbsolutePathStrings(entry, `${trail}.${key}`, found);
    }
  }
  return found;
}

function assertPosixPaths(value, { requirePath = false } = {}) {
  const paths = collectAbsolutePathStrings(value);
  if (requirePath) assert.ok(paths.length > 0, "the envelope carries no absolute path to check");
  for (const { trail, value: serialized } of paths) {
    assert.ok(!serialized.includes("\\"), `${trail} is not POSIX: ${serialized}`);
  }
}

/* ------------------------------------------------------------------ */
/* packed tarball                                                      */
/* ------------------------------------------------------------------ */

test("the packed CLI tarball is clean, installable and runs from the prefix", { timeout: 300_000 }, async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "nuxt-skills-pack-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const packDir = path.join(root, "pack");
  mkdirSync(packDir);

  assert.ok(existsSync(binaryPath), "npm test must build packages/cli before packing");
  const cliTarball = packWorkspace(cliRoot, packDir);
  const coreTarball = packWorkspace(path.join(repoRoot, "packages", "core"), packDir);
  const mcpTarball = packWorkspace(path.join(repoRoot, "packages", "mcp"), packDir);
  const adaptersTarball = packWorkspace(path.join(repoRoot, "packages", "adapters"), packDir);
  const contentTarball = packWorkspace(path.join(repoRoot, "packages", "content"), packDir);

  await t.test("contains exactly the intended files", () => {
    const entries = tarballEntries(cliTarball);
    assert.deepEqual(
      entries,
      expectedPackedEntries(),
      "the tarball contents changed; update the files field and documentation",
    );
    const forbidden = entries.filter(
      (entry) =>
        /^(?:test|test-support|src|contracts|docs|scripts)\//.test(entry) ||
        /(?:^|\/)(?:test|tests|fixtures)(?:\/|$)/.test(entry) ||
        entry === "tsconfig.json" ||
        entry.endsWith(".map") ||
        entry.endsWith(".mjs") ||
        entry.endsWith(".tsbuildinfo") ||
        (entry.endsWith(".ts") && !entry.endsWith(".d.ts")),
    );
    assert.deepEqual(forbidden, [], `the tarball ships internal files: ${forbidden.join(", ")}`);
    assert.equal(tarballFile(cliTarball, "dist/main.js").split("\n", 1)[0], "#!/usr/bin/env node");
  });

  await t.test("package metadata is publishable and matches the workspace", () => {
    const packed = JSON.parse(tarballFile(cliTarball, "package.json"));
    assert.equal(packed.name, "@nuxt-skills/cli");
    assert.equal(packed.version, cliPackage.version);
    assert.notEqual(packed.private, true, "the published package must not be private");
    assert.equal(packed.type, "module");
    assert.equal(packed.engines?.node, ">=22");
    assert.deepEqual(packed.bin, { "nuxt-skills": "./dist/main.js" });
    assert.equal(packed.main, "./dist/index.js");
    assert.equal(packed.types, "./dist/index.d.ts");
    assert.equal(packed.exports?.["."]?.import, "./dist/index.js");
    assert.equal(packed.exports?.["."]?.types, "./dist/index.d.ts");
    assert.equal(packed.exports?.["./package.json"], "./package.json");
    assert.deepEqual(packed.files, ["dist", "!dist/**/*.map", "README.md", "LICENSE"]);
    assert.equal(packed.publishConfig?.access, "public");
    assert.equal(packed.license, "MIT");
    assert.equal(packed.repository?.directory, "packages/cli");
    assert.deepEqual(packed.dependencies, {
      "@nuxt-skills/adapters": adaptersPackage.version,
      "@nuxt-skills/content": contentPackage.version,
      "@nuxt-skills/core": corePackage.version,
      "@nuxt-skills/mcp": mcpPackage.version,
    });
    assert.equal(packed.devDependencies, undefined);
  });

  await t.test("installs into a temporary prefix and exposes a working bin", async () => {
    const prefix = path.join(root, "prefix");
    const home = path.join(root, "home");
    const project = path.join(root, "project");
    mkdirSync(home);
    mkdirSync(project);
    runNpm(
      [
        "install",
        "--prefix",
        prefix,
        "--no-audit",
        "--no-fund",
        "--ignore-scripts",
        "--no-package-lock",
        "--offline",
        coreTarball,
        contentTarball,
        mcpTarball,
        adaptersTarball,
        cliTarball,
      ],
      { cwd: root, env: { ...process.env, HOME: home } },
    );

    const bin = installedBin(prefix);
    assert.ok(existsSync(bin), `the install did not expose ${bin}`);
    const realPrefix = realpathSync(prefix);
    const realBin = realpathSync(bin);
    assert.ok(realBin.startsWith(realPrefix + path.sep), `the bin escapes the prefix: ${realBin}`);
    assert.ok(!realBin.startsWith(realpathSync(repoRoot) + path.sep), `the bin resolves the workspace: ${realBin}`);
    const realCore = realpathSync(path.join(prefix, "node_modules", "@nuxt-skills", "core"));
    assert.ok(realCore.startsWith(realPrefix + path.sep), `the core escapes the prefix: ${realCore}`);
    const realMcp = realpathSync(path.join(prefix, "node_modules", "@nuxt-skills", "mcp"));
    assert.ok(realMcp.startsWith(realPrefix + path.sep), `the mcp escapes the prefix: ${realMcp}`);
    const realAdapters = realpathSync(path.join(prefix, "node_modules", "@nuxt-skills", "adapters"));
    assert.ok(realAdapters.startsWith(realPrefix + path.sep), `the adapters escape the prefix: ${realAdapters}`);
    const realContent = realpathSync(path.join(prefix, "node_modules", "@nuxt-skills", "content"));
    assert.ok(realContent.startsWith(realPrefix + path.sep), `the content escapes the prefix: ${realContent}`);

    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      NUXT_SKILLS_HOME: home,
      NUXT_SKILLS_SNAPSHOT: "",
      XDG_CONFIG_HOME: path.join(home, ".config"),
    };

    const help = runInstalled(bin, ["--help"], { cwd: project, env });
    assert.equal(help.status, 0, help.stderr);
    assert.equal(help.stderr, "");
    assert.equal(help.stdout.split("\n", 1)[0], `nuxt-skills ${cliPackage.version}`);
    assert.match(help.stdout, /Usage: nuxt-skills \[global options\] <command> \[command options\]/);

    const version = runInstalled(bin, ["--version"], { cwd: project, env });
    assert.equal(version.status, 0, version.stderr);
    assert.equal(version.stderr, "");
    assert.equal(version.stdout, `nuxt-skills ${cliPackage.version}\n`);

    const installed = await import(
      pathToFileURL(path.join(prefix, "node_modules", "@nuxt-skills", "cli", "dist", "index.js")).href
    );
    const helpJson = runInstalled(bin, ["--json", "--help"], { cwd: project, env });
    assert.equal(helpJson.status, 0, helpJson.stderr);
    const helpEnvelope = JSON.parse(helpJson.stdout);
    assert.deepEqual(installed.validateEnvelope(helpEnvelope), []);
    assert.equal(helpEnvelope.data.version, cliPackage.version);

    const snapshotId = buildSnapshot({ corpusRoot: FIXTURE_CORPUS, storeDir: path.join(home, "snapshots") }).id;
    const init = runInstalled(bin, ["--json", "init", "--snapshot", snapshotId], { cwd: project, env });
    assert.equal(init.status, 0, init.stderr);
    assert.equal(init.stderr, "");
    const initEnvelope = JSON.parse(init.stdout);
    assert.deepEqual(installed.validateEnvelope(initEnvelope), []);
    assert.equal(initEnvelope.command, "init");
    assert.equal(initEnvelope.snapshotId, snapshotId);
    assert.equal(initEnvelope.data.home, posix(home));
    assert.equal(initEnvelope.data.snapshotStore, posix(path.join(home, "snapshots")));
    assert.equal(initEnvelope.data.configFile, posix(path.join(project, "nuxt-skills.toml")));
    assert.equal(initEnvelope.data.sessionFile, posix(path.join(project, ".nuxt-skills", "session.json")));
    assertPosixPaths(initEnvelope, { requirePath: true });

    const list = runInstalled(bin, ["--json", "list", "--kind", "skill"], { cwd: project, env });
    assert.equal(list.status, 0, list.stderr);
    const listEnvelope = JSON.parse(list.stdout);
    assert.deepEqual(installed.validateEnvelope(listEnvelope), []);
    assert.equal(listEnvelope.snapshotId, snapshotId);
    assert.ok(listEnvelope.data.items.length > 0, "the installed CLI listed no skill");
    assertPosixPaths(listEnvelope);

    // The installed CLI starts the installed MCP server over stdio: the
    // workspace dependency resolves inside the prefix, not from the repo.
    const mcpInput =
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }) +
      "\n" +
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }) +
      "\n";
    const mcp = runInstalled(bin, ["mcp"], { cwd: project, env, input: mcpInput });
    assert.equal(mcp.status, 0, mcp.stderr);
    assert.equal(mcp.stderr, "");
    const mcpLines = mcp.stdout.trimEnd().split("\n").map((line) => JSON.parse(line));
    assert.equal(mcpLines.length, 2);
    assert.equal(mcpLines[0].result.serverInfo.name, "nuxt-skills");
    assert.equal(mcpLines[0].result.protocolVersion, "2025-11-25");
    assert.deepEqual(mcpLines[1].result, {});

    if (process.platform === "win32") {
      t.diagnostic("the backslash-in-home case is skipped because a backslash is a separator on Windows");
    } else {
      // A literal backslash is a legal directory character on Linux, so this
      // executes the Windows normalization branch of every serialization site.
      const winHome = path.join(root, "home\\win");
      const winProject = path.join(root, "project-win");
      mkdirSync(winHome);
      mkdirSync(winProject);
      const winEnv = { ...env, HOME: winHome, USERPROFILE: winHome, NUXT_SKILLS_HOME: winHome };
      const winSnapshot = buildSnapshot({ corpusRoot: FIXTURE_CORPUS, storeDir: path.join(winHome, "snapshots") }).id;
      const winInit = runInstalled(bin, ["--json", "init", "--snapshot", winSnapshot], { cwd: winProject, env: winEnv });
      assert.equal(winInit.status, 0, winInit.stderr);
      assert.ok(!winInit.stdout.includes("\\"), "a serialized path kept a native backslash");
      const winEnvelope = JSON.parse(winInit.stdout);
      assert.deepEqual(installed.validateEnvelope(winEnvelope), []);
      assert.equal(winEnvelope.data.home, winHome.replace(/\\/g, "/"));
      assert.equal(winEnvelope.data.snapshotStore, path.join(winHome, "snapshots").replace(/\\/g, "/"));
      assertPosixPaths(winEnvelope, { requirePath: true });
    }

    // The acceptance path: a clean install of the published tarballs only,
    // with no configured snapshot, installs the bundled content and answers a
    // query offline.
    const bundledHome = path.join(root, "home-bundled");
    const bundledProject = path.join(root, "project-bundled");
    mkdirSync(bundledHome);
    mkdirSync(bundledProject);
    const bundledEnv = {
      ...env,
      HOME: bundledHome,
      USERPROFILE: bundledHome,
      NUXT_SKILLS_HOME: bundledHome,
      XDG_CONFIG_HOME: path.join(bundledHome, ".config"),
    };
    const content = verifySnapshot({
      directory: path.join(prefix, "node_modules", "@nuxt-skills", "content", "snapshot"),
    });
    const bundledInit = runInstalled(bin, ["--json", "init"], { cwd: bundledProject, env: bundledEnv });
    assert.equal(bundledInit.status, 0, bundledInit.stderr);
    const bundledEnvelope = JSON.parse(bundledInit.stdout);
    assert.deepEqual(installed.validateEnvelope(bundledEnvelope), []);
    assert.equal(bundledEnvelope.snapshotId, content.id, "init pins the bundled canonical snapshot");
    const search = runInstalled(bin, ["--json", "search", "route middleware"], {
      cwd: bundledProject,
      env: bundledEnv,
    });
    assert.equal(search.status, 0, search.stderr);
    const searchEnvelope = JSON.parse(search.stdout);
    assert.deepEqual(installed.validateEnvelope(searchEnvelope), []);
    assert.ok(
      searchEnvelope.data.hits.some((hit) => hit.documentId === "skills/nuxt-routing/SKILL.md"),
      JSON.stringify(searchEnvelope.data.hits),
    );
  });
});

/* ------------------------------------------------------------------ */
/* path serialization across platforms                                 */
/* ------------------------------------------------------------------ */

test("toPosixPath serializes win32-style paths with forward slashes", () => {
  assert.equal(path.win32.sep, "\\", "the fixture must be native Windows style");
  const drivePath = path.win32.join("C:\\Users\\enerby", "Github_Proyectos", ".nuxt-skills", "session.json");
  assert.ok(drivePath.includes("\\"), "path.win32.join must produce backslashes");
  const cases = [
    [drivePath, "C:/Users/enerby/Github_Proyectos/.nuxt-skills/session.json"],
    [path.win32.join("D:\\", "a", "b"), "D:/a/b"],
    ["C:\\", "C:/"],
    ["C:\\dir\\", "C:/dir/"],
    ["\\\\server\\share\\dir", "//server/share/dir"],
    ["mixed/separators\\here", "mixed/separators/here"],
    [".\\relative\\file", "./relative/file"],
    ["already/posix", "already/posix"],
  ];
  for (const [input, expected] of cases) {
    const output = toPosixPath(input);
    assert.equal(output, expected, input);
    assert.ok(!output.includes("\\"), `${input} kept a backslash`);
  }
  assert.throws(() => toPosixPath(""), /path must be a non-empty string/);
});

test("no CLI serialization site interpolates native path separators", () => {
  const NATIVE_SEPARATOR = path.win32.sep;
  const srcRoot = path.join(cliRoot, "src");
  const files = readdirSync(srcRoot, { recursive: true })
    .map((entry) => path.join(srcRoot, entry))
    .filter((file) => file.endsWith(".ts"));
  assert.ok(files.length >= 5);
  const violations = [];
  for (const file of files) {
    const where = posix(path.relative(repoRoot, file));
    const code = readFileSync(file, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
      .split("\n")
      .map((line) => line.replace(/\/\/.*$/, ""));
    code.forEach((line, index) => {
      const at = `${where}:${index + 1}`;
      if (/\bsep\b/.test(line)) violations.push(`${at}: native sep identifier`);
      if (/\bpath\.win32\b/.test(line)) violations.push(`${at}: path.win32`);
      // A Windows separator in source is a doubled backslash (a single one is
      // an escape such as \n). The only allowed pair is the POSIX shell quote
      // in doctor.ts.
      if (line.includes(NATIVE_SEPARATOR + NATIVE_SEPARATOR) && !/replace\(\/'\/g/.test(line)) {
        violations.push(`${at}: native separator literal`);
      }
    });
  }
  assert.deepEqual(violations, []);
});

test("the declared bin target is the built entry point", () => {
  // npm links the workspace bin only when its target exists at install time, so a
  // fresh checkout runs it as `node packages/cli/dist/main.js` (or `npm exec -w
  // @nuxt-skills/cli -- nuxt-skills`); the link itself is not part of the contract.
  assert.equal(cliPackage.bin?.["nuxt-skills"], "./dist/main.js");
  assert.ok(existsSync(path.resolve(cliRoot, cliPackage.bin["nuxt-skills"])));
});

/* ------------------------------------------------------------------ */
/* stream failure behavior                                             */
/* ------------------------------------------------------------------ */

function waitForExit(child, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("the CLI did not exit within the bounded timeout"));
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

function spawnWithClosedStdout(env = {}) {
  const child = spawn(process.execPath, [binaryPath, "--help"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  child.stdout.destroy();
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  return { child, stderr: () => stderr };
}

test("a closed stdout pipe exits 1 with no stack", async () => {
  const { child, stderr } = spawnWithClosedStdout();
  const { code, signal } = await waitForExit(child);
  assert.equal(code, 1);
  assert.equal(signal, null);
  assert.equal(stderr(), "");
});

test("a closed stdout pipe shows the stack only with NUXT_SKILLS_DEBUG=1", async () => {
  const { child, stderr } = spawnWithClosedStdout({ NUXT_SKILLS_DEBUG: "1" });
  const { code } = await waitForExit(child);
  assert.equal(code, 1);
  assert.match(stderr(), /EPIPE/);
  assert.match(stderr(), /\n\s+at /);
});

test("a full stdout device exits 1 with no stack", (t) => {
  if (!existsSync("/dev/full")) return t.skip("/dev/full is not available on this platform");
  const fd = openSync("/dev/full", "w");
  try {
    const result = spawnSync(process.execPath, [binaryPath, "--help"], {
      stdio: ["ignore", fd, "pipe"],
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(result.status, 1);
    assert.equal(result.signal, null);
    assert.equal(result.stderr, "");
  } finally {
    closeSync(fd);
  }
});

test("NUXT_SKILLS_DEBUG=1 with a full stderr exits 1 instead of looping", (t) => {
  if (!existsSync("/dev/full")) return t.skip("/dev/full is not available on this platform");
  const fd = openSync("/dev/full", "w");
  try {
    const result = spawnSync(process.execPath, [binaryPath, "--bogus"], {
      stdio: ["ignore", "pipe", fd],
      encoding: "utf8",
      timeout: 15_000,
      env: { ...process.env, NUXT_SKILLS_DEBUG: "1" },
    });
    assert.equal(result.status, 1);
    assert.equal(result.signal, null);
    assert.ok(!result.stdout.includes("at "), "no stack on stdout");
  } finally {
    closeSync(fd);
  }
});

test("NUXT_SKILLS_DEBUG=1 with both streams full exits 1 instead of looping", (t) => {
  if (!existsSync("/dev/full")) return t.skip("/dev/full is not available on this platform");
  const out = openSync("/dev/full", "w");
  const err = openSync("/dev/full", "w");
  try {
    const result = spawnSync(process.execPath, [binaryPath, "--help"], {
      stdio: ["ignore", out, err],
      encoding: "utf8",
      timeout: 15_000,
      env: { ...process.env, NUXT_SKILLS_DEBUG: "1" },
    });
    assert.equal(result.status, 1);
    assert.equal(result.signal, null);
  } finally {
    closeSync(out);
    closeSync(err);
  }
});

test("NUXT_SKILLS_DEBUG=1 with a destroyed stderr pipe exits 1 within the bound", async () => {
  const child = spawn(process.execPath, [binaryPath, "--bogus"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NUXT_SKILLS_DEBUG: "1" },
  });
  child.stderr.destroy();
  child.stdout.resume();
  const { code, signal } = await waitForExit(child);
  assert.equal(code, 1);
  assert.equal(signal, null);
});
