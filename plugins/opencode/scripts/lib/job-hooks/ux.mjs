// UX pack: --title, --recipe, --file and --notify on task runs, and the
// parent job of a resumed session.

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

extendOptions("review", { valueOptions: ["title"], validate: normalizeTitle });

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
  onAfterRun(ctx, result) {
    try {
      if (ctx.options.flags?.notify !== true && !getConfig(ctx.workspace).notify) return;
      const label = `${jobTitle(ctx.job) ?? "task"} (${ctx.job.id})`;
      if (result.ok) {
        notifier.send("OpenCode job completed", label);
      } else {
        const reason = oneLine(ctx.stopReason ?? result.error?.message ?? "no details");
        notifier.send(ctx.stopReason ? "OpenCode job stopped" : "OpenCode job failed", `${label}: ${reason}`);
      }
    } catch {
      // A notification never changes the job's outcome.
    }
  },
});
