// --verify: run a shell command after a task and, with --verify-retries,
// send its failure back to the same OpenCode session.

import fs from "node:fs";
import path from "node:path";
import type { VerifyRun } from "../core/domain/verify.ts";
import { usageError } from "./errors.ts";
import { resolveExecutable } from "./process.ts";

export type { VerifyRun };

const IS_WINDOWS = process.platform === "win32";
export const MAX_VERIFY_RETRIES = 10;
export const VERIFY_TIMEOUT_MS = Number(process.env["OPENCODE_VERIFY_TIMEOUT_MS"]) || 900_000;
export const OUTPUT_LIMIT = 8_000;
export const PIPE_DRAIN_MS = 1_000;
export const TERMINATING: ReadonlyArray<NodeJS.Signals> = ["SIGTERM", "SIGINT"];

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
  readonly timeoutMs?: number | undefined;
}

/**
 * Run a verify command through a shell in `cwd`; the program is in
 * src/core/verify.ts, which loads on the first run. An aborted `signal`
 * kills the command and rejects with its reason.
 */
export const runVerifyCommand = async (cmd: string, options: VerifyCommandOptions): Promise<VerifyRun> =>
  (await import("../core/verify.ts")).runVerifyCommandPromise(cmd, options);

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
