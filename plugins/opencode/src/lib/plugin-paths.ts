// Where the plugin's files are, from source (scripts/, src/) or from the
// bundle (dist/, dist/chunks/): every runtime path starts here, never at
// the folder of one module, which differs between the two layouts.

import fs from "node:fs";
import path from "node:path";

const MANIFEST = path.join(".claude-plugin", "plugin.json");
const DIST = "dist";

function findPluginRoot(start: string): string {
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, MANIFEST))) return dir;
    if (path.dirname(dir) === dir) throw new Error(`No ${MANIFEST} at or above ${start}.`);
  }
}

let root: string | undefined;

/** The plugin folder: plugins/opencode in a checkout, the installed copy otherwise. */
export function pluginRoot(): string {
  root ??= findPluginRoot(import.meta.dirname);
  return root;
}

/** Whether this code runs from the bundle in dist/. */
export function isBundled(): boolean {
  const relative = path.relative(path.join(pluginRoot(), DIST), import.meta.dirname);
  return !relative.startsWith("..") && !path.isAbsolute(relative);
}

/**
 * The file that runs an entry point now: `dist/<base name>` from the bundle,
 * `scripts/<source>` from source. `source` is relative to scripts/, such as
 * "opencode-companion.mjs" or "lib/orphan-launcher.mjs".
 */
export function entryScript(source: string): string {
  return isBundled() ? path.join(pluginRoot(), DIST, path.basename(source)) : path.join(pluginRoot(), "scripts", source);
}

/**
 * The arguments for `process.execPath` that start an entry point: Node needs
 * the type-stripping flags for sources (they import .ts files) before 22.18.
 */
export function entryArgs(source: string, args: ReadonlyArray<string>): string[] {
  const flags = !isBundled() && process.versions.bun === undefined
    ? ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"]
    : [];
  return [...flags, entryScript(source), ...args];
}
