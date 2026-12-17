// Bundle every plugin entry point into plugins/opencode/dist/<name>.mjs.
// Each bundle carries all of its dependencies, so dist/ needs no node_modules;
// dist/THIRD_PARTY_LICENSES.txt holds the licenses of the bundled packages.

import { existsSync, readFileSync, rmSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { LICENSES_FILE, writeThirdPartyLicenses } from "./third-party.mjs";

const PLUGIN = path.resolve(import.meta.dir, "../plugins/opencode");
const OUT_DIR = path.join(PLUGIN, "dist");

export const ENTRY_POINTS = ["opencode-companion", "stop-review-gate-hook", "session-lifecycle-hook"] as const;

/** A migrated entry point lives in src/<name>.ts; until then it is scripts/<name>.mjs. */
function entrySource(name: string): string {
  const migrated = path.join(PLUGIN, "src", `${name}.ts`);
  return existsSync(migrated) ? migrated : path.join(PLUGIN, "scripts", `${name}.mjs`);
}

const BUILTINS = new Set(builtinModules);
const scanner = new Bun.Transpiler({ loader: "js" });

/** Specifiers a bundle still imports that are not Node.js built-ins. */
function externalImports(file: string): string[] {
  return scanner
    .scanImports(readFileSync(file, "utf8").replace(/^#!.*/, ""))
    .map((entry) => entry.path)
    .filter((specifier) => !specifier.startsWith("node:") && !BUILTINS.has(specifier));
}

rmSync(OUT_DIR, { recursive: true, force: true });
const result = await Bun.build({
  entrypoints: ENTRY_POINTS.map(entrySource),
  outdir: OUT_DIR,
  naming: { entry: "[name].mjs" },
  target: "node",
  format: "esm",
  minify: true,
  sourcemap: "linked",
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

let failed = false;
for (const output of result.outputs.filter((artifact) => artifact.kind === "entry-point")) {
  const leftover = externalImports(output.path);
  if (leftover.length > 0) {
    console.error(`${path.basename(output.path)} still imports ${leftover.join(", ")}; dist must not need node_modules.`);
    failed = true;
  }
  console.log(`${path.relative(process.cwd(), output.path)}  ${(output.size / 1024).toFixed(1)} KiB`);
}
const unlicensed = writeThirdPartyLicenses(OUT_DIR);
if (unlicensed.length > 0) {
  console.error(`No license text for ${unlicensed.join(", ")}. Add it to scripts/licenses/<host>-<owner>-<repo>.txt.`);
  failed = true;
}
console.log(path.relative(process.cwd(), path.join(OUT_DIR, LICENSES_FILE)));
if (failed) process.exit(1);
