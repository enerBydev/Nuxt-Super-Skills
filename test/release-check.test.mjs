import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CHECKSUMS_FILE,
  PUBLISH_ORDER_FILE,
  checksumViolations,
  checksumsFor,
  isSemver,
  main,
  npmCommand,
  packRelease,
  requiredTarballEntries,
  publishOrder,
  publishablePackages,
  readWorkspacePackages,
  releaseViolations,
  sha256,
  tarballViolations,
  treeViolations,
  writeChecksums,
} from "../scripts/release-check.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rootPackage = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
const packages = readWorkspacePackages(repoRoot);
const version = rootPackage.version;

function workspaceCopy(packageName, mutate) {
  return packages.map((entry) =>
    entry.manifest.name === packageName
      ? { ...entry, manifest: mutate(structuredClone(entry.manifest)) }
      : entry,
  );
}

test("SemVer 2.0.0 is accepted and malformed versions are rejected", () => {
  for (const valid of ["0.0.0", "1.2.3", "10.20.30", "1.0.0-rc.1", "1.0.0+build.5", "1.0.0-alpha.1+build.5"]) {
    assert.equal(isSemver(valid), true, valid);
  }
  for (const invalid of ["", "v1.2.3", "1.2", "1.2.3.4", "01.2.3", "1.02.3", "1.2.03", "1.2.3-", "1.2.3+", "latest"]) {
    assert.equal(isSemver(invalid), false, invalid);
  }
});

test("the real workspace satisfies the release metadata policy", () => {
  assert.deepEqual(releaseViolations({ version, rootPackage, packages }), []);
  assert.equal(publishablePackages(packages).length, 5, "core, content, cli, mcp and adapters are publishable");
});

test("the release version must match the root and every publishable package", () => {
  const violations = releaseViolations({ version: "9.9.9", rootPackage, packages });
  assert.ok(violations.some((violation) => violation.includes("root package.json")), violations.join("; "));
  for (const name of ["@nuxt-skills/core", "@nuxt-skills/content", "@nuxt-skills/cli", "@nuxt-skills/mcp", "@nuxt-skills/adapters"]) {
    assert.ok(violations.some((violation) => violation.includes(name)), name + ": " + violations.join("; "));
  }
});

test("an internal dependency range must equal the release version", () => {
  const mutated = workspaceCopy("@nuxt-skills/cli", (manifest) => {
    manifest.dependencies["@nuxt-skills/core"] = "0.0.1";
    return manifest;
  });
  const violations = releaseViolations({ version, rootPackage, packages: mutated });
  assert.ok(violations.some((violation) => violation.includes("@nuxt-skills/core")), violations.join("; "));
});

test("missing files, exports, engines or public access are violations", () => {
  for (const [field, mutate, expected] of [
    ["files", (manifest) => { delete manifest.files; return manifest; }, "files"],
    ["exports", (manifest) => { delete manifest.exports; return manifest; }, "exports"],
    ["engines", (manifest) => { manifest.engines = {}; return manifest; }, "engines.node"],
    ["publishConfig", (manifest) => { delete manifest.publishConfig; return manifest; }, "publishConfig.access"],
  ]) {
    const violations = releaseViolations({ version, rootPackage, packages: workspaceCopy("@nuxt-skills/mcp", mutate) });
    assert.ok(violations.some((violation) => violation.includes(expected)), field + ": " + violations.join("; "));
  }
});

test("a private package is skipped instead of packed", () => {
  const mixed = [...packages, { directory: "/tmp/private", manifest: { name: "@nuxt-skills/private", version, private: true } }];
  assert.deepEqual(publishablePackages(mixed).map((entry) => entry.manifest.name).includes("@nuxt-skills/private"), false);
});

test("the dirty-tree guard refuses any porcelain output", () => {
  assert.deepEqual(treeViolations(""), []);
  for (const status of [" M package.json\n", "?? artifacts/\n", "A  CHANGELOG.md\n"]) {
    assert.equal(treeViolations(status).length, 1, JSON.stringify(status));
    assert.match(treeViolations(status)[0], /dirty/);
  }
});

test("the publish order puts every workspace dependency first", () => {
  const order = publishOrder(packages).map((entry) => entry.manifest.name);
  assert.deepEqual(order, [
    "@nuxt-skills/adapters",
    "@nuxt-skills/content",
    "@nuxt-skills/core",
    "@nuxt-skills/mcp",
    "@nuxt-skills/cli",
  ]);
});

test("packing refuses a non-empty artifacts directory", () => {
  const destination = mkdtempSync(path.join(tmpdir(), "nuxt-skills-release-nonempty-"));
  try {
    writeFileSync(path.join(destination, "stale.tgz"), "stale");
    assert.throws(() => packRelease({ root: repoRoot, packages, destination }), /must be empty/);
  } finally {
    rmSync(destination, { recursive: true, force: true });
  }
});

test("npm resolves to the Windows shim on win32", () => {
  assert.equal(npmCommand("linux"), "npm");
  assert.equal(npmCommand("darwin"), "npm");
  assert.equal(npmCommand("win32"), "npm.cmd");
});

test("a tarball must contain every declared entry point and compiled JavaScript", () => {
  const manifest = {
    name: "@nuxt-skills/example",
    main: "./dist/index.js",
    types: "./dist/index.d.ts",
    bin: { example: "./dist/main.js" },
    exports: {
      ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
      "./public-api.json": "./api/public-api.json",
    },
  };
  assert.deepEqual(requiredTarballEntries(manifest), [
    "api/public-api.json",
    "dist/index.d.ts",
    "dist/index.js",
    "dist/main.js",
  ]);
  const complete = [
    { path: "api/public-api.json", size: 10 },
    { path: "dist/index.d.ts", size: 10 },
    { path: "dist/index.js", size: 10 },
    { path: "dist/main.js", size: 10 },
    { path: "package.json", size: 10 },
  ];
  assert.deepEqual(tarballViolations(manifest, complete), []);
  const missing = complete.filter((entry) => entry.path !== "dist/index.js");
  assert.ok(tarballViolations(manifest, missing).some((violation) => violation.includes("dist/index.js")));
  const empty = complete.map((entry) => (entry.path === "dist/main.js" ? { ...entry, size: 0 } : entry));
  assert.ok(tarballViolations(manifest, empty).some((violation) => violation.includes("empty")));
  assert.ok(
    tarballViolations(manifest, [{ path: "package.json", size: 10 }]).some((violation) =>
      violation.includes("no compiled dist"),
    ),
  );
});

test("a content tarball must carry the snapshot manifest and units", () => {
  const manifest = {
    name: "@nuxt-skills/content",
    main: "./dist/index.js",
    types: "./dist/index.d.ts",
    exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
    files: ["dist", "snapshot", "README.md", "LICENSE"],
  };
  const complete = [
    { path: "dist/index.d.ts", size: 10 },
    { path: "dist/index.js", size: 10 },
    { path: "package.json", size: 10 },
    { path: "snapshot/manifest.json", size: 10 },
    { path: "snapshot/content/skills/SKILL.md", size: 10 },
  ];
  assert.deepEqual(tarballViolations(manifest, complete), []);
  const noManifest = complete.filter((entry) => entry.path !== "snapshot/manifest.json");
  assert.ok(tarballViolations(manifest, noManifest).some((violation) => violation.includes("snapshot/manifest.json")));
  const noUnits = complete.filter((entry) => !entry.path.startsWith("snapshot/content/"));
  assert.ok(tarballViolations(manifest, noUnits).some((violation) => violation.includes("no snapshot content units")));
});

test("SHA-256 uses the exact bytes of the tarball", () => {
  assert.equal(sha256(Buffer.from("abc")), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

test("the real tarballs are packed, checksummed and verified byte for byte", () => {
  const destination = mkdtempSync(path.join(tmpdir(), "nuxt-skills-release-test-"));
  try {
    const packed = packRelease({ root: repoRoot, packages, destination });
    assert.equal(packed.length, 5);
    assert.deepEqual(packed.map((entry) => entry.name), [
      "@nuxt-skills/adapters",
      "@nuxt-skills/content",
      "@nuxt-skills/core",
      "@nuxt-skills/mcp",
      "@nuxt-skills/cli",
    ]);
    for (const entry of packed) {
      assert.ok(readFileSync(entry.path).length > 0, entry.filename);
      assert.match(entry.filename, new RegExp("-" + version.replace(/\./g, "\\.") + "\\.tgz$"));
    }
    const checksums = writeChecksums(destination);
    assert.deepEqual(checksumViolations(destination), []);
    assert.equal(readFileSync(path.join(destination, CHECKSUMS_FILE), "utf8"), checksums);
    assert.equal(checksums.trimEnd().split("\n").length, 5);
  } finally {
    rmSync(destination, { recursive: true, force: true });
  }
});

test("checksum verification detects an altered tarball, a tampered file and a missing entry", () => {
  const destination = mkdtempSync(path.join(tmpdir(), "nuxt-skills-release-tamper-"));
  try {
    const [first] = packRelease({ root: repoRoot, packages: packages.slice(0, 1), destination });
    writeChecksums(destination);
    assert.deepEqual(checksumViolations(destination), []);

    const original = readFileSync(first.path);
    const tampered = Buffer.from(original);
    tampered[0] ^= 0xff;
    writeFileSync(first.path, tampered);
    assert.ok(checksumViolations(destination).some((violation) => violation.includes("actual")), "altered tarball");

    writeFileSync(first.path, original);
    writeChecksums(destination);
    writeFileSync(path.join(destination, CHECKSUMS_FILE), "0".repeat(64) + "  " + first.filename + "\n");
    assert.ok(checksumViolations(destination).some((violation) => violation.includes("recorded")), "tampered checksum");

    writeChecksums(destination);
    unlinkSync(first.path);
    assert.ok(checksumViolations(destination).some((violation) => violation.includes("missing")), "missing tarball");
  } finally {
    rmSync(destination, { recursive: true, force: true });
  }
});

test("the CLI runs the full dry run and writes SHA256SUMS plus the publish order", () => {
  const destination = mkdtempSync(path.join(tmpdir(), "nuxt-skills-release-cli-"));
  const output = [];
  try {
    assert.equal(main(["--version", version, "--artifacts-dir", destination, "--allow-dirty"], { log: (line) => output.push(line) }), 0);
    assert.ok(output.some((line) => line.includes("dry run OK")), output.join("\n"));
    assert.deepEqual(checksumViolations(destination), []);
    const order = readFileSync(path.join(destination, PUBLISH_ORDER_FILE), "utf8").trimEnd().split("\n");
    assert.equal(order.length, 5);
    assert.match(order.at(-1), /^nuxt-skills-cli-/);
    assert.equal(checksumsFor(destination).trimEnd().split("\n").length, 5);
  } finally {
    rmSync(destination, { recursive: true, force: true });
  }
});
