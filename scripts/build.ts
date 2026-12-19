// Bundle every plugin entry point into plugins/opencode/dist/<name>.mjs.
// Code behind a dynamic import() goes into a shared chunk in dist/chunks/, loaded
// only when it runs. dist/ carries every dependency, so it needs no node_modules;
// dist/THIRD_PARTY_LICENSES.txt holds the licenses of the bundled packages.

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import ts from "typescript";
import { writeLocalMarketplace } from "./marketplace.mjs";
import { LICENSES_FILE, writeThirdPartyLicenses } from "./third-party.mjs";

const ROOT = path.resolve(import.meta.dir, "..");
const PLUGIN = path.join(ROOT, "plugins/opencode");
const OUT_DIR = path.join(PLUGIN, "dist");

/** Entry points by their path under src/, without the extension. Each bundles into dist/<base name>.mjs. */
export const ENTRY_POINTS = [
  "opencode-companion",
  "stop-review-gate-hook",
  "session-lifecycle-hook",
  "cross-review-hook",
  "lib/orphan-launcher",
  "api",
  "script-runner",
  "mcp-server",
] as const;

const API_SOURCE = path.join(PLUGIN, "src", "api.ts");
export const API_DECLARATIONS = "api.d.ts";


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
  entrypoints: ENTRY_POINTS.map((name) => path.join(PLUGIN, "src", `${name}.ts`)),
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
/**
 * Declarations of a node and its children that a self-contained, typed API must
 * not have: `any`, and imports (Effect or any other module).
 */
function declarationProblems(node: ts.Node, file: ts.SourceFile): string[] {
  const own = node.kind === ts.SyntaxKind.AnyKeyword
    ? ["any"]
    : ts.isImportDeclaration(node) || ts.isImportTypeNode(node) || ts.isImportEqualsDeclaration(node) || ts.isExportDeclaration(node) && node.moduleSpecifier
      ? [`import: ${node.getText(file)}`]
      : [];
  return [...own, ...node.getChildren(file).flatMap((child) => declarationProblems(child, file))];
}

/** dist/api.d.ts from src/api.ts: plain TypeScript types, no imports. */
function writeApiDeclarations(): string[] {
  const { outputText, diagnostics = [] } = ts.transpileDeclaration(readFileSync(API_SOURCE, "utf8"), { fileName: API_SOURCE, reportDiagnostics: true });
  const problems = diagnostics.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
  const declarations = ts.createSourceFile(API_DECLARATIONS, outputText, ts.ScriptTarget.Latest, true);
  problems.push(...declarationProblems(declarations, declarations));
  writeFileSync(path.join(OUT_DIR, API_DECLARATIONS), outputText);
  return problems;
}

const apiProblems = writeApiDeclarations();
if (apiProblems.length > 0) {
  console.error(`dist/${API_DECLARATIONS} must be self-contained and typed:\n- ${apiProblems.join("\n- ")}`);
  failed = true;
}
console.log(path.relative(process.cwd(), path.join(OUT_DIR, API_DECLARATIONS)));
const unlicensed = writeThirdPartyLicenses(OUT_DIR);
if (unlicensed.length > 0) {
  console.error(`No license text for ${unlicensed.join(", ")}. Add it to scripts/licenses/<host>-<owner>-<repo>.txt.`);
  failed = true;
}
console.log(path.relative(process.cwd(), path.join(OUT_DIR, LICENSES_FILE)));
if (failed) process.exit(1);
console.log(`Local marketplace: ${writeLocalMarketplace(ROOT)}`);
