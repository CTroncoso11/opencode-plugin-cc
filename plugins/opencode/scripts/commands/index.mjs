// Subcommand registry. Each module exports `schema` (its options) and `run(argv)`.
// Add a new subcommand as a new file plus one line below, in alphabetical
// order inside the v3 block.

export const COMMANDS = {
  setup: await import("./setup.mjs"),
  review: await import("./review.mjs"),
  task: await import("./task.mjs"),
  "task-worker": await import("./task-worker.mjs"),
  "task-resume-candidate": await import("./task-resume-candidate.mjs"),
  status: await import("./status.mjs"),
  result: await import("./result.mjs"),
  "wait-and-result": await import("./wait-and-result.mjs"),
  cancel: await import("./cancel.mjs"),
  heal: await import("./heal.mjs"),
  doctor: await import("./doctor.mjs"),
  config: await import("./config.mjs"),
  // v3 commands (alphabetical)
};
