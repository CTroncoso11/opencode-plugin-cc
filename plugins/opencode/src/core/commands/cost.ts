import { Clock, Console, Effect, Layer } from "effect";
import { auditLogPath, totalCostUSD } from "../../lib/audit.ts";
import { formatCount, formatUSD, summarizeAudit, type SpendSummary } from "../../lib/cost.ts";
import { EXIT } from "../../lib/errors.ts";
import { dayRanges, localDate } from "../../lib/local-day.ts";
import { requireCapability } from "../capabilities.ts";
import { commandInput } from "../cli.ts";
import { codegraphQueries } from "../codegraph-advice.ts";
import type { AuditFilter } from "../domain/audit.ts";
import { CostOptions, type CostFlags } from "../domain/flags.ts";
import { messageOf, UsageError } from "../errors.ts";
import { AuditLog, AuditLogLive } from "../services/AuditLog.ts";
import { OpenCode, OpenCodeLive } from "../services/OpenCode.ts";
import { Settings, SettingsLive } from "../services/Settings.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";
import { NO_SERVER_SPEND, serverSpend, serverSpendByProject, workspaceProjects, type ServerSpend } from "../spend.ts";
import { startOfDay } from "../time.ts";

export const MAX_DAYS = 90;

export interface ReportRange {
  /** The first day of the report, local midnight. */
  readonly fromMs: number;
  readonly days: number;
}

const usage = (message: string) => new UsageError({ message });

/** The days a report covers: `--days` (7 by default) or `--since`, up to today. */
export const reportRange = (options: Pick<CostFlags, "days" | "since">, today: number): Effect.Effect<ReportRange, UsageError> =>
  Effect.gen(function* () {
    if (options.days !== undefined && options.since !== undefined) return yield* usage("Use either --days or --since, not both.");
    const since = options.since;
    if (since !== undefined) {
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(since);
      const fromMs = match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime() : Number.NaN;
      if (!Number.isFinite(fromMs) || localDate(fromMs) !== since || fromMs > today) {
        return yield* usage(`--since needs a past date as YYYY-MM-DD, not "${since}".`);
      }
      const days = dayRanges(fromMs, today + 1).length;
      if (days > MAX_DAYS) return yield* usage(`--since reaches back more than ${MAX_DAYS} days.`);
      return { fromMs, days };
    }
    const days = options.days === undefined ? 7 : Number(options.days);
    if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) return yield* usage(`--days needs a whole number from 1 to ${MAX_DAYS}.`);
    const first = new Date(today);
    return { fromMs: new Date(first.getFullYear(), first.getMonth(), first.getDate() - (days - 1)).getTime(), days };
  });

interface ServerReport {
  readonly server: ServerSpend | null;
  readonly serverError: string | null;
}

/**
 * The server's statistics for the range; with `all`, of every project, else of the workspace's projects.
 * A failure on a server older than these APIs names the version to update to.
 */
const serverReport = (workspace: string, all: boolean, fromMs: number, toMs: number): Effect.Effect<ServerReport, never, OpenCode> =>
  Effect.gen(function* () {
    const client = yield* (yield* OpenCode).client(workspace, { start: false });
    const projects = all ? null : yield* workspaceProjects(client, workspace);
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const spend = projects && projects.length === 0
      ? NO_SERVER_SPEND
      : yield* serverSpend(client, { days: dayRanges(fromMs, toMs), projects, timezone });
    if (!all) return spend;
    return { ...spend, byWorkspace: yield* serverSpendByProject(client, { from: fromMs, to: toMs, timezone }) };
  }).pipe(
    Effect.catch((error) => Effect.andThen(requireCapability("sessionStats", "projects"), Effect.fail(error))),
    Effect.match({
      onFailure: (error) => ({ server: null, serverError: messageOf(error._tag === "OpenCodeError" ? error.cause ?? error : error) }),
      onSuccess: (server) => ({ server, serverError: null }),
    }),
  );

interface Group {
  readonly key: string;
}

function groupLines<G extends Group>(groups: ReadonlyArray<G>, describe: (group: G) => string): string[] {
  return groups.length > 0 ? groups.map((group) => `- ${group.key}: ${describe(group)}`) : ["- (none)"];
}

/** What `cost --json` prints. */
export interface CostReport {
  readonly range: { readonly from: string; readonly to: string; readonly days: number };
  readonly scope: "all" | "workspace";
  readonly workspace: string;
  readonly auditLog: string | null;
  readonly plugin: SpendSummary;
  readonly server: ServerSpend | null;
  readonly serverError: string | null;
  readonly budget: { readonly dailyUSD: number | null; readonly perJobUSD: number | null; readonly spentTodayUSD: number };
  /** Queries of the codegraph index by the jobs that finished in the range (jobs still in the state). */
  readonly codegraphQueries: number;
}

/** Spend of the plugin's jobs (audit log) and of the OpenCode server for the report range, and the budget. */
export const costReport = (options: Pick<CostFlags, "days" | "since" | "all">, workspace: string) =>
  Effect.gen(function* () {
    const today = yield* startOfDay;
    const { fromMs, days } = yield* reportRange(options, today);
    const toMs = yield* Clock.currentTimeMillis;
    const all = Boolean(options.all);
    const audit = yield* AuditLog;

    const range: AuditFilter = { sinceMs: fromMs, untilMs: toMs + 1, ...(all ? {} : { workspace }) };
    const plugin = summarizeAudit(yield* audit.read(range));
    const { server, serverError } = yield* serverReport(workspace, all, fromMs, toMs);

    const { budgets } = yield* (yield* Settings).get(workspace);
    return {
      range: { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString(), days },
      scope: all ? "all" : "workspace",
      workspace,
      auditLog: all ? null : auditLogPath(workspace),
      plugin,
      server,
      serverError,
      budget: {
        dailyUSD: budgets.dailyUSD ?? null,
        perJobUSD: budgets.perJobUSD ?? null,
        spentTodayUSD: totalCostUSD(yield* audit.read({ sinceMs: today })),
      },
      codegraphQueries: yield* codegraphQueries(workspace, all, fromMs, toMs),
    } satisfies CostReport;
  });

function renderCost({ range: { days }, scope, workspace, plugin, server, serverError, budget, codegraphQueries: queries }: CostReport): string {
  const all = scope === "all";
  const scopeLabel = all ? "all workspaces" : workspace;
  const lines = [`## OpenCode Spend: last ${days} day(s), ${scopeLabel}`, ""];
  lines.push("### Plugin jobs (audit log)", "");
  lines.push(`Total: ${formatUSD(plugin.costUSD)} · ${plugin.jobs} job(s) · ${formatCount(plugin.tokens)} tokens`, "");
  if (queries > 0) lines.push(`Codegraph: ${formatCount(queries)} quer${queries === 1 ? "y" : "ies"} instead of file reads and greps`, "");
  lines.push("By day:", ...groupLines(plugin.byDay, (g) => `${formatUSD(g.costUSD)} (${g.jobs} jobs)`), "");
  lines.push("By model:", ...groupLines(plugin.byModel, (g) => `${formatUSD(g.costUSD)} (${g.jobs} jobs, ${formatCount(g.tokens)} tokens)`), "");
  if (all) lines.push("By workspace:", ...groupLines(plugin.byWorkspace, (g) => `${formatUSD(g.costUSD)} (${g.jobs} jobs)`), "");

  lines.push(`### OpenCode server (every session${all ? "" : " in this workspace"})`, "");
  if (server) {
    lines.push(`Total: ${formatUSD(server.costUSD)} · ${server.sessions} session(s) · ${formatCount(server.steps)} steps · ${formatCount(server.tokens)} tokens`, "");
    lines.push("By day:", ...groupLines(server.byDay.filter((g) => g.steps > 0 || g.costUSD > 0), (g) => `${formatUSD(g.costUSD)} (${g.steps} steps)`), "");
    lines.push("By model:", ...groupLines(server.byModel, (g) => `${formatUSD(g.costUSD)} (${g.steps} steps, ${formatCount(g.tokens)} tokens)`), "");
    if (all) lines.push("By workspace:", ...groupLines(server.byWorkspace ?? [], (g) => `${formatUSD(g.costUSD)} (${g.sessions} sessions, ${g.steps} steps)`), "");
  } else {
    lines.push(`Not available: ${serverError}`, "");
  }

  lines.push("### Budget", "");
  lines.push(`- Today (plugin jobs, all workspaces): ${formatUSD(budget.spentTodayUSD)}${budget.dailyUSD ? ` of ${formatUSD(budget.dailyUSD)} daily budget` : " (no daily budget set)"}`);
  if (budget.perJobUSD) lines.push(`- Per job: ${formatUSD(budget.perJobUSD)}`);
  return lines.join("\n");
}

export const cost = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { options, workspace } = yield* commandInput(argv, CostOptions);
    const report = yield* costReport(options, workspace);
    yield* Console.log(options.json ? JSON.stringify(report, null, 2) : renderCost(report));
    return EXIT.OK;
  });

export const layer = Layer.mergeAll(AuditLogLive, OpenCodeLive, SettingsLive, WorkspaceOnGit);
