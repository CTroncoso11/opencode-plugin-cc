// One line for a status bar: active OpenCode jobs and today's spend. Reads
// only local job state and the audit log, never the OpenCode server, so it
// stays fast.

import { Clock, Console, Duration, Effect, Layer, Option, Schema } from "effect";
import { totalCostUSD } from "../../lib/audit.ts";
import { EXIT, type ExitCode } from "../../lib/errors.ts";
import { formatDuration, isActiveJob } from "../../lib/jobs.ts";
import { isRecord } from "../../lib/json.ts";
import { commandInput } from "../cli.ts";
import type { AuditFilter } from "../domain/audit.ts";
import { longestEta } from "../domain/control.ts";
import { StatuslineOptions } from "../domain/flags.ts";
import type { CompanionFailure } from "../errors.ts";
import { AuditLog, AuditLogLive } from "../services/AuditLog.ts";
import { Process, ProcessLive } from "../services/Process.ts";
import { Settings, SettingsLive } from "../services/Settings.ts";
import { StateStore, StateStoreWithLock } from "../services/StateStore.ts";
import { Workspace, WorkspaceOnGit } from "../services/Workspace.ts";
import { startOfDay } from "../time.ts";

export const STDIN_WAIT = Duration.millis(300);

export interface StatuslineSummary {
  readonly workspace: string | null;
  readonly running: number;
  readonly stale: number;
  readonly today: { readonly jobs: number; readonly failed: number; readonly costUSD: number };
  readonly dailyBudgetUSD: number | null;
  /** The longest time a running job has left, from similar finished jobs; null without enough history. */
  readonly etaMs: number | null;
}

export type StatuslineView = Pick<StatuslineSummary, "running" | "today" | "dailyBudgetUSD"> & { readonly stale?: number; readonly etaMs?: number | null };

/** The standard input the status line reads. */
export interface StatusInputStream extends NodeJS.ReadableStream {
  readonly isTTY?: boolean;
  destroy(): unknown;
}

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/**
 * The JSON Claude Code pipes to a statusLine command, when there is one: what
 * arrives before the stream ends or `STDIN_WAIT` passes. Text that is not
 * JSON is none.
 */
export const readStatusInput = (stdin: StatusInputStream): Effect.Effect<unknown> =>
  Effect.suspend(() => {
    if (stdin.isTTY) return Effect.succeed(null);
    let data = "";
    const onData = (chunk: string) => {
      data += chunk;
    };
    const ended = Effect.callback<void>((resume) => {
      const done = () => resume(Effect.void);
      stdin.once("end", done);
      stdin.once("error", done);
      return Effect.sync(() => {
        stdin.off("end", done);
        stdin.off("error", done);
      });
    });
    stdin.setEncoding("utf8");
    stdin.on("data", onData);
    return ended.pipe(
      Effect.timeoutOption(STDIN_WAIT),
      Effect.ensuring(Effect.sync(() => {
        stdin.off("data", onData);
        stdin.destroy();
      })),
      Effect.map(() => (data.trim() ? Option.getOrNull(decodeJson(data)) : null)),
    );
  });

/** The folder Claude Code reports in its status line input. */
export function inputDirectory(input: unknown): string | undefined {
  const reported = isRecord(input) ? input["workspace"] : undefined;
  const dir = (isRecord(reported) ? reported["current_dir"] : undefined) ?? (isRecord(input) ? input["cwd"] : undefined);
  return typeof dir === "string" ? dir : undefined;
}

const dailyBudgetOf = (settings: unknown): number | undefined => {
  const budgets = isRecord(settings) ? settings["budgets"] : undefined;
  const daily = isRecord(budgets) ? budgets["dailyUSD"] : undefined;
  return typeof daily === "number" ? daily : undefined;
};

/**
 * Active jobs count as running while their companion process lives; the
 * others are stale until `status` or `heal` settles them. Today's jobs and
 * spend come from the audit log, like the daily budget check, so pruned jobs
 * still count: every workspace's against the global `budgets.dailyUSD`, or,
 * when the workspace sets its own daily budget, the workspace's alone. The
 * stop review gate adds spend but no job.
 */
export const summarize = (workspace: string, all: boolean) =>
  Effect.gen(function* () {
    const store = yield* StateStore;
    const settings = yield* Settings;
    const audit = yield* AuditLog;
    const processes = yield* Process;

    const states = yield* store.workspacesWith(workspace);
    const ownBudget = all ? undefined : dailyBudgetOf(yield* settings.scope(workspace));
    const budget = ownBudget ?? (yield* settings.get()).budgets.dailyUSD;
    const sinceMs = yield* startOfDay;
    const filter: AuditFilter = ownBudget === undefined ? { sinceMs } : { workspace, sinceMs };
    const entries = yield* audit.read(filter);
    const jobs = entries.filter((entry) => entry.jobId);

    const stored = all ? states.flatMap((entry) => entry.jobs) : states[0]?.jobs ?? [];
    const active = stored.filter(isActiveJob);
    const alive = yield* Effect.forEach(active, (job) => (job.pid ? processes.isAlive(job.pid) : Effect.succeed(true)));
    const stale = alive.filter((live) => !live).length;
    const etaMs = longestEta(stored, active.filter((_, i) => alive[i]), yield* Clock.currentTimeMillis);
    const summary: StatuslineSummary = {
      workspace: all ? null : workspace,
      running: active.length - stale,
      stale,
      today: {
        jobs: jobs.length,
        failed: jobs.filter((entry) => entry.outcome === "failed").length,
        costUSD: totalCostUSD(entries),
      },
      dailyBudgetUSD: budget ?? null,
      etaMs,
    };
    return summary;
  });

const usd = (value: number): string => (value > 0 && value < 0.005 ? "<$0.01" : `$${value.toFixed(2)}`);

export function formatStatusline({ running, stale = 0, today, dailyBudgetUSD, etaMs = null }: StatuslineView): string {
  const eta = running > 0 && etaMs !== null ? [`eta ${formatDuration(etaMs)}`] : [];
  const activity = [running > 0 ? `${running} running` : "idle", ...eta, ...(stale > 0 ? [`${stale} stale`] : [])].join(", ");
  if (today.jobs === 0) return `OpenCode: ${activity}`;
  const spend = dailyBudgetUSD === null ? usd(today.costUSD) : `${usd(today.costUSD)}/${usd(dailyBudgetUSD)}`;
  const failed = today.failed > 0 ? `, ${today.failed} failed` : "";
  return `OpenCode: ${activity} | today ${spend} (${today.jobs} job${today.jobs === 1 ? "" : "s"}${failed})`;
}

export const statuslineWith = (
  argv: ReadonlyArray<string>,
  input: Effect.Effect<unknown>,
): Effect.Effect<ExitCode, CompanionFailure, AuditLog | Process | Settings | StateStore | Workspace> =>
  Effect.gen(function* () {
    const reported = inputDirectory(yield* input);
    const { options, workspace: cwdWorkspace } = yield* commandInput(argv, StatuslineOptions);
    const workspace = options.cwd === undefined && options.workspace === undefined && reported !== undefined
      ? yield* (yield* Workspace).resolve(reported).pipe(Effect.orElseSucceed(() => cwdWorkspace))
      : cwdWorkspace;
    const summary = yield* summarize(workspace, options.all === true);
    yield* Console.log(options.json ? JSON.stringify(summary) : formatStatusline(summary));
    return EXIT.OK;
  });

export const statusline = (argv: ReadonlyArray<string>) => statuslineWith(argv, readStatusInput(process.stdin));

export const layer = Layer.mergeAll(AuditLogLive, ProcessLive, SettingsLive, StateStoreWithLock, WorkspaceOnGit);
