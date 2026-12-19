// Git commands of the worktree and pool programs, run with the Process service.

import { Effect } from "effect";
import type { RunOptions } from "../lib/process.ts";
import { GitError } from "./errors.ts";
import { Process } from "./services/Process.ts";

/** Run git and return stdout, or fail with git's own message. */
export const gitText = (cwd: string, args: ReadonlyArray<string>, options: Omit<RunOptions, "cwd"> = {}) =>
  Effect.gen(function* () {
    const { stdout, stderr, exitCode } = yield* (yield* Process).run("git", args, { cwd, ...options });
    if (exitCode !== 0) return yield* new GitError({ message: `git ${args[0]} failed: ${(stderr || stdout).trim()}` });
    return stdout;
  });

/** Whether a git command succeeds. */
export const gitSucceeds = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    return (yield* (yield* Process).run("git", args, { cwd })).exitCode === 0;
  });

/** The trimmed stdout of a git command, or null when it fails. */
export const gitOutput = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { stdout, exitCode } = yield* (yield* Process).run("git", args, { cwd });
    return exitCode === 0 ? stdout.trim() : null;
  });
