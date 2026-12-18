// Subcommand registry. Every subcommand runs in the Effect core
// (src/core/commands/<name>.ts, listed in src/core/main.ts). Add a new one with
// one name below, in alphabetical order inside the v3 block. The core loads on
// demand, so a call loads only its own subcommand.

import module from "node:module";
import type { CoreCommand } from "../core/main.ts";
import type { ExitCode } from "./errors.ts";

/** The subcommands, in the order the usage error lists them. */
export const COMMANDS: ReadonlyArray<CoreCommand> = [
  "setup", "review", "task", "task-worker", "task-resume-candidate", "status", "result", "wait-and-result", "cancel",
  "heal", "doctor", "config",
  // v3 commands (alphabetical)
  "agent-result", "answer", "apply", "approve", "best-of", "cost", "costs", "daemon", "dashboard", "diff", "discard",
  "fanout", "fanout-split", "fix-ci", "flow", "followup", "history", "issue", "judge", "models", "open", "open-pr",
  "policy", "pool", "prune", "queue", "route", "run", "save-recipe", "schedule", "selftest", "statusline", "sync-rules",
  "tdd", "undo", "update", "verify-related",
];

export const isCommand = (name: string | undefined): name is CoreCommand => COMMANDS.some((command) => command === name);

/**
 * Run a subcommand in the Effect core. The import is lazy, so the entry point
 * stays small. Node keeps the compiled code of what it imports from here on in
 * its compile cache (Bun has no such cache), which saves most of the cost of
 * compiling Effect in every process.
 */
export async function runCommand(name: CoreCommand, argv: ReadonlyArray<string>): Promise<ExitCode> {
  const cold = async (): Promise<ExitCode> => {
    module.enableCompileCache?.();
    const { runCoreCommand } = await import("../core/main.ts");
    return runCoreCommand(name, argv);
  };
  if (process.env["OPENCODE_COMPANION_WARM"] === "1") return (await import("./warm-client.ts")).warmOrCold(name, argv, cold);
  return cold();
}
