import { Console, Effect, Layer } from "effect";
import { EXIT } from "../../lib/errors.ts";
import { retentionOf, type Retention } from "../../lib/prune.ts";
import { commandInput } from "../cli.ts";
import { PruneOptions } from "../domain/flags.ts";
import { UsageError } from "../errors.ts";
import { JobPruner, JobPrunerLive, type PruneReport } from "../services/JobPruner.ts";
import { Settings, SettingsLive } from "../services/Settings.ts";
import { StateStore, StateStoreWithLock } from "../services/StateStore.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";

const WHOLE_NUMBER = /^\d+$/;

/** A whole number of 0 or more (0 means no limit), or undefined when the flag is not given. */
const wholeNumber = (flag: string, value: string | undefined) =>
  value === undefined || WHOLE_NUMBER.test(value)
    ? Effect.succeed(value === undefined ? undefined : Number(value))
    : Effect.fail(new UsageError({ message: `--${flag} needs a whole number of 0 or more (0 means no limit).` }));

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const describe = (report: PruneReport): string => {
  const verb = report.dryRun ? "Would remove" : "Removed";
  const resources = [
    ...(report.auditRemoved ? [`${report.auditRemoved} audit line(s)`] : []),
    ...(report.orphanWorktrees?.length ? [`${report.orphanWorktrees.length} orphan worktree(s)`] : []),
    ...(report.staleLocks ? [`${report.staleLocks} stale lock(s)`] : []),
  ];
  const extra = resources.length > 0 ? ` Also ${report.dryRun ? "would remove" : "removed"} ${resources.join(", ")}.` : "";
  return `${verb} ${report.removedJobs.length} job(s) and ${report.removedFiles} file(s) (${formatBytes(report.freedBytes)}) in ${report.workspace}; ${report.keptJobs} job(s) kept.${extra}`;
};

/** Prune one workspace with its configured retention and the overrides. */
const pruneOne = (workspace: string, overrides: Retention, dryRun: boolean) =>
  Effect.gen(function* () {
    const retention = retentionOf(yield* (yield* Settings).get(workspace), overrides);
    return yield* (yield* JobPruner).prune(workspace, { ...retention, dryRun });
  });

export const prune = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { options, workspace } = yield* commandInput(argv, PruneOptions);
    const days = yield* wholeNumber("days", options.days);
    const maxJobs = yield* wholeNumber("max-jobs", options["max-jobs"]);
    const overrides: Retention = { ...(days === undefined ? {} : { days }), ...(maxJobs === undefined ? {} : { maxJobs }) };
    const dryRun = options["dry-run"] === true;
    const workspaces = options.all === true
      ? (yield* (yield* StateStore).listWorkspaces).map((entry) => entry.workspace)
      : [workspace];
    const reports = yield* Effect.forEach(workspaces, (each) => pruneOne(each, overrides, dryRun), { concurrency: 1 });
    if (!dryRun) {
      const pruner = yield* JobPruner;
      yield* Effect.forEach(reports, (report) => pruner.sweepSnapshots(report.workspace), { concurrency: 1, discard: true });
    }

    if (options.json) yield* Console.log(JSON.stringify({ dryRun, workspaces: reports }, null, 2));
    else if (reports.length === 0) yield* Console.log("No workspace state to prune.");
    else yield* Effect.forEach(reports, (report) => Console.log(describe(report)), { discard: true });
    return EXIT.OK;
  });

export const layer = Layer.mergeAll(JobPrunerLive, SettingsLive, StateStoreWithLock, WorkspaceOnGit);
