// Where the plugin's files are, from source (src/) or from the
// bundle (dist/, dist/chunks/): every runtime path starts here, never at
// the folder of one module, which differs between the two layouts.

import fs from "node:fs";
import path from "node:path";

const MANIFEST = path.join(".claude-plugin", "plugin.json");
const DIST = "dist";

/** The folder with the plugin manifest at or above `start`. */
export function findPluginRoot(start: string): string {
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, MANIFEST))) return dir;
    if (path.dirname(dir) === dir) throw new Error(`No ${MANIFEST} at or above ${start}.`);
  }
}

/** Whether code in `dir` belongs to the bundle in `<root>/dist`. */
export function isBundledAt(root: string, dir: string): boolean {
  const relative = path.relative(path.join(root, DIST), dir);
  return !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** The file that runs `entry` for a plugin at `root`, from the bundle or from source. */
export function entryScriptAt(root: string, bundled: boolean, entry: string): string {
  return bundled
    ? path.join(root, DIST, path.basename(entry))
    : path.join(root, "src", entry.replace(/\.mjs$/, ".ts"));
}

let root: string | undefined;

/** The plugin folder: plugins/opencode in a checkout, the installed copy otherwise. */
export function pluginRoot(): string {
  root ??= findPluginRoot(import.meta.dirname);
  return root;
}

/** Whether this code runs from the bundle in dist/. */
export function isBundled(): boolean {
  return isBundledAt(pluginRoot(), import.meta.dirname);
}

/**
 * The file that runs an entry point now: `dist/<base name>` from the bundle,
 * `src/<entry>.ts` from source. `entry` is the bundled name relative to src/,
 * such as "opencode-companion.mjs" or "lib/orphan-launcher.mjs".
 */
export function entryScript(entry: string): string {
  return entryScriptAt(pluginRoot(), isBundled(), entry);
}

/**
 * The arguments for `process.execPath` that start an entry point: Node needs
 * the type-stripping flags for sources (they import .ts files) before 22.18.
 */
export function entryArgs(entry: string, args: ReadonlyArray<string>): string[] {
  const flags = !isBundled() && process.versions.bun === undefined
    ? ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"]
    : [];
  return [...flags, entryScript(entry), ...args];
}
