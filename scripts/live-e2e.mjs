// Runs the opt-in live E2E suite against the real local OpenCode server.
// Every test gets its own scratch folder under OPENCODE_LIVE_SCRATCH (default: the temp folder).
//
//   node scripts/live-e2e.mjs [node --test options] [--coverage] [--skip-preflight]
//
// --coverage runs the companion from source on Node (Bun does not write V8 coverage) and measures plugins/opencode/src in the child processes.
// A file filter such as --test-name-pattern=... is passed to node --test.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = path.resolve("tests/hardening/live-e2e");
const model = process.env.OPENCODE_LIVE_MODEL ?? "deepseek/deepseek-flash";
const altModel = process.env.OPENCODE_LIVE_ALT_MODEL ?? "deepseek/deepseek-v4-pro";
const args = process.argv.slice(2);
/** Remove a flag from the arguments; true when it was there. @param {string} flag @returns {boolean} */
const take = (flag) => {
  const index = args.indexOf(flag);
  if (index >= 0) args.splice(index, 1);
  return index >= 0;
};
const withCoverage = take("--coverage");
const skipPreflight = take("--skip-preflight");

/** Fail fast with one clear message when the server or a default model is missing. */
function preflight() {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-live-preflight-"));
  try {
    const run = spawnSync("sh", ["plugins/opencode/scripts/run.sh", "models", "--json", "--all", "--cwd", process.cwd()], {
      encoding: "utf8",
      env: { ...process.env, OPENCODE_COMPANION_DATA: data },
      timeout: 60_000,
    });
    if (run.status !== 0) return `The OpenCode server is not reachable (models exited ${run.status}): ${(run.stderr || run.stdout).trim()}`;
    const missing = [model, altModel].filter((name) => !run.stdout.includes(name.split("/").pop() ?? name));
    return missing.length > 0 ? `Model not offered by the server: ${missing.join(", ")}. Set OPENCODE_LIVE_MODEL / OPENCODE_LIVE_ALT_MODEL.` : null;
  } finally {
    fs.rmSync(data, { recursive: true, force: true });
  }
}

if (!skipPreflight) {
  const problem = preflight();
  if (problem) {
    console.error(`live E2E preflight failed: ${problem}`);
    process.exit(1);
  }
}

const files = fs.readdirSync(dir).filter((name) => name.endsWith(".test.ts")).map((name) => path.join(dir, name));
const coverageFlags = withCoverage ? ["--experimental-test-coverage", "--test-coverage-include=plugins/opencode/src/**"] : [];
const result = spawnSync(
  process.execPath,
  ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", ...coverageFlags, "--test", ...args, ...files],
  {
    stdio: "inherit",
    env: { ...process.env, OPENCODE_LIVE: "1", ...(withCoverage ? { OPENCODE_COMPANION_FROM_SOURCE: "1", OPENCODE_COMPANION_RUNTIME: "node" } : {}) },
  },
);
process.exit(result.status ?? 1);
