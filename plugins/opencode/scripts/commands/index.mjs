// Subcommand registry. Each module exports `schema` (its options) and `run(argv)`.
// Add a new subcommand as a new file plus one line below, in alphabetical
// order inside the v3 block. Modules load on demand, so a call loads only its
// own subcommand. Subcommands ported to the Effect core run through
// runCoreCommand and need no extensions.

import module from "node:module";

/**
 * @param {"setup" | "status"} name
 * @returns {{ run: (argv: string[]) => Promise<number>, core: true }}
 */
function core(name) {
  return {
    core: true,
    // The import is lazy, so the other subcommands never load Effect. Node
    // keeps the compiled code of what it imports from here on in its compile
    // cache (Bun has no such cache), which saves most of the cost of compiling
    // Effect in every process.
    run: async (argv) => {
      module.enableCompileCache?.();
      const { runCoreCommand } = await import("../../src/core/main.ts");
      return runCoreCommand(name, argv);
    },
  };
}

/** @typedef {{ run: (argv: string[]) => Promise<number | undefined | void>, core?: true }} CommandModule */

/** @type {Record<string, () => Promise<CommandModule> | CommandModule>} */
export const COMMANDS = {
  setup: () => core("setup"),
  review: () => import("./review.mjs"),
  task: () => import("./task.mjs"),
  "task-worker": () => import("./task-worker.mjs"),
  "task-resume-candidate": () => import("./task-resume-candidate.mjs"),
  status: () => core("status"),
  result: () => import("./result.mjs"),
  "wait-and-result": () => import("./wait-and-result.mjs"),
  cancel: () => import("./cancel.mjs"),
  heal: () => import("./heal.mjs"),
  doctor: () => import("./doctor.mjs"),
  config: () => import("./config.mjs"),
  // v3 commands (alphabetical)
  answer: () => import("./answer.mjs"),
  apply: () => import("./apply.mjs"),
  approve: () => import("./approve.mjs"),
  "best-of": () => import("./best-of.mjs"),
  cost: () => import("./cost.mjs"),
  discard: () => import("./discard.mjs"),
  fanout: () => import("./fanout.mjs"),
  followup: () => import("./followup.mjs"),
  models: () => import("./models.mjs"),
  prune: () => import("./prune.mjs"),
  queue: () => import("./queue.mjs"),
  run: () => import("./run.mjs"),
  statusline: () => import("./statusline.mjs"),
  "sync-rules": () => import("./sync-rules.mjs"),
  undo: () => import("./undo.mjs"),
};

/**
 * Packs that add report sections, job hooks or options, by file under lib/,
 * in the order they load. The bundle needs static imports, so a new pack file
 * gets a line here; tests/extensions.test.mjs checks the list against the folders.
 * @type {Record<string, () => Promise<unknown>>}
 */
export const EXTENSIONS = {
  "report-sections/cost-limits.mjs": () => import("../lib/report-sections/cost-limits.mjs"),
  "report-sections/flows-parallel.mjs": () => import("../lib/report-sections/flows-parallel.mjs"),
  "report-sections/flows-verify.mjs": () => import("../lib/report-sections/flows-verify.mjs"),
  "report-sections/interactive.mjs": () => import("../lib/report-sections/interactive.mjs"),
  "report-sections/model-routing.mjs": () => import("../lib/report-sections/model-routing.mjs"),
  "report-sections/review.mjs": () => import("../lib/report-sections/review.mjs"),
  "report-sections/runtime.mjs": () => import("../lib/report-sections/runtime.mjs"),
  "report-sections/safety.mjs": () => import("../lib/report-sections/safety.mjs"),
  "report-sections/ux.mjs": () => import("../lib/report-sections/ux.mjs"),
  "job-hooks/claude-efficiency.mjs": () => import("../lib/job-hooks/claude-efficiency.mjs"),
  "job-hooks/cost-limits.mjs": () => import("../lib/job-hooks/cost-limits.mjs"),
  "job-hooks/flows-verify.mjs": () => import("../lib/job-hooks/flows-verify.mjs"),
  "job-hooks/interactive.mjs": () => import("../lib/job-hooks/interactive.mjs"),
  "job-hooks/model-routing.mjs": () => import("../lib/job-hooks/model-routing.mjs"),
  "job-hooks/runtime.mjs": () => import("../lib/job-hooks/runtime.mjs"),
  "job-hooks/safety.mjs": () => import("../lib/job-hooks/safety.mjs"),
  "job-hooks/ux.mjs": () => import("../lib/job-hooks/ux.mjs"),
};

/** Load the extension modules, in the order of EXTENSIONS. */
export async function loadExtensions() {
  for (const load of Object.values(EXTENSIONS)) await load();
}

/**
 * The module of a subcommand, or undefined when there is none.
 * @param {string | undefined} name
 * @returns {Promise<CommandModule | undefined>}
 */
export async function loadCommand(name) {
  if (name === undefined || !Object.hasOwn(COMMANDS, name)) return undefined;
  return COMMANDS[name]();
}
