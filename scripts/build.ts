// Bundle every plugin entry point into plugins/opencode/dist/<name>.mjs.
// Code behind a dynamic import() goes into a shared chunk in dist/chunks/, loaded
// only when it runs. dist/ carries every dependency, so it needs no node_modules;
// dist/THIRD_PARTY_LICENSES.txt holds the licenses of the bundled packages.

import { existsSync, readFileSync, rmSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { LICENSES_FILE, writeThirdPartyLicenses } from "./third-party.mjs";

const PLUGIN = path.resolve(import.meta.dir, "../plugins/opencode");
const OUT_DIR = path.join(PLUGIN, "dist");

/** Entry points by their path under scripts/ (and src/), without the extension. Each bundles into dist/<base name>.mjs. */
export const ENTRY_POINTS = [
  "opencode-companion",
  "stop-review-gate-hook",
  "session-lifecycle-hook",
  "cross-review-hook",
  "lib/orphan-launcher",
] as const;

/** A migrated entry point lives in src/<name>.ts; until then it is scripts/<name>.mjs. */
function entrySource(name: string): string {
  const migrated = path.join(PLUGIN, "src", `${name}.ts`);
  return existsSync(migrated) ? migrated : path.join(PLUGIN, "scripts", `${name}.mjs`);
}

/** The @opencode/client version the bundle carries, for the server version check. */
function clientVersion(): string {
  const manifest: unknown = JSON.parse(readFileSync(path.resolve(import.meta.dir, "../node_modules/@opencode/client/package.json"), "utf8"));
  const version = typeof manifest === "object" && manifest !== null && "version" in manifest ? manifest.version : undefined;
  if (typeof version !== "string") throw new Error("node_modules/@opencode/client/package.json has no version.");
  return version;
}

const BUILTINS = new Set(builtinModules);
const scanner = new Bun.Transpiler({ loader: "js" });

/** Specifiers a bundle or chunk still imports that are neither Node.js built-ins nor other chunks. */
function externalImports(file: string): string[] {
  return scanner
    .scanImports(readFileSync(file, "utf8").replace(/^#!.*/, ""))
    .map((entry) => entry.path)
    .filter((specifier) => !specifier.startsWith("node:") && !specifier.startsWith("./") && !BUILTINS.has(specifier));
}

rmSync(OUT_DIR, { recursive: true, force: true });
const result = await Bun.build({
  entrypoints: ENTRY_POINTS.map(entrySource),
  outdir: OUT_DIR,
  naming: { entry: "[name].mjs", chunk: "chunks/[name]-[hash].mjs" },
  splitting: true,
  target: "node",
  format: "esm",
  minify: true,
  sourcemap: "linked",
  define: { __OPENCODE_CLIENT_VERSION__: JSON.stringify(clientVersion()) },
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

let failed = false;
for (const output of result.outputs.filter((artifact) => artifact.kind === "entry-point" || artifact.kind === "chunk")) {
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
