import { entryCommandName } from "../lib/command-name.ts";
import type { ExitCode } from "../lib/errors.ts";
import { runCommand } from "./runtime.ts";

type Run = (argv: ReadonlyArray<string>) => Promise<ExitCode>;

/**
 * Subcommands implemented with Effect. The companion sends these here. Each
 * module exports its program and the Layer of the services it uses, and is
 * loaded on demand, so a call loads only its own code.
 */
const COMMANDS = {
  setup: async (argv) => {
    const { setup, layer } = await import("./commands/setup.ts");
    return runCommand("setup", setup(argv), layer);
  },
  status: async (argv) => {
    const { status, layer } = await import("./commands/status.ts");
    return runCommand("status", status(argv), layer);
  },
  // run and followup run task too; messages name the subcommand that was called.
  task: async (argv) => {
    const { task, layer } = await import("./commands/task.ts");
    return runCommand(entryCommandName(), task(argv), layer);
  },
  "task-worker": async (argv) => {
    const { taskWorker, layer } = await import("./commands/task-worker.ts");
    return runCommand("task-worker", taskWorker(argv), layer);
  },
  "task-resume-candidate": async (argv) => {
    const { taskResumeCandidate, layer } = await import("./commands/task-resume-candidate.ts");
    return runCommand("task-resume-candidate", taskResumeCandidate(argv), layer);
  },
  cancel: async (argv) => {
    const { cancel, layer } = await import("./commands/cancel.ts");
    return runCommand("cancel", cancel(argv), layer);
  },
  followup: async (argv) => {
    const { followup, layer } = await import("./commands/followup.ts");
    return runCommand("followup", followup(argv), layer);
  },
  statusline: async (argv) => {
    const { statusline, layer } = await import("./commands/statusline.ts");
    return runCommand("statusline", statusline(argv), layer);
  },
  "sync-rules": async (argv) => {
    const { syncRules, layer } = await import("./commands/sync-rules.ts");
    return runCommand("sync-rules", syncRules(argv), layer);
  },
} as const satisfies Record<string, Run>;

export type CoreCommand = keyof typeof COMMANDS;

export function runCoreCommand(name: CoreCommand, argv: ReadonlyArray<string>): Promise<ExitCode> {
  return COMMANDS[name](argv);
}
