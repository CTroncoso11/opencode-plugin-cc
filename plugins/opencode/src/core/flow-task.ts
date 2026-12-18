// Run one OpenCode task through the companion and wait for it: the shared
// step of flows, tdd, fanout-split and judge.

import { Effect } from "effect";
import { EXIT } from "../lib/errors.ts";
import { CommandFailedError } from "./errors.ts";
import { FlowHost } from "./services/FlowHost.ts";

export const MAX_WAIT_ROUNDS = 25;
const WAIT_SECONDS = "570";
const STARTED = /started in background: (\S+)/;

export interface TaskCall {
  readonly cwd: string;
  readonly prompt: string;
  readonly model?: string | undefined;
  readonly agent?: "plan" | "build";
  /** Further `task` flags, such as limits, --isolate and --verify. */
  readonly flags?: ReadonlyArray<string>;
  readonly title?: string | undefined;
}

export interface TaskOutcome {
  readonly jobId: string;
  readonly ok: boolean;
  readonly exitCode: number;
  /** The job report (stdout of wait-and-result). */
  readonly text: string;
}

const failure = (what: string, result: { readonly stdout: string; readonly stderr: string }) =>
  new CommandFailedError({ message: `${what}: ${(result.stderr || result.stdout).trim().split("\n").at(-1) ?? "no output"}` });

/** Start a background task with the prompt on stdin, then wait for it; a task still running after the last round fails. */
export const runTask = (call: TaskCall): Effect.Effect<TaskOutcome, CommandFailedError, FlowHost> =>
  Effect.gen(function* () {
    const host = yield* FlowHost;
    const args = [
      "--background", "--unattended", "--prompt-file", "-",
      ...(call.agent ? ["--agent", call.agent] : []),
      ...(call.model ? ["--model", call.model] : []),
      ...(call.title ? ["--title", call.title] : []),
      ...(call.flags ?? []),
    ];
    const started = yield* host.run("task", args, { cwd: call.cwd, input: call.prompt });
    const jobId = STARTED.exec(started.stdout)?.[1];
    if (started.exitCode !== EXIT.OK || !jobId) return yield* failure("The task did not start", started);
    for (let round = 0; round < MAX_WAIT_ROUNDS; round++) {
      const waited = yield* host.run("wait-and-result", [jobId, "--max-wait", WAIT_SECONDS], { cwd: call.cwd });
      if (waited.exitCode === EXIT.RUNNING) continue;
      return { jobId, ok: waited.exitCode === EXIT.OK, exitCode: waited.exitCode, text: waited.stdout };
    }
    return yield* new CommandFailedError({ message: `Task ${jobId} still runs after ${MAX_WAIT_ROUNDS} waits; check it with status ${jobId}.` });
  });

/** The last line `LABEL: value` of a model answer, case-insensitive; the value in upper case. */
export function lastLabel(text: string, label: string): string | null {
  const matches = [...text.matchAll(new RegExp(`^[\\s>*_-]*${label}\\s*:\\s*\\**\\s*([A-Za-z]+)`, "gim"))];
  return matches.at(-1)?.[1]?.toUpperCase() ?? null;
}
