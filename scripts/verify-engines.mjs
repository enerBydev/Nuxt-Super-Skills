#!/usr/bin/env node
/**
 * Verify the Node.js engine contract used by CI.
 *
 * The check is a real script instead of inline YAML so the workflow policy can
 * require the exact command and the behavior can be unit-tested.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function verifyEngines({ engines, nodeVersion, engineStrict }) {
  if (engines?.node !== ">=22") {
    throw new Error(`package.json engines.node must be ">=22", received: ${JSON.stringify(engines?.node)}`);
  }
  const major = Number.parseInt(String(nodeVersion).replace(/^v/, ""), 10);
  if (!Number.isInteger(major) || major < 22) {
    throw new Error(`Node.js >=22 is required, running ${String(nodeVersion)}`);
  }
  if (engineStrict !== true) {
    throw new Error("engine-strict must be enabled in .npmrc");
  }
}

function main() {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const npmrc = readFileSync(new URL("../.npmrc", import.meta.url), "utf8");
  const engineStrict = /^\s*engine-strict\s*=\s*true\s*$/m.test(npmrc);
  verifyEngines({ engines: pkg.engines, nodeVersion: process.version, engineStrict });
  console.log(`Node.js engine contract OK: ${process.version} satisfies ${pkg.engines.node}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
