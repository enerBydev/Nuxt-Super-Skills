/**
 * Locate the content bundle that `init` and `update` install by default.
 *
 * Precedence:
 *
 * 1. an explicit `--bundle <path>` (handled by the commands);
 * 2. `NUXT_SKILLS_CONTENT_DIR`, when set: an operator can point at another
 *    verified bundle; an empty value disables the bundled content;
 * 3. the snapshot shipped by the installed `@nuxt-skills/content` package
 *    (a dependency of this CLI), when it is present.
 *
 * The bundled directory is only returned when its manifest exists, so a
 * development checkout without a built content package keeps the explicit
 * pin/--bundle behavior instead of failing later with a half-made bundle.
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/** Package that carries the verified canonical snapshot. */
export const CONTENT_PACKAGE_NAME = "@nuxt-skills/content" as const;

/** Environment override for the bundled content directory. */
export const CONTENT_DIRECTORY_ENV = "NUXT_SKILLS_CONTENT_DIR" as const;

const require = createRequire(import.meta.url);

/** The snapshot directory of the installed content package, or null. */
export function installedContentDirectory(): string | null {
  try {
    const manifestPath = require.resolve(`${CONTENT_PACKAGE_NAME}/package.json`);
    return join(dirname(manifestPath), "snapshot");
  } catch {
    return null;
  }
}

/**
 * The bundle directory used when `--bundle` is omitted, or null when no
 * bundled content is available.
 */
export function bundledContentDirectory(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const override = env[CONTENT_DIRECTORY_ENV];
  if (override !== undefined) return override === "" ? null : override;
  const installed = installedContentDirectory();
  return installed !== null && existsSync(join(installed, "manifest.json")) ? installed : null;
}
