// UX pack: --title, --recipe and --file on task runs, the parent job of a
// resumed session, and --notify when a task or review ends.

import path from "node:path";
import { extendOptions, workspaceOption } from "../args.mjs";
import { registerJobHook } from "../job-hooks.mjs";
import { oneLine, usageError } from "../errors.mjs";
import { getConfig } from "../config.mjs";
import { applyRecipe, findRecipe } from "../recipes.mjs";
import { displayPath, resolveAttachments } from "../attachments.mjs";
import { jobTitle } from "../job-filters.mjs";
import { locateJob } from "../job-control.mjs";
import { notifier } from "../notify.mjs";
import { onJobFinished } from "../tracked-jobs.mjs";

/**
 * Reject an empty --title and trim the given one.
 * @param {Record<string, unknown>} options
 */
function normalizeTitle(options) {
  if (options.title === undefined) return;
  options.title = String(options.title).trim();
  if (!options.title) throw usageError("--title needs text.");
}

extendOptions("task", {
  valueOptions: ["title", "recipe"],
  booleanOptions: ["notify"],
  listOptions: ["file"],
  validate: (options, positional, workspace) => {
    normalizeTitle(options);
    if (options.recipe !== undefined) {
      const recipe = findRecipe(String(options.recipe), workspace);
      if (recipe.model && options.model === undefined) options.model = recipe.model;
      if (recipe.agent && options.agent === undefined) options.agent = recipe.agent;
    }
    if (options.file) {
      options.file = resolveAttachments(options.file, path.resolve(workspaceOption(options) ?? process.cwd()), workspace);
    }
  },
});

extendOptions("review", { valueOptions: ["title"], booleanOptions: ["notify"], validate: normalizeTitle });

registerJobHook({
  id: "ux",
  onBeforePrompt(ctx) {
    const flags = ctx.options.flags ?? {};
    const fields = {};
    if (flags.title && !ctx.job.title) fields.title = flags.title;
    if (flags.recipe) {
      const recipe = findRecipe(String(flags.recipe), ctx.workspace);
      ctx.prompt = applyRecipe(recipe.prompt, ctx.prompt);
      fields.recipe = recipe.name;
    }
    if (flags.file?.length) {
      ctx.files.push(...flags.file);
      fields.files = flags.file.map((file) => displayPath(ctx.workspace, file));
    }
    if (flags["resume-job"] && !ctx.job.parentJobId) {
      const parent = locateJob(String(flags["resume-job"]), ctx.workspace).job;
      if (parent) fields.parentJobId = parent.id;
    }
    if (Object.keys(fields).length > 0) ctx.update(fields);
  },
});

onJobFinished((job, workspace) => {
  if (job.status === "cancelled") return;
  if (job.notify !== true && job.request?.flags?.notify !== true && !getConfig(workspace).notify) return;
  const label = `${jobTitle(job) ?? job.type ?? "job"} (${job.id})`;
  if (job.status === "completed") {
    notifier.send("OpenCode job completed", label);
  } else {
    const reason = oneLine(job.stopReason ?? job.errorMessage ?? "no details");
    notifier.send(job.stopReason ? "OpenCode job stopped" : "OpenCode job failed", `${label}: ${reason}`);
  }
});
