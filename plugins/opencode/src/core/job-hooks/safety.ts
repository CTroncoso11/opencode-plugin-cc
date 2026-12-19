// Safety pack: the edit rules of the run's session and the snapshots that
// undo needs (the registration is in src/lib/job-hooks/safety.ts).

import { Effect } from "effect";
import { getConfig } from "../../lib/config.ts";
import { findJob, workspaceJobs } from "../../lib/job-control.ts";
import { isRecord, isStringArray } from "../../lib/json.ts";
import { editAllowed, editRulesFor, permissionRules, replaceRules, type EditRules, type PermissionRule } from "../../lib/path-rules.ts";
import { assertNoSecrets } from "../../lib/secret-scan.ts";
import type { JobData } from "../../lib/state.ts";
import type { JobContext } from "../domain/hooks.ts";
import { attempt, messageOf } from "../errors.ts";
import { ProcessLive } from "../services/Process.ts";
import { IsolationEnv, recordJobEnd, sweepSnapshots } from "../task-isolation.ts";
import { sessionOf, setPermissions } from "./client.ts";

const stringList = (value: unknown): string[] => (isStringArray(value) ? value : []);

const rulesOf = (job: JobData): PermissionRule[] => permissionRules(isRecord(job["editRules"]) ? job["editRules"]["rules"] : undefined);

/** The edit rules an earlier run added to the same OpenCode session. */
const previousRules = (ctx: JobContext): PermissionRule[] =>
  workspaceJobs(ctx.workspace)
    .filter((job) => job.id !== ctx.job.id && job.opencodeSessionId === ctx.sessionId)
    .flatMap(rulesOf);

const NO_RULES: Omit<EditRules, "protected"> = { allow: [], allowProtected: false, scope: [], guard: [], rules: [] };

/** Put the run's edit rules (allowed paths, protected paths) on its session, in place of the rules an earlier run added. */
const applyEditRules = (ctx: JobContext) =>
  Effect.gen(function* () {
    const flags = ctx.options.flags ?? {};
    const previous = previousRules(ctx);
    const edit = ctx.options.isWrite
      ? editRulesFor({
        allowPaths: stringList(flags["allow-path"]),
        protectedPaths: getConfig(ctx.workspace).protectedPaths,
        allowProtected: Boolean(flags["allow-protected"]),
        workspace: ctx.workspace,
        root: ctx.directory,
      })
      : NO_RULES;
    if (edit.rules.length > 0 || previous.length > 0) {
      const session = yield* sessionOf(ctx);
      yield* setPermissions(ctx, replaceRules(session.permissions ?? [], previous, edit));
    }
    if (!ctx.options.isWrite) return;
    ctx.update({ editRules: { allow: edit.allow, allowProtected: edit.allowProtected, rules: edit.rules } });
    ctx.log(`Edit rules: ${edit.allow.length > 0 ? `only ${edit.allow.join(", ")}` : "any path"}; protected paths ${edit.allowProtected ? "allowed" : "denied"}`);
  });

/** Refuse a prompt with a secret, set the edit rules, and clean up old snapshots. */
export const guardRun = (ctx: JobContext) =>
  Effect.gen(function* () {
    yield* attempt(() => assertNoSecrets(ctx.prompt, { allow: Boolean(ctx.options.flags?.["allow-secrets"]) }));
    yield* applyEditRules(ctx);
    yield* sweepSnapshots(ctx.workspace).pipe(
      Effect.provide(ProcessLive),
      Effect.catchDefect((defect) => Effect.sync(() => ctx.log(`Could not clean up old job snapshots: ${messageOf(defect)}`))),
    );
  });

const recordAfterState = (ctx: JobContext) =>
  Effect.gen(function* () {
    const job: JobData = findJob(ctx.workspace, ctx.job.id) ?? ctx.job;
    const fields = yield* recordJobEnd(ctx.workspace, job, { client: ctx.client, directory: ctx.directory });
    if (Object.keys(fields).length > 0) ctx.update(fields);
    const filesChanged = job["filesChanged"];
    const changed = fields.editedFiles ?? fields.isolation?.files ?? (isRecord(filesChanged) ? stringList(filesChanged["files"]) : []);
    const outside = changed.filter((file) => !editAllowed(file, rulesOf(job)));
    if (outside.length > 0) {
      ctx.update({ editViolations: outside });
      ctx.log(`Files changed outside the edit rules: ${outside.join(", ")}`);
    }
  });

/** Store what the run changed for undo and apply, and report edits outside the rules; a failure is logged. */
export const recordRunEnd = (ctx: JobContext) =>
  recordAfterState(ctx).pipe(
    Effect.provide(IsolationEnv),
    Effect.catch((failure) => Effect.sync(() => ctx.log(`Could not record the job's changes for undo/apply: ${failure.message}`))),
  );

