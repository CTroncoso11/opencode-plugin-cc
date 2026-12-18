// Time cold starts of `status`, `setup` and the Stop hook, from source and from
// the bundle, under Node and Bun, alternating the variants so all of them see
// the same machine load.
//
// Usage: node scripts/bench-startup.mjs [runs] [--baseline <git-ref>]
//
// --baseline builds the plugin of another commit (with that commit's own
// scripts/build.ts, else a plain Bun bundle) into .bench/ and adds its bundle
// as a third variant, to measure what a change costs at start-up.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const PLUGIN = path.join(ROOT, "plugins/opencode");
const ENTRY_POINTS = ["opencode-companion", "stop-review-gate-hook", "session-lifecycle-hook"];

/**
 * @param {string[]} argv
 * @returns {{ runs: number, baseline: string | undefined }}
 */
function parseCli(argv) {
  const at = argv.indexOf("--baseline");
  const baseline = at === -1 ? undefined : argv[at + 1];
  if (at !== -1 && !baseline) throw new Error("--baseline needs a git ref.");
  const rest = at === -1 ? argv : argv.filter((_, index) => index !== at && index !== at + 1);
  return { runs: Number.parseInt(rest[0] ?? "", 10) || 10, baseline };
}

/** @typedef {{ label: string, entry: string, args: string[], input?: string }} Target */
/** @typedef {{ label: string, dir: string, extension: ".ts" | ".mjs" }} Variant */

/** @type {Target[]} */
const TARGETS = [
  { label: "status", entry: "opencode-companion", args: ["status", "--json"] },
  { label: "setup", entry: "opencode-companion", args: ["setup", "--json"] },
  { label: "Stop hook", entry: "stop-review-gate-hook", args: [], input: "{}" },
];

/**
 * @param {string} command
 * @param {string[]} args
 * @param {import("node:child_process").SpawnSyncOptions} [options]
 * @returns {Buffer}
 */
function mustRun(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: ROOT, ...options });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed: ${String(result.stderr)}`);
  return /** @type {Buffer} */ (result.stdout);
}

/**
 * Export the plugin and the build tooling of `ref` into .bench/<ref> and bundle it.
 * @param {string} ref
 * @returns {string} the dist folder of the baseline
 */
function buildBaseline(ref) {
  const dir = path.join(ROOT, ".bench", ref.replace(/[^\w.-]+/g, "_"));
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const archive = mustRun("git", ["archive", "--format=tar", ref, "plugins/opencode", "scripts"], { maxBuffer: 1 << 28 });
  mustRun("tar", ["-x"], { cwd: dir, input: archive });
  const plugin = path.join(dir, "plugins/opencode");
  // The build reads and bundles the dependencies of this checkout.
  fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"), "junction");
  if (fs.existsSync(path.join(dir, "scripts/build.ts"))) {
    mustRun("bun", [path.join(dir, "scripts/build.ts")], { cwd: dir });
  } else {
    const entries = ENTRY_POINTS.map((name) => path.join(plugin, "scripts", `${name}.mjs`));
    mustRun("bun", ["build", ...entries, "--target=node", "--format=esm", "--minify", `--outdir=${path.join(plugin, "dist")}`, "--entry-naming=[name].mjs"]);
  }
  return path.join(plugin, "dist");
}

/** @param {string} command */
function available(command) {
  return spawnSync(command, ["--version"], { stdio: "ignore", shell: false }).status === 0;
}

/** @param {number[]} values */
function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? (sorted[mid] ?? 0) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

const { runs, baseline } = parseCli(process.argv.slice(2));
/** @type {Variant[]} */
const variants = [
  { label: "source", dir: path.join(PLUGIN, "src"), extension: ".ts" },
  { label: "dist", dir: path.join(PLUGIN, "dist"), extension: ".mjs" },
  ...(baseline ? [{ label: `${baseline} dist`, dir: buildBaseline(baseline), extension: /** @type {const} */ (".mjs") }] : []),
];

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-bench-"));
const env = { ...process.env, OPENCODE_COMPANION_DATA: workspace, OPENCODE_COMPANION_SESSION_ID: "bench" };
const runtimes = [process.execPath, ...(available("bun") ? ["bun"] : [])];

/**
 * @param {string} runtime
 * @param {string} script
 * @param {Target} target
 * @returns {number} elapsed milliseconds
 */
function timeOnce(runtime, script, target) {
  const start = process.hrtime.bigint();
  const source = script.endsWith(".ts") ? ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"] : [];
  const flags = runtime === process.execPath ? [...process.execArgv, ...source] : [];
  const result = spawnSync(runtime, [...flags, script, ...target.args], { cwd: workspace, env, input: target.input ?? "", encoding: "utf8" });
  const elapsed = Number(process.hrtime.bigint() - start) / 1e6;
  if (result.status !== 0) throw new Error(`${runtime} ${script} exited ${result.status}: ${result.stderr}`);
  return elapsed;
}

console.log(`| Runtime | Command | Variant | Median (ms) | Min (ms) |`);
console.log(`| --- | --- | --- | ---: | ---: |`);
try {
  for (const runtime of runtimes) {
    const name = runtime === "bun" ? `Bun ${spawnSync("bun", ["--version"], { encoding: "utf8" }).stdout.trim()}` : `Node ${process.versions.node}`;
    for (const target of TARGETS) {
      const scripts = variants.map((variant) => path.join(variant.dir, `${target.entry}${variant.extension}`));
      const missing = scripts.find((script) => !fs.existsSync(script));
      if (missing) throw new Error(`${missing} is missing. Run "npm run build" first.`);
      for (const script of scripts) timeOnce(runtime, script, target);
      /** @type {number[][]} */
      const times = scripts.map(() => []);
      for (let run = 0; run < runs; run++) {
        scripts.forEach((script, index) => times[index]?.push(timeOnce(runtime, script, target)));
      }
      variants.forEach((variant, index) => {
        const samples = times[index] ?? [];
        console.log(`| ${name} | ${target.label} | ${variant.label} | ${median(samples).toFixed(0)} | ${Math.min(...samples).toFixed(0)} |`);
      });
    }
  }
} finally {
  try {
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5 });
  } catch (err) {
    // The OpenCode service may still watch the folder that setup showed it.
    console.error(`Could not remove ${workspace}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
