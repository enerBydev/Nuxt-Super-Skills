import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import eslintConfig from "../eslint.config.js";
import { verifyEngines } from "../scripts/verify-engines.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(path.join(repoRoot, file), "utf8");
const readJson = (file) => JSON.parse(read(file));

const packageJson = readJson("package.json");
const corePackageJson = readJson("packages/core/package.json");
const cliPackageJson = readJson("packages/cli/package.json");
const mcpPackageJson = readJson("packages/mcp/package.json");
const adaptersPackageJson = readJson("packages/adapters/package.json");
const contentPackageJson = readJson("packages/content/package.json");
const lockfile = readJson("package-lock.json");
const baseTsconfig = readJson("tsconfig.base.json");

const REQUIRED_SCRIPTS = [
  "build",
  "test",
  "typecheck",
  "lint",
  "docs:audit",
  "docs:audit:public",
  "docs:audit:strict",
];
const STRICT_FLAGS = ["strict", "noUncheckedIndexedAccess", "exactOptionalPropertyTypes"];

// Workspace-internal packages are linked from this repository, not installed
// from a registry, so they are not production dependencies of the workspace.
function productionDependencyViolations(pkg, workspacePackages = new Set()) {
  const violations = [];
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies", "bundledDependencies"]) {
    const value = pkg[field];
    if (value === undefined) continue;
    if (typeof value !== "object" || value === null) {
      violations.push(`${field} must be an object`);
      continue;
    }
    const external = Object.keys(value).filter((name) => !workspacePackages.has(name));
    if (external.length > 0) violations.push(`${field} must only contain workspace packages`);
  }
  return violations;
}

function toolchainPolicyViolations(pkg) {
  const violations = productionDependencyViolations(pkg);
  if (pkg.private !== true) violations.push("the root package must be private");
  if (pkg.type !== "module") violations.push("the workspace must be ESM (type: module)");
  if (pkg.engines?.node !== ">=22") violations.push("engines.node must be >=22");
  if (!Array.isArray(pkg.workspaces) || !pkg.workspaces.includes("packages/*")) {
    violations.push("workspaces must include packages/*");
  }
  for (const script of REQUIRED_SCRIPTS) {
    if (typeof pkg.scripts?.[script] !== "string") violations.push(`missing script ${script}`);
  }
  if (pkg.scripts?.test !== "npm run build && node --test") {
    violations.push("the test script must build the workspace before running node --test");
  }
  const devDependencies = pkg.devDependencies ?? {};
  if (Object.keys(devDependencies).length === 0) violations.push("development dependencies are required");
  for (const [name, version] of Object.entries(devDependencies)) {
    if (!/^\d+\.\d+\.\d+$/.test(version)) violations.push(`${name} must be pinned exactly, got ${version}`);
  }
  return violations;
}

function lockfilePolicyViolations(lock) {
  const violations = [];
  if (lock.lockfileVersion !== 3) violations.push("lockfileVersion must be 3");
  const root = lock.packages?.[""];
  if (!root) {
    violations.push("the lockfile has no root package entry");
  } else {
    for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
      const value = root[field];
      if (value && Object.keys(value).length > 0) violations.push(`the lockfile root declares production ${field}`);
    }
  }
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    if (key === "") continue;
    const workspacePackage = key.startsWith("packages/") && !key.includes("node_modules");
    if (entry.dev !== true && entry.link !== true && !workspacePackage) {
      violations.push(`${key} is not a development-only dependency`);
    }
  }
  return violations;
}

function workspaceTestScriptViolations(script, label) {
  if (typeof script !== "string") return [`the ${label} package must declare a test script`];
  const violations = [];
  if (script !== "npm run build && node --test") {
    violations.push(`the ${label} test script must build, then run bare node --test`);
  }
  if (/node --test\s+test\/?/.test(script)) {
    violations.push(`the ${label} test script must not pass a directory argument to node --test`);
  }
  return violations;
}

function tsconfigPolicyViolations(config) {
  const options = config.compilerOptions ?? {};
  return STRICT_FLAGS.filter((flag) => options[flag] !== true).map((flag) => `${flag} must be true`);
}

function npmrcPolicyViolations(text) {
  const settings = new Map(
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#") && line.includes("="))
      .map((line) => {
        const index = line.indexOf("=");
        return [line.slice(0, index).trim(), line.slice(index + 1).trim()];
      }),
  );
  const violations = [];
  for (const [key, value] of [
    ["engine-strict", "true"],
    ["save-exact", "true"],
    ["package-lock", "true"],
    ["ignore-scripts", "true"],
  ]) {
    if (settings.get(key) !== value) violations.push(`.npmrc must set ${key}=${value}`);
  }
  return violations;
}

test("the root package declares a pinned development-only workspace toolchain", () => {
  assert.deepEqual(toolchainPolicyViolations(packageJson), []);
});

test("the core package has no runtime dependencies and ships built output", () => {
  assert.deepEqual(productionDependencyViolations(corePackageJson), []);
  assert.equal(corePackageJson.engines?.node, ">=22");
  assert.equal(corePackageJson.type, "module");
  assert.match(corePackageJson.exports?.["."]?.import ?? "", /^\.\/dist\//);
  assert.ok(corePackageJson.files?.includes("dist"));
});

test("the lockfile contains no production dependency", () => {
  assert.deepEqual(lockfilePolicyViolations(lockfile), []);
});

test("the core workspace test script builds and runs bare node --test", () => {
  assert.deepEqual(workspaceTestScriptViolations(corePackageJson.scripts?.test, "core"), []);
});

test("the cli workspace test script builds and runs bare node --test", () => {
  assert.deepEqual(workspaceTestScriptViolations(cliPackageJson.scripts?.test, "cli"), []);
});

test("the mcp workspace test script builds and runs bare node --test", () => {
  assert.deepEqual(workspaceTestScriptViolations(mcpPackageJson.scripts?.test, "mcp"), []);
});

test("the adapters workspace test script builds and runs bare node --test", () => {
  assert.deepEqual(workspaceTestScriptViolations(adaptersPackageJson.scripts?.test, "adapters"), []);
});

test("the workspace test policy rejects the old directory argument", () => {
  const violations = workspaceTestScriptViolations("node --test test/", "core");
  assert.ok(violations.some((violation) => /directory argument/.test(violation)), violations.join("; "));
});

test("the cli package depends only on the workspace core, content, MCP and adapters packages and ships the nuxt-skills bin", () => {
  assert.deepEqual(
    productionDependencyViolations(
      cliPackageJson,
      new Set([
        "@nuxt-skills/core",
        "@nuxt-skills/content",
        "@nuxt-skills/mcp",
        "@nuxt-skills/adapters",
      ]),
    ),
    [],
  );
  assert.deepEqual(cliPackageJson.dependencies, {
    "@nuxt-skills/adapters": adaptersPackageJson.version,
    "@nuxt-skills/content": contentPackageJson.version,
    "@nuxt-skills/core": corePackageJson.version,
    "@nuxt-skills/mcp": mcpPackageJson.version,
  });
  assert.notEqual(cliPackageJson.private, true, "the CLI package must be publishable");
  assert.equal(cliPackageJson.type, "module");
  assert.equal(cliPackageJson.engines?.node, ">=22");
  assert.deepEqual(cliPackageJson.bin, { "nuxt-skills": "./dist/main.js" });
  for (const [name, version] of Object.entries(cliPackageJson.devDependencies ?? {})) {
    assert.match(version, /^\d+\.\d+\.\d+$/, name);
  }
});

test("the content package has no runtime dependency and ships the snapshot with its entry point", () => {
  assert.deepEqual(productionDependencyViolations(contentPackageJson), []);
  assert.notEqual(contentPackageJson.private, true, "the content package must be publishable");
  assert.equal(contentPackageJson.type, "module");
  assert.equal(contentPackageJson.engines?.node, ">=22");
  assert.match(contentPackageJson.exports?.["."]?.import ?? "", /^\.\/dist\//);
  assert.ok(contentPackageJson.files?.includes("dist"));
  assert.ok(contentPackageJson.files?.includes("snapshot"));
});

test("the mcp package has no external runtime dependency and ships built output", () => {
  assert.deepEqual(productionDependencyViolations(mcpPackageJson, new Set(["@nuxt-skills/core"])), []);
  assert.equal(mcpPackageJson.engines?.node, ">=22");
  assert.equal(mcpPackageJson.type, "module");
  assert.match(mcpPackageJson.exports?.["."]?.import ?? "", /^\.\/dist\//);
  assert.ok(mcpPackageJson.files?.includes("dist"));
});

test("the adapters package has no runtime dependency and ships built output", () => {
  assert.deepEqual(productionDependencyViolations(adaptersPackageJson), []);
  assert.equal(adaptersPackageJson.engines?.node, ">=22");
  assert.equal(adaptersPackageJson.type, "module");
  assert.match(adaptersPackageJson.exports?.["."]?.import ?? "", /^\.\/dist\//);
  assert.ok(adaptersPackageJson.files?.includes("dist"));
  assert.equal(adaptersPackageJson.devDependencies, undefined);
});

test("the shared TypeScript config is strict", () => {
  assert.deepEqual(tsconfigPolicyViolations(baseTsconfig), []);
  assert.equal(baseTsconfig.compilerOptions?.types?.length, 0);
});

test(".npmrc keeps installs reproducible and script-free", () => {
  assert.deepEqual(npmrcPolicyViolations(read(".npmrc")), []);
});

test("editor and git normalization defaults are LF and UTF-8", () => {
  const editorconfig = read(".editorconfig");
  for (const expected of ["root = true", "charset = utf-8", "end_of_line = lf", "insert_final_newline = true"]) {
    assert.ok(editorconfig.includes(expected), `missing ${expected}`);
  }
  const gitattributes = read(".gitattributes");
  assert.ok(gitattributes.includes("* text=auto eol=lf"));
  assert.ok(gitattributes.includes("package-lock.json text eol=lf"));
});

test("the core package keeps a behavioral test against the built output", () => {
  const source = read("packages/core/test/public-api.test.mjs");
  assert.match(source, /from "\.\.\/dist\/index\.js"/);
});

test("generated build output exists, is ignored and is not tracked", () => {
  const distIndex = path.join(repoRoot, "packages/core/dist/index.js");
  assert.ok(existsSync(distIndex), "npm test must build packages/core before testing");
  assert.equal(execFileSync("git", ["ls-files", "packages/core/dist"], { cwd: repoRoot, encoding: "utf8" }).trim(), "");
  assert.doesNotThrow(() =>
    execFileSync("git", ["check-ignore", "-q", "packages/core/dist/index.js"], { cwd: repoRoot }),
  );
});

async function lintWithConfig(config, files) {
  const eslint = new ESLint({ cwd: repoRoot, overrideConfigFile: true, overrideConfig: config });
  return eslint.lintFiles(files);
}

function lintCoverageViolations(results) {
  return results.flatMap((result) => {
    const relative = path.relative(repoRoot, result.filePath);
    if (result.errorCount === 0 && result.warningCount === 0) return [];
    const messages = result.messages.map((message) => `${relative}:${message.line ?? 0} ${message.message}`);
    return messages.length > 0 ? messages : [`${relative}: errors=${result.errorCount} warnings=${result.warningCount}`];
  });
}

test("eslint covers the core source and the test suite without ignored-file warnings", async () => {
  const files = ["packages/core/src/index.ts", "test/toolchain.test.mjs"];
  const results = await lintWithConfig(eslintConfig, files);
  assert.deepEqual(results.map((result) => path.relative(repoRoot, result.filePath)).sort(), [...files].sort());
  assert.deepEqual(lintCoverageViolations(results), []);
});

for (const [label, ignorePattern, file] of [
  ["the test suite", "test/**", "test/toolchain.test.mjs"],
  ["the core source", "packages/core/src/**", "packages/core/src/index.ts"],
]) {
  test(`the eslint coverage guard rejects ignoring ${label}`, async () => {
    const results = await lintWithConfig([{ ignores: [ignorePattern] }, ...eslintConfig], [file]);
    const violations = lintCoverageViolations(results);
    assert.ok(violations.some((violation) => /ignored/i.test(violation)), violations.join("; "));
  });
}

test("eslint reports real errors inside the core package", async () => {
  const eslint = new ESLint({ cwd: repoRoot });
  const [result] = await eslint.lintText("export const value: any = 1;\n", {
    filePath: "packages/core/src/probe.ts",
  });
  assert.ok(result.errorCount > 0, "a type error inside packages/core must be reported");
});

test("eslint ignores generated output but not canonical source", async () => {
  const eslint = new ESLint({ cwd: repoRoot });
  assert.equal(await eslint.isPathIgnored("packages/core/dist/index.js"), true);
  assert.equal(await eslint.isPathIgnored("packages/core/src/index.ts"), false);
  assert.equal(await eslint.isPathIgnored("packages/core/test/public-api.test.mjs"), false);
  assert.equal(await eslint.isPathIgnored("test/toolchain.test.mjs"), false);
});

test("npm test -w @nuxt-skills/core runs the core tests after deleting dist", () => {
  const workspace = mkdtempSync(path.join(tmpdir(), "nuxt-skills-core-workspace-"));
  try {
    const coreSource = path.join(repoRoot, "packages/core");
    cpSync(coreSource, path.join(workspace, "packages/core"), {
      recursive: true,
      filter: (source) => path.relative(coreSource, source).split(path.sep)[0] !== "dist",
    });
    cpSync(path.join(repoRoot, "tsconfig.base.json"), path.join(workspace, "tsconfig.base.json"));
    writeFileSync(
      path.join(workspace, "package.json"),
      JSON.stringify({ name: "workspace-regression", private: true, workspaces: ["packages/*"] }),
    );
    symlinkSync(path.join(repoRoot, "node_modules"), path.join(workspace, "node_modules"), "dir");
    assert.equal(existsSync(path.join(workspace, "packages/core/dist")), false);
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const output = execFileSync(npm, ["test", "-w", "@nuxt-skills/core"], { cwd: workspace, encoding: "utf8", env });
    const count = (label) => Number(new RegExp(`(?:#|ℹ) ${label} (\\d+)`).exec(output)?.[1]);
    assert.ok(count("pass") >= 4, `expected at least 4 passing core tests, got: ${output}`);
    assert.equal(count("fail"), 0, output);
    assert.ok(existsSync(path.join(workspace, "packages/core/dist/index.js")), "the workspace script must build dist");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("the engine verification accepts supported versions and rejects invalid ones", () => {
  assert.doesNotThrow(() =>
    verifyEngines({ engines: { node: ">=22" }, nodeVersion: "v22.15.0", engineStrict: true }),
  );
  assert.doesNotThrow(() =>
    verifyEngines({ engines: { node: ">=22" }, nodeVersion: "v24.22.3", engineStrict: true }),
  );
  assert.throws(
    () => verifyEngines({ engines: { node: ">=20" }, nodeVersion: "v22.15.0", engineStrict: true }),
    /engines\.node/,
  );
  assert.throws(
    () => verifyEngines({ engines: { node: ">=22" }, nodeVersion: "v20.20.2", engineStrict: true }),
    /Node\.js >=22/,
  );
  assert.throws(
    () => verifyEngines({ engines: { node: ">=22" }, nodeVersion: "not-a-version", engineStrict: true }),
    /Node\.js >=22/,
  );
  assert.throws(
    () => verifyEngines({ engines: { node: ">=22" }, nodeVersion: "v22.15.0", engineStrict: false }),
    /engine-strict/,
  );
});

test("the engine verification script runs from the command line", () => {
  assert.doesNotThrow(() =>
    execFileSync(process.execPath, ["scripts/verify-engines.mjs"], { cwd: repoRoot, encoding: "utf8" }),
  );
});

test("the toolchain policy rejects a production dependency", () => {
  const mutated = { ...packageJson, dependencies: { "left-pad": "1.3.0" } };
  assert.match(toolchainPolicyViolations(mutated).join("; "), /dependencies/);
});

test("the toolchain policy rejects an unpinned development dependency", () => {
  const mutated = {
    ...packageJson,
    devDependencies: { ...packageJson.devDependencies, eslint: "^10.17.0" },
  };
  assert.match(toolchainPolicyViolations(mutated).join("; "), /pinned exactly/);
});

test("the toolchain policy rejects a missing Node engine", () => {
  const mutated = { ...packageJson, engines: {} };
  assert.match(toolchainPolicyViolations(mutated).join("; "), />=22/);
});

test("the toolchain policy rejects a test script that skips the build", () => {
  const mutated = { ...packageJson, scripts: { ...packageJson.scripts, test: "node --test" } };
  assert.match(toolchainPolicyViolations(mutated).join("; "), /build the workspace/);
});

test("the lockfile policy rejects an unmarked production package", () => {
  const mutated = structuredClone(lockfile);
  mutated.packages["node_modules/left-pad"] = { version: "1.3.0", license: "MIT" };
  assert.match(lockfilePolicyViolations(mutated).join("; "), /node_modules\/left-pad/);
});

for (const flag of STRICT_FLAGS) {
  test(`the TypeScript policy rejects removing ${flag}`, () => {
    const mutated = {
      ...baseTsconfig,
      compilerOptions: { ...baseTsconfig.compilerOptions, [flag]: false },
    };
    assert.ok(tsconfigPolicyViolations(mutated).some((violation) => violation.includes(flag)));
  });
}

for (const setting of ["engine-strict", "save-exact", "ignore-scripts"]) {
  test(`the npm policy rejects removing ${setting}`, () => {
    const mutated = read(".npmrc")
      .split("\n")
      .filter((line) => !line.startsWith(`${setting}=`))
      .join("\n");
    assert.ok(npmrcPolicyViolations(mutated).some((violation) => violation.includes(setting)));
  });
}
