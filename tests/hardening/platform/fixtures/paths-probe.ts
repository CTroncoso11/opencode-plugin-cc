// Runs in its own process: loads plugin-paths.ts from the folder in argv[2] and prints what it resolves.

import path from "node:path";
import { pathToFileURL } from "node:url";

interface PathsModule {
  readonly pluginRoot: () => string;
  readonly isBundled: () => boolean;
  readonly entryScript: (entry: string) => string;
  readonly entryArgs: (entry: string, args: ReadonlyArray<string>) => string[];
}

const isPathsModule = (value: unknown): value is PathsModule =>
  typeof value === "object" && value !== null && "pluginRoot" in value && "entryArgs" in value && "isBundled" in value && "entryScript" in value;

const loaded: unknown = await import(pathToFileURL(path.join(process.argv[2] ?? "", "plugin-paths.ts")).href);
if (!isPathsModule(loaded)) throw new Error("plugin-paths.ts has no exports");
try {
  process.stdout.write(`${JSON.stringify({
    root: loaded.pluginRoot(),
    bundled: loaded.isBundled(),
    script: loaded.entryScript("opencode-companion.mjs"),
    nested: loaded.entryScript("lib/orphan-launcher.mjs"),
    args: loaded.entryArgs("opencode-companion.mjs", ["a b", "ü"]),
  })}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({ error: error instanceof Error ? error.message : String(error) })}\n`);
}
