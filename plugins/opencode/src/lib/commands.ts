// Subcommand registry. A JavaScript subcommand is scripts/commands/<name>.mjs
// (exports `schema` and `run(argv)`); one ported to the Effect core runs
// through runCoreCommand. Add a new subcommand with one line below, in
// alphabetical order inside the v3 block. Modules load on demand, so a call
// loads only its own subcommand.

import module from "node:module";
import type { CoreCommand } from "../core/main.ts";

export interface CommandModule {
  readonly run: (argv: string[]) => Promise<number | undefined | void>;
  /** Runs in the Effect core, which loads the extension packs it needs itself. */
  readonly core?: true;
}

/**
 * A subcommand of the Effect core. The import is lazy, so the other
 * subcommands never load Effect. Node keeps the compiled code of what it
 * imports from here on in its compile cache (Bun has no such cache), which
 * saves most of the cost of compiling Effect in every process.
 */
export function core(name: CoreCommand): CommandModule {
  return {
    core: true,
    run: async (argv) => {
      module.enableCompileCache?.();
      const { runCoreCommand } = await import("../core/main.ts");
      return runCoreCommand(name, argv);
    },
  };
}

export const COMMANDS: Readonly<Record<string, () => Promise<CommandModule> | CommandModule>> = {
  setup: () => core("setup"),
  review: () => import("../../scripts/commands/review.mjs"),
  task: () => core("task"),
  "task-worker": () => core("task-worker"),
  "task-resume-candidate": () => core("task-resume-candidate"),
  status: () => core("status"),
  result: () => import("../../scripts/commands/result.mjs"),
  "wait-and-result": () => import("../../scripts/commands/wait-and-result.mjs"),
  cancel: () => core("cancel"),
  heal: () => import("../../scripts/commands/heal.mjs"),
  doctor: () => import("../../scripts/commands/doctor.mjs"),
  config: () => import("../../scripts/commands/config.mjs"),
  // v3 commands (alphabetical)
  answer: () => import("../../scripts/commands/answer.mjs"),
  apply: () => import("../../scripts/commands/apply.mjs"),
  approve: () => import("../../scripts/commands/approve.mjs"),
  "best-of": () => import("../../scripts/commands/best-of.mjs"),
  cost: () => import("../../scripts/commands/cost.mjs"),
  discard: () => import("../../scripts/commands/discard.mjs"),
  fanout: () => import("../../scripts/commands/fanout.mjs"),
  followup: () => import("../../scripts/commands/followup.mjs"),
  models: () => import("../../scripts/commands/models.mjs"),
  prune: () => import("../../scripts/commands/prune.mjs"),
  queue: () => import("../../scripts/commands/queue.mjs"),
  run: () => import("../../scripts/commands/run.mjs"),
  statusline: () => import("../../scripts/commands/statusline.mjs"),
  "sync-rules": () => import("../../scripts/commands/sync-rules.mjs"),
  undo: () => import("../../scripts/commands/undo.mjs"),
};

/** The module of a subcommand, or undefined when there is none. */
export async function loadCommand(name: string | undefined): Promise<CommandModule | undefined> {
  if (name === undefined || !Object.hasOwn(COMMANDS, name)) return undefined;
  return COMMANDS[name]?.();
}
