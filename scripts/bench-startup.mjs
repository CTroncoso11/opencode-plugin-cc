// Time cold starts of `status` and the Stop hook, from source and from the
// bundle, under Node and Bun. Usage: node scripts/bench-startup.mjs [runs]

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PLUGIN = path.resolve(import.meta.dirname, "../plugins/opencode");
const RUNS = Number.parseInt(process.argv[2] ?? "", 10) || 10;

/** @typedef {{ label: string, file: string, args: string[], input?: string }} Target */

/** @type {Target[]} */
const TARGETS = [
  { label: "status", file: "opencode-companion.mjs", args: ["status", "--json"] },
  { label: "Stop hook", file: "stop-review-gate-hook.mjs", args: [], input: "{}" },
];
const VARIANTS = [
  { label: "source", dir: path.join(PLUGIN, "scripts") },
  { label: "dist", dir: path.join(PLUGIN, "dist") },
];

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
  const flags = runtime === process.execPath ? process.execArgv : [];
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
      const scripts = VARIANTS.map((variant) => path.join(variant.dir, target.file));
      const missing = scripts.find((script) => !fs.existsSync(script));
      if (missing) throw new Error(`${missing} is missing. Run "npm run build" first.`);
      for (const script of scripts) timeOnce(runtime, script, target);
      /** @type {number[][]} */
      const times = scripts.map(() => []);
      for (let run = 0; run < RUNS; run++) {
        scripts.forEach((script, index) => times[index]?.push(timeOnce(runtime, script, target)));
      }
      VARIANTS.forEach((variant, index) => {
        const samples = times[index] ?? [];
        console.log(`| ${name} | ${target.label} | ${variant.label} | ${median(samples).toFixed(0)} | ${Math.min(...samples).toFixed(0)} |`);
      });
    }
  }
} finally {
  fs.rmSync(workspace, { recursive: true, force: true });
}
