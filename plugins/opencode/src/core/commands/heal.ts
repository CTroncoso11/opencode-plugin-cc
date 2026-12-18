import { Console, Effect, Layer } from "effect";
import { EXIT } from "../../lib/errors.ts";
import { commandInput } from "../cli.ts";
import type { JobRecord } from "../domain/job.ts";
import { HealOptions } from "../domain/flags.ts";
import { loadPacks } from "../legacy.ts";
import { CompanionConfig, CompanionConfigLive } from "../services/CompanionConfig.ts";
import { JobHealer, JobHealerLive, type HealEntry } from "../services/JobHealer.ts";
import { StateStore, StateStoreWithLock } from "../services/StateStore.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";

/** What `heal --json` prints, in this key order. */
export interface HealReport {
  readonly workspaceRoot: string;
  readonly dryRun: boolean;
  readonly scanned: number;
  readonly actions: ReadonlyArray<HealEntry>;
}

/** The IDs of the jobs `include` selects that may have finished on the server unnoticed. */
export const stuckJobs = (workspace: string, include: (job: JobRecord) => boolean) =>
  Effect.gen(function* () {
    const { jobs } = yield* (yield* StateStore).load(workspace);
    return yield* (yield* JobHealer).healable(workspace, jobs.filter(include).map((job) => job.id));
  });

/** Heal jobs; healing writes job records, so the packs that keep jobs from being pruned are loaded first. */
export const healStuck = (workspace: string, jobIds: ReadonlyArray<string>, dryRun: boolean) =>
  Effect.gen(function* () {
    if (jobIds.length > 0) yield* loadPacks;
    return yield* (yield* JobHealer).healEach(workspace, jobIds, { dryRun });
  });

const renderHeal = ({ workspaceRoot, dryRun, scanned, actions }: HealReport): string => {
  const lines = [`## Auto-Heal ${dryRun ? "(dry-run)" : ""}\n`, `- Workspace: ${workspaceRoot}`, `- Scanned stuck jobs: ${scanned}`];
  if (actions.length === 0) return [...lines, "- No actions needed."].join("\n");
  lines.push(`- Actions: ${actions.length}\n`);
  for (const entry of actions) {
    const details = entry.details ? ` — ${JSON.stringify(entry.details)}` : "";
    lines.push(`- **${entry.id}**: ${entry.action}${details}`);
  }
  return lines.join("\n");
};

export const heal = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { options, workspace } = yield* commandInput(argv, HealOptions);
    const { claudeSessionId } = yield* CompanionConfig;
    const dryRun = options["dry-run"] === true;
    const mine = options.all !== true && claudeSessionId
      ? (job: JobRecord) => !job.sessionId || job.sessionId === claudeSessionId
      : () => true;
    const stuck = yield* stuckJobs(workspace, mine);
    const actions = yield* healStuck(workspace, stuck, dryRun);
    const report: HealReport = { workspaceRoot: workspace, dryRun, scanned: stuck.length, actions };
    yield* Console.log(options.json ? JSON.stringify(report, null, 2) : renderHeal(report));
    return EXIT.OK;
  });

export const layer = Layer.mergeAll(CompanionConfigLive, JobHealerLive, StateStoreWithLock, WorkspaceOnGit);
