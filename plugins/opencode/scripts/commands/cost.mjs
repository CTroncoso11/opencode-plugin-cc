import { EXIT, usageError } from "../lib/errors.mjs";
import { commandContext } from "../lib/cli.mjs";
import { getConfig } from "../lib/config.mjs";
import { connect } from "../lib/opencode-server.mjs";
import { auditLogPath, readAudit, spentSince, startOfDay } from "../lib/audit.mjs";
import { dayRanges, formatCount, formatUSD, localDate, serverSpend, serverSpendByProject, summarizeAudit, workspaceProjects } from "../lib/cost.mjs";

const MAX_DAYS = 90;

export const schema = {
  valueOptions: ["days", "since"],
  booleanOptions: ["json", "all"],
};

/**
 * The first day of the report, local midnight.
 * @param {Record<string, unknown>} options
 * @returns {{ fromMs: number, days: number }}
 */
function reportStart(options) {
  if (options.days !== undefined && options.since !== undefined) throw usageError("Use either --days or --since, not both.");
  const today = startOfDay();
  if (options.since !== undefined) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(options.since));
    const fromMs = match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime() : NaN;
    if (!Number.isFinite(fromMs) || localDate(fromMs) !== String(options.since) || fromMs > today) throw usageError(`--since needs a past date as YYYY-MM-DD, not "${options.since}".`);
    const days = dayRanges(fromMs, today + 1).length;
    if (days > MAX_DAYS) throw usageError(`--since reaches back more than ${MAX_DAYS} days.`);
    return { fromMs, days };
  }
  const days = options.days === undefined ? 7 : Number(options.days);
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw usageError(`--days needs a whole number from 1 to ${MAX_DAYS}.`);
  const first = new Date(today);
  return { fromMs: new Date(first.getFullYear(), first.getMonth(), first.getDate() - (days - 1)).getTime(), days };
}

function groupLines(groups, describe) {
  return groups.length > 0 ? groups.map((group) => `- ${group.key}: ${describe(group)}`) : ["- (none)"];
}

export async function run(argv) {
  const { options, workspace } = await commandContext(argv, schema);
  const { fromMs, days } = reportStart(options);
  const toMs = Date.now();
  const all = Boolean(options.all);

  const plugin = summarizeAudit(readAudit({ workspace: all ? undefined : workspace, sinceMs: fromMs, untilMs: toMs + 1 }));

  let server = null;
  let serverError = null;
  try {
    const client = await connect({ start: false, cwd: workspace });
    const projects = all ? null : await workspaceProjects(client, workspace);
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    server = projects && projects.length === 0
      ? { costUSD: 0, sessions: 0, steps: 0, tokens: 0, byDay: [], byModel: [] }
      : await serverSpend(client, { days: dayRanges(fromMs, toMs), projects, timezone });
    if (all) server.byWorkspace = await serverSpendByProject(client, { from: fromMs, to: toMs, timezone });
  } catch (error) {
    serverError = error.message;
  }

  const { budgets } = getConfig(workspace);
  const budget = {
    dailyUSD: budgets.dailyUSD ?? null,
    perJobUSD: budgets.perJobUSD ?? null,
    spentTodayUSD: spentSince(startOfDay()),
  };

  if (options.json) {
    console.log(JSON.stringify({
      range: { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString(), days },
      scope: all ? "all" : "workspace",
      workspace,
      auditLog: all ? null : auditLogPath(workspace),
      plugin,
      server,
      serverError,
      budget,
    }, null, 2));
    return EXIT.OK;
  }

  const scopeLabel = all ? "all workspaces" : workspace;
  const lines = [`## OpenCode Spend: last ${days} day(s), ${scopeLabel}`, ""];
  lines.push("### Plugin jobs (audit log)", "");
  lines.push(`Total: ${formatUSD(plugin.costUSD)} · ${plugin.jobs} job(s) · ${formatCount(plugin.tokens)} tokens`, "");
  lines.push("By day:", ...groupLines(plugin.byDay, (g) => `${formatUSD(g.costUSD)} (${g.jobs} jobs)`), "");
  lines.push("By model:", ...groupLines(plugin.byModel, (g) => `${formatUSD(g.costUSD)} (${g.jobs} jobs, ${formatCount(g.tokens)} tokens)`), "");
  if (all) lines.push("By workspace:", ...groupLines(plugin.byWorkspace, (g) => `${formatUSD(g.costUSD)} (${g.jobs} jobs)`), "");

  lines.push(`### OpenCode server (every session${all ? "" : " in this workspace"})`, "");
  if (server) {
    lines.push(`Total: ${formatUSD(server.costUSD)} · ${server.sessions} session(s) · ${formatCount(server.steps)} steps · ${formatCount(server.tokens)} tokens`, "");
    lines.push("By day:", ...groupLines(server.byDay.filter((g) => g.steps > 0 || g.costUSD > 0), (g) => `${formatUSD(g.costUSD)} (${g.steps} steps)`), "");
    lines.push("By model:", ...groupLines(server.byModel, (g) => `${formatUSD(g.costUSD)} (${g.steps} steps, ${formatCount(g.tokens)} tokens)`), "");
    if (all) lines.push("By workspace:", ...groupLines(server.byWorkspace, (g) => `${formatUSD(g.costUSD)} (${g.sessions} sessions, ${g.steps} steps)`), "");
  } else {
    lines.push(`Not available: ${serverError}`, "");
  }

  lines.push("### Budget", "");
  lines.push(`- Today (plugin jobs, all workspaces): ${formatUSD(budget.spentTodayUSD)}${budget.dailyUSD ? ` of ${formatUSD(budget.dailyUSD)} daily budget` : " (no daily budget set)"}`);
  if (budget.perJobUSD) lines.push(`- Per job: ${formatUSD(budget.perJobUSD)}`);
  console.log(lines.join("\n"));
  return EXIT.OK;
}
