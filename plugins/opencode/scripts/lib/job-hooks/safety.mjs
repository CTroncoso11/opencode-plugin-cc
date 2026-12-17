// Safety pack: --isolate, --allow-path, --allow-protected, --allow-secrets,
// and the snapshots that undo needs.

import path from "node:path";
import { extendOptions, readPrompt } from "../args.mjs";
import { usageError } from "../errors.mjs";
import { getConfig } from "../config.mjs";
import { snapshotWorktree } from "../git.mjs";
import { findJob } from "../job-control.mjs";
import { registerJobHook } from "../job-hooks.mjs";
import { loadState } from "../state.mjs";
import { captureIsolation } from "../isolation.mjs";
import { editAllowed, editRulesFor, normalizePathGlob, replaceRules } from "../path-rules.mjs";
import { assertNoSecrets } from "../secret-scan.mjs";

export const TASK_COMMANDS = ["task", "run"];

for (const command of TASK_COMMANDS) {
  extendOptions(command, {
    booleanOptions: ["isolate", "allow-protected", "allow-secrets"],
    listOptions: ["allow-path"],
    validate: (options, positional) => {
      for (const glob of options["allow-path"] ?? []) {
        if (!path.isAbsolute(glob)) normalizePathGlob(glob);
      }
      if (options["allow-path"] && options.agent === "plan") {
        throw usageError("--allow-path limits edits; the plan agent makes none.");
      }
      if (!options["allow-secrets"]) assertNoSecrets(readPrompt(options, positional));
    },
  });
}

/**
 * The edit rules an earlier run added to the same OpenCode session.
 * @param {import("../job-hooks.mjs").JobContext} ctx
 */
function previousRules(ctx) {
  return (loadState(ctx.workspace).jobs ?? [])
    .filter((job) => job.id !== ctx.job.id && job.opencodeSessionId === ctx.sessionId)
    .flatMap((job) => job.editRules?.rules ?? []);
}

async function applyEditRules(ctx) {
  const flags = ctx.options.flags ?? {};
  const previous = previousRules(ctx);
  const edit = ctx.options.isWrite
    ? editRulesFor({
      allowPaths: flags["allow-path"] ?? [],
      protectedPaths: getConfig(ctx.workspace).protectedPaths,
      allowProtected: Boolean(flags["allow-protected"]),
      workspace: ctx.workspace,
      root: ctx.directory,
    })
    : { allow: [], allowProtected: false, scope: [], guard: [], rules: [] };
  if (edit.rules.length > 0 || previous.length > 0) {
    const session = await ctx.client.getSession(ctx.sessionId);
    await ctx.client.setSessionPermissions(ctx.sessionId, replaceRules(session.permissions ?? [], previous, edit));
  }
  if (!ctx.options.isWrite) return;
  ctx.update({ editRules: { allow: edit.allow, allowProtected: edit.allowProtected, rules: edit.rules } });
  ctx.log(`Edit rules: ${edit.allow.length > 0 ? `only ${edit.allow.join(", ")}` : "any path"}; protected paths ${edit.allowProtected ? "allowed" : "denied"}`);
}

async function recordAfterState(ctx) {
  const job = findJob(ctx.workspace, ctx.job.id) ?? ctx.job;
  if (job.worktree) {
    ctx.update({ isolation: await captureIsolation(ctx.workspace, job.id, job.worktree) });
  } else if (job.worktreeBefore) {
    const after = await snapshotWorktree(ctx.directory);
    if (after) ctx.update({ worktreeAfter: after });
  }
  const rules = job.editRules?.rules ?? [];
  const outside = (job.filesChanged?.files ?? []).filter((file) => !editAllowed(file, rules));
  if (outside.length > 0) {
    ctx.update({ editViolations: outside });
    ctx.log(`Files changed outside the edit rules: ${outside.join(", ")}`);
  }
}

registerJobHook({
  id: "safety",
  onBeforePrompt: async (ctx) => {
    assertNoSecrets(ctx.prompt, { allow: Boolean(ctx.options.flags?.["allow-secrets"]) });
    await applyEditRules(ctx);
  },
  onAfterRun: async (ctx) => {
    try {
      await recordAfterState(ctx);
    } catch (error) {
      ctx.log(`Could not record the job's changes for undo/apply: ${error.message}`);
    }
  },
});
