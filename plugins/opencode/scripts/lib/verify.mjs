// --verify: run a shell command after a task and, with --verify-retries,
// send its failure back to the same OpenCode session.

import { spawn, spawnSync } from "node:child_process";
import { mergeEnv, resolveExecutable } from "./process.mjs";
import { usageError } from "./errors.mjs";

const IS_WINDOWS = process.platform === "win32";
export const MAX_VERIFY_RETRIES = 10;
const VERIFY_TIMEOUT_MS = Number(process.env.OPENCODE_VERIFY_TIMEOUT_MS) || 900_000;
const OUTPUT_LIMIT = 8_000;

/**
 * @typedef {{ passed: boolean, exitCode: number|null, timedOut: boolean, output: string }} VerifyRun
 */

/**
 * Check --verify and --verify-retries.
 * @param {Record<string, unknown>} options
 */
export function validateVerifyOptions(options) {
  const cmd = options.verify;
  if (cmd !== undefined && !String(cmd).trim()) throw usageError("--verify needs a command, for example --verify \"npm test\".");
  const retries = options["verify-retries"];
  if (retries === undefined) return;
  if (cmd === undefined) throw usageError("--verify-retries needs --verify <command>.");
  const n = Number(retries);
  if (!Number.isInteger(n) || n < 0 || n > MAX_VERIFY_RETRIES) {
    throw usageError(`--verify-retries must be a whole number from 0 to ${MAX_VERIFY_RETRIES}.`);
  }
}

/**
 * The shell that runs a verify command: sh (Git Bash on Windows) when it is
 * available, otherwise the platform's default shell.
 * @param {string} cmd
 * @returns {{ command: string, args: string[], shell: boolean }}
 */
export function verifyShell(cmd) {
  const sh = IS_WINDOWS ? resolveExecutable("sh") : "/bin/sh";
  return sh ? { command: sh, args: ["-c", cmd], shell: false } : { command: cmd, args: [], shell: true };
}

/**
 * Keep the end of a long output.
 * @param {string} text
 * @param {number} [limit]
 * @returns {string}
 */
export function tailText(text, limit = OUTPUT_LIMIT) {
  const value = String(text ?? "").replace(/\s+$/, "");
  return value.length <= limit ? value : `[... ${value.length - limit} characters cut ...]\n${value.slice(-limit)}`;
}

function killTree(child) {
  if (!child.pid) return;
  try {
    if (IS_WINDOWS) spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
    else process.kill(-child.pid, "SIGKILL");
  } catch {
    // Already gone
  }
}

/**
 * Run a verify command through a shell in `cwd`.
 * @param {string} cmd
 * @param {{ cwd: string, signal?: AbortSignal, timeoutMs?: number }} opts
 * @returns {Promise<VerifyRun>}
 */
export function runVerifyCommand(cmd, { cwd, signal, timeoutMs = VERIFY_TIMEOUT_MS }) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const spec = verifyShell(cmd);
    let output = "";
    let timedOut = false;
    let child;
    try {
      child = spawn(spec.command, spec.args, {
        cwd, env: mergeEnv({ CI: process.env.CI ?? "1" }), shell: spec.shell,
        stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: !IS_WINDOWS,
      });
    } catch (err) {
      resolve({ passed: false, exitCode: null, timedOut: false, output: String(err) });
      return;
    }
    const append = (chunk) => {
      output += chunk;
      if (output.length > OUTPUT_LIMIT * 4) output = output.slice(-OUTPUT_LIMIT * 2);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    const onAbort = () => killTree(child);
    signal?.addEventListener("abort", onAbort, { once: true });
    const done = (exitCode, error) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) return reject(signal.reason);
      if (error) append(`\n${error.message}`);
      if (timedOut) append(`\nTimed out after ${Math.round(timeoutMs / 1000)}s.`);
      resolve({ passed: exitCode === 0 && !timedOut, exitCode, timedOut, output: tailText(output) });
    };
    child.on("error", (err) => done(null, err));
    child.on("close", (code) => done(code));
  });
}

/**
 * One line that says how a verify run failed.
 * @param {string} cmd
 * @param {VerifyRun} run
 * @returns {string}
 */
export function describeVerifyFailure(cmd, run) {
  const how = run.timedOut ? "timed out" : run.exitCode === null ? "could not start" : `exited with code ${run.exitCode}`;
  return `\`${cmd}\` ${how}`;
}

/**
 * The message that sends a failed verify run back to OpenCode.
 * @param {string} cmd
 * @param {VerifyRun} run
 * @param {{ attempt: number, retries: number }} progress
 * @returns {string}
 */
export function verifyRetryPrompt(cmd, run, { attempt, retries }) {
  return [
    `Verification failed: ${describeVerifyFailure(cmd, run)} after your changes (retry ${attempt} of ${retries}).`,
    "Find the cause and fix it in the code. Do not weaken, skip or delete tests or checks to make them pass.",
    "When you are done, summarize what you changed.",
    "",
    "Output (last lines):",
    "```",
    tailText(run.output, 6_000) || "(no output)",
    "```",
  ].join("\n");
}
