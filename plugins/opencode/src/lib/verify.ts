// --verify: run a shell command after a task and, with --verify-retries,
// send its failure back to the same OpenCode session.

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { VerifyRun } from "../core/domain/verify.ts";
import { usageError } from "./errors.ts";
import { killProcessTree, mergeEnv, resolveExecutable } from "./process.ts";

export type { VerifyRun };

const IS_WINDOWS = process.platform === "win32";
export const MAX_VERIFY_RETRIES = 10;
const VERIFY_TIMEOUT_MS = Number(process.env["OPENCODE_VERIFY_TIMEOUT_MS"]) || 900_000;
const OUTPUT_LIMIT = 8_000;
const PIPE_DRAIN_MS = 1_000;
const TERMINATING: ReadonlyArray<NodeJS.Signals> = ["SIGTERM", "SIGINT"];

export interface VerifyValidation {
  /** false when the command may come from elsewhere, as an approval inherits its plan's --verify. */
  readonly requireCommand?: boolean;
}

/** Check --verify and --verify-retries. */
export function validateVerifyOptions(options: Readonly<Record<string, unknown>>, { requireCommand = true }: VerifyValidation = {}): void {
  const cmd = options["verify"];
  if (cmd !== undefined && !String(cmd).trim()) throw usageError("--verify needs a command, for example --verify \"npm test\".");
  const retries = options["verify-retries"];
  if (retries === undefined) return;
  if (cmd === undefined && requireCommand) throw usageError("--verify-retries needs --verify <command>.");
  const n = Number(retries);
  if (!Number.isInteger(n) || n < 0 || n > MAX_VERIFY_RETRIES) {
    throw usageError(`--verify-retries must be a whole number from 0 to ${MAX_VERIFY_RETRIES}.`);
  }
}

export interface VerifyShell {
  readonly command: string;
  readonly args: string[];
  readonly shell: boolean;
}

/**
 * The shell that runs a verify command: sh (Git Bash on Windows) when it is
 * available, otherwise the platform's default shell.
 */
export function verifyShell(cmd: string): VerifyShell {
  const sh = IS_WINDOWS ? resolveExecutable("sh") : "/bin/sh";
  return sh ? { command: sh, args: ["-c", cmd], shell: false } : { command: cmd, args: [], shell: true };
}

/** Keep the end of a long output. */
export function tailText(text: string | null | undefined, limit = OUTPUT_LIMIT): string {
  const value = String(text ?? "").replace(/\s+$/, "");
  return value.length <= limit ? value : `[... ${value.length - limit} characters cut ...]\n${value.slice(-limit)}`;
}

export interface VerifyLocation {
  readonly workspace: string;
  readonly directory: string;
  readonly flags?: Readonly<Record<string, unknown>>;
}

/**
 * The folder a verify command runs in: the folder the caller named with
 * --cwd or --workspace, mapped into the job's worktree when the job is
 * isolated; else the job's folder.
 */
export function verifyDirectory({ workspace, directory, flags = {} }: VerifyLocation): string {
  const named = flags["cwd"] ?? flags["workspace"];
  if (typeof named !== "string" || !named.trim()) return directory;
  let real: string;
  try {
    real = fs.realpathSync(path.resolve(named));
  } catch {
    return directory;
  }
  const relative = path.relative(fs.realpathSync(workspace), real);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return directory;
  const target = path.join(directory, relative);
  return fs.statSync(target, { throwIfNoEntry: false })?.isDirectory() ? target : directory;
}

export interface VerifyCommandOptions {
  readonly cwd: string;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number;
}

/** Run a verify command through a shell in `cwd`. */
export function runVerifyCommand(cmd: string, { cwd, signal, timeoutMs = VERIFY_TIMEOUT_MS }: VerifyCommandOptions): Promise<VerifyRun> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const spec = verifyShell(cmd);
    let output = "";
    let timedOut = false;
    let child: ChildProcess;
    try {
      child = spawn(spec.command, spec.args, {
        cwd, env: mergeEnv({ CI: process.env["CI"] ?? "1" }), shell: spec.shell,
        stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: !IS_WINDOWS,
      });
    } catch (err) {
      resolve({ passed: false, exitCode: null, timedOut: false, output: String(err) });
      return;
    }
    const append = (chunk: Buffer | string) => {
      output += String(chunk);
      if (output.length > OUTPUT_LIMIT * 4) output = output.slice(-OUTPUT_LIMIT * 2);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    const killChild = () => killProcessTree(child.pid, "SIGKILL");
    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);
    signal?.addEventListener("abort", killChild, { once: true });
    // The command runs in its own process group and would outlive a worker
    // stopped by cancel (SIGTERM) or Ctrl+C. The process itself is left to
    // the command runtime, which interrupts the run so its finalizers run.
    for (const name of TERMINATING) process.once(name, killChild);
    const done = (exitCode: number | null, error?: Error) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", killChild);
      for (const name of TERMINATING) process.removeListener(name, killChild);
      if (signal?.aborted) {
        reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason)));
        return;
      }
      if (error) append(`\n${error.message}`);
      if (timedOut) append(`\nTimed out after ${Math.round(timeoutMs / 1000)}s.`);
      resolve({ passed: exitCode === 0 && !timedOut, exitCode, timedOut, output: tailText(output) });
    };
    child.on("error", (err) => done(null, err));
    let drain: NodeJS.Timeout | undefined;
    // A background process the command started can keep the pipes open after
    // the command exits; stop reading them so the run still ends.
    child.once("exit", () => {
      drain = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, PIPE_DRAIN_MS);
    });
    child.on("close", (code) => {
      clearTimeout(drain);
      done(code);
    });
  });
}

/** One line that says how a verify run failed. */
export function describeVerifyFailure(cmd: string, run: VerifyRun): string {
  const how = run.timedOut ? "timed out" : run.exitCode === null ? "could not start" : `exited with code ${run.exitCode}`;
  return `\`${cmd}\` ${how}`;
}

export interface RetryProgress {
  readonly attempt: number;
  readonly retries: number;
}

/** The message that sends a failed verify run back to OpenCode. */
export function verifyRetryPrompt(cmd: string, run: VerifyRun, { attempt, retries }: RetryProgress): string {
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
