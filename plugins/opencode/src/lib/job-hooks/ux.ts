// UX pack: --title, --recipe and --file on task runs, the parent job of a
// resumed session, and --notify when a task or review ends.

import path from "node:path";
import { extendOptions, workspaceOption, type ParsedOptions } from "../args.ts";
import { displayPath, resolveAttachments } from "../attachments.ts";
import { getConfig } from "../config.ts";
import { oneLine, usageError } from "../errors.ts";
import { locateJob } from "../job-control.ts";
import { registerJobHook } from "../job-hooks.ts";
import { jobTitle } from "../jobs.ts";
import { isStringArray, stringField } from "../json.ts";
import { notifier } from "../notify.ts";
import { applyRecipe, findRecipe } from "../recipes.ts";
import { onJobFinished } from "../tracked-jobs.ts";

type UxFields = {
  title?: string;
  recipe?: string;
  files?: string[];
  parentJobId?: string;
};

/** Reject an empty --title and trim the given one. */
function normalizeTitle(options: ParsedOptions): void {
  if (options["title"] === undefined) return;
  const title = String(options["title"]).trim();
  options["title"] = title;
  if (!title) throw usageError("--title needs text.");
}

extendOptions("task", {
  valueOptions: ["title", "recipe"],
  booleanOptions: ["notify"],
  listOptions: ["file"],
  validate: (options, _positional, workspace) => {
    normalizeTitle(options);
    if (options["recipe"] !== undefined) {
      const recipe = findRecipe(String(options["recipe"]), workspace);
      if (recipe.model && options["model"] === undefined) options["model"] = recipe.model;
      if (recipe.agent && options["agent"] === undefined) options["agent"] = recipe.agent;
    }
    const files = options["file"];
    if (isStringArray(files)) {
      options["file"] = resolveAttachments(files, path.resolve(workspaceOption(options) ?? process.cwd()), workspace);
    }
  },
});

extendOptions("review", { valueOptions: ["title"], booleanOptions: ["notify"], validate: normalizeTitle });

registerJobHook({
  id: "ux",
  onBeforePrompt(ctx) {
    const flags = ctx.options.flags ?? {};
    const fields: UxFields = {};
    const title = stringField(flags, "title");
    if (title && !ctx.job.title) fields.title = title;
    if (flags["recipe"]) {
      const recipe = findRecipe(String(flags["recipe"]), ctx.workspace);
      ctx.prompt = applyRecipe(recipe.prompt, ctx.prompt);
      fields.recipe = recipe.name;
    }
    const files = flags["file"];
    if (isStringArray(files) && files.length > 0) {
      ctx.files.push(...files);
      fields.files = files.map((file) => displayPath(ctx.workspace, file));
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
  if (job["notify"] !== true && job.request?.flags?.["notify"] !== true && !getConfig(workspace).notify) return;
  const label = `${jobTitle(job) ?? job.type ?? "job"} (${job.id})`;
  if (job.status === "completed") {
    notifier.send("OpenCode job completed", label);
  } else {
    const reason = oneLine(job.stopReason ?? job.errorMessage ?? "no details");
    notifier.send(job.stopReason ? "OpenCode job stopped" : "OpenCode job failed", `${label}: ${reason}`);
  }
});
