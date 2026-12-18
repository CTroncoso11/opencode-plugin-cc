// Subcommand registry. Each module exports `schema` (its options) and `run(argv)`.
// Add a new subcommand as a new file plus one line below, in alphabetical
// order inside the v3 block.

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Every module in these folders is loaded before a subcommand runs, so a
// pack adds report sections, job hooks or options without editing this file.
const EXTENSION_DIRS = ["../lib/report-sections", "../lib/job-hooks"];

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
  answer: await import("./answer.mjs"),
  apply: await import("./apply.mjs"),
  approve: await import("./approve.mjs"),
  "best-of": await import("./best-of.mjs"),
  cost: await import("./cost.mjs"),
  discard: await import("./discard.mjs"),
  fanout: await import("./fanout.mjs"),
  followup: await import("./followup.mjs"),
  models: await import("./models.mjs"),
  prune: await import("./prune.mjs"),
  queue: await import("./queue.mjs"),
  run: await import("./run.mjs"),
  statusline: await import("./statusline.mjs"),
  "sync-rules": await import("./sync-rules.mjs"),
  undo: await import("./undo.mjs"),
};

/**
 * Load the extension modules, in file-name order.
 */
export async function loadExtensions() {
  for (const dir of EXTENSION_DIRS.map((relative) => path.resolve(import.meta.dirname, relative))) {
    let names;
    try {
      names = fs.readdirSync(dir).filter((name) => name.endsWith(".mjs")).sort();
    } catch {
      continue;
    }
    for (const name of names) await import(pathToFileURL(path.join(dir, name)).href);
  }
}
