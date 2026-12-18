// Test helpers for the OpenCode companion tests.

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { runCommand } from "../plugins/opencode/src/lib/process.ts";

/**
 * Path of a plugin entry point as it ships: the bundle in dist/. With
 * OPENCODE_COMPANION_FROM_SOURCE=1 the TypeScript source in src/ runs instead.
 * @param {string} name - entry point file name, such as "opencode-companion.mjs"
 * @returns {string}
 */
export function entryPoint(name) {
  if (process.env.OPENCODE_COMPANION_FROM_SOURCE === "1") return path.resolve("plugins/opencode/src", name.replace(/\.mjs$/, ".ts"));
  const bundle = path.resolve("plugins/opencode/dist", name);
  if (!fs.existsSync(bundle)) throw new Error(`${bundle} is missing. Run "npm run build" first.`);
  return bundle;
}

/**
 * Create a temporary directory for test isolation.
 * @param {string} prefix
 * @returns {string}
 */
export function createTmpDir(prefix = "opencode-test") {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
}

/**
 * Clean up a temporary directory.
 * @param {string} dir
 */
export function cleanupTmpDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best effort
  }
}

/**
 * Set up environment for tests.
 * @param {string} tmpDir
 */
export function setupTestEnv(tmpDir) {
  process.env.CLAUDE_PLUGIN_DATA = tmpDir;
  process.env.OPENCODE_COMPANION_SESSION_ID = "test-session-001";
}

/**
 * A git repository with one commit, removed after the test.
 * @param {{ after: (fn: () => void) => void }} t
 * @param {{ branch?: string, files?: Record<string, string> }} [options] - the first branch and the committed files
 * @returns {Promise<string>} its real path
 */
export async function createGitRepo(t, { branch, files = { "README.md": "# repo\n" } } = {}) {
  const dir = createTmpDir("opencode-repo");
  t.after(() => cleanupTmpDir(dir));
  const init = branch ? ["init", "-q", "-b", branch] : ["init", "-q"];
  for (const args of [init, ["config", "user.email", "t@t"], ["config", "user.name", "T"], ["config", "core.autocrlf", "false"]]) {
    await runCommand("git", args, { cwd: dir });
  }
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  await runCommand("git", ["add", "."], { cwd: dir });
  await runCommand("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return fs.realpathSync(dir);
}
