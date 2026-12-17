// Test helpers for the OpenCode companion tests.

import os from "node:os";
import fs from "node:fs";
import path from "node:path";

/**
 * Path of a plugin entry point as it ships: the bundle in dist/. With
 * OPENCODE_COMPANION_FROM_SOURCE=1 the unbundled source runs instead.
 * @param {string} name - entry point file name, such as "opencode-companion.mjs"
 * @returns {string}
 */
export function entryPoint(name) {
  if (process.env.OPENCODE_COMPANION_FROM_SOURCE === "1") return path.resolve("plugins/opencode/scripts", name);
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
