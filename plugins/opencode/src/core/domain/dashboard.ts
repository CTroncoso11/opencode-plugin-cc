// The numbers and the page of the local dashboard: jobs, spend, success rates and time saved.

import { formatCount, formatUSD } from "../../lib/cost.ts";
import { dayRanges, localDate } from "../../lib/local-day.ts";
import { formatDuration, jobTitle } from "../../lib/jobs.ts";
import type { JobRecord } from "./job.ts";

export interface WorkspaceJob {
  readonly workspace: string;
  readonly job: JobRecord;
}

export interface DayStats {
  readonly date: string;
  readonly jobs: number;
  readonly costUSD: number;
}

export interface ModelStats {
  readonly model: string;
  readonly jobs: number;
  readonly costUSD: number;
  readonly successRate: number | null;
}

export interface RecentJob {
  readonly id: string;
  readonly type: string;
  readonly title: string;
  readonly status: string;
  readonly model: string;
  readonly costUSD: number;
  readonly durationMs: number | null;
  readonly workspace: string;
}

export interface DashboardStats {
  readonly generatedAt: string;
  readonly days: number;
  readonly scope: string;
  readonly jobs: number;
  readonly byStatus: Readonly<Record<string, number>>;
  /** Completed jobs out of the jobs that ended on their own (completed, failed or stopped); null with none. */
  readonly successRate: number | null;
  readonly costUSD: number;
  readonly tokens: number;
  /** The run time of the completed jobs: work that ran without the user or Claude doing it. */
  readonly timeSavedMs: number;
  readonly byDay: ReadonlyArray<DayStats>;
  readonly byModel: ReadonlyArray<ModelStats>;
  readonly recent: ReadonlyArray<RecentJob>;
}

export interface DashboardRange {
  readonly fromMs: number;
  readonly toMs: number;
  readonly days: number;
  readonly scope: string;
}

const RECENT_JOBS = 20;
const UNFINISHED = new Set(["cancelled", "pending", "running", "queued", "waiting-input"]);
const costOf = (job: JobRecord): number => job.usage?.costUSD ?? 0;
const tokensOf = (job: JobRecord): number => {
  const tokens = job.usage?.tokens;
  return tokens ? tokens.input + tokens.output + tokens.reasoning + tokens.cacheRead + tokens.cacheWrite : 0;
};

const timeOf = (text: string | null | undefined): number => (text ? Date.parse(text) : Number.NaN);

/** Run time of a job that ended; null when a time is missing. */
export function durationOf(job: JobRecord): number | null {
  const ms = timeOf(job.completedAt) - timeOf(job.createdAt);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

const rateOf = (jobs: ReadonlyArray<JobRecord>): number | null => {
  const ended = jobs.filter((job) => !UNFINISHED.has(job.status ?? ""));
  return ended.length === 0 ? null : ended.filter((job) => job.status === "completed").length / ended.length;
};

const groupBy = <T>(items: ReadonlyArray<T>, key: (item: T) => string): Map<string, T[]> => {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const name = key(item);
    const group = groups.get(name);
    if (group) group.push(item);
    else groups.set(name, [item]);
  }
  return groups;
};

/** The dashboard numbers of the jobs created in `range`. */
export function buildDashboard(entries: ReadonlyArray<WorkspaceJob>, range: DashboardRange): DashboardStats {
  const inRange = entries.filter(({ job }) => {
    const created = timeOf(job.createdAt);
    return created >= range.fromMs && created < range.toMs;
  });
  const jobs = inRange.map((entry) => entry.job);
  const perDay = groupBy(jobs, (job) => localDate(timeOf(job.createdAt)));
  const perModel = groupBy(jobs, (job) => job.model ?? "agent default");
  const statuses = groupBy(jobs, (job) => job.status ?? "unknown");
  return {
    generatedAt: new Date(range.toMs).toISOString(),
    days: range.days,
    scope: range.scope,
    jobs: jobs.length,
    byStatus: Object.fromEntries([...statuses].map(([status, group]) => [status, group.length])),
    successRate: rateOf(jobs),
    costUSD: jobs.reduce((sum, job) => sum + costOf(job), 0),
    tokens: jobs.reduce((sum, job) => sum + tokensOf(job), 0),
    timeSavedMs: jobs.filter((job) => job.status === "completed").reduce((sum, job) => sum + (durationOf(job) ?? 0), 0),
    byDay: dayRanges(range.fromMs, range.toMs).map(({ date }) => ({
      date,
      jobs: perDay.get(date)?.length ?? 0,
      costUSD: (perDay.get(date) ?? []).reduce((sum, job) => sum + costOf(job), 0),
    })),
    byModel: [...perModel].map(([model, group]) => ({
      model, jobs: group.length, costUSD: group.reduce((sum, job) => sum + costOf(job), 0), successRate: rateOf(group),
    })).sort((a, b) => b.costUSD - a.costUSD || b.jobs - a.jobs || a.model.localeCompare(b.model)),
    recent: [...inRange]
      .sort((a, b) => timeOf(b.job.createdAt) - timeOf(a.job.createdAt))
      .slice(0, RECENT_JOBS)
      .map(({ workspace, job }) => ({
        id: job.id,
        type: job.type ?? "job",
        title: job.name ?? jobTitle(job) ?? "",
        status: job.status ?? "unknown",
        model: job.model ?? "agent default",
        costUSD: costOf(job),
        durationMs: durationOf(job),
        workspace,
      })),
  };
}

const ESCAPES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (char) => ESCAPES[char] ?? char);
const percent = (rate: number | null): string => (rate === null ? "-" : `${Math.round(rate * 100)}%`);
const duration = (ms: number | null): string => (ms === null ? "-" : formatDuration(ms));

const STYLE = `
:root{color-scheme:light dark;--bg:#fff;--fg:#1b1f24;--muted:#5d6670;--card:#f4f6f8;--line:#d8dde3;--bar:#2f6fed}
@media (prefers-color-scheme:dark){:root{--bg:#14171a;--fg:#e8ebee;--muted:#9aa4af;--card:#1e2328;--line:#30363d;--bar:#6c9bff}}
body{margin:0;padding:24px;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,sans-serif}
main{max-width:1000px;margin:0 auto}h1{font-size:20px;margin:0 0 4px}h2{font-size:15px;margin:28px 0 8px}
.muted{color:var(--muted)}.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px;margin-top:16px}
.card{background:var(--card);border-radius:8px;padding:12px 14px}.card b{display:block;font-size:22px}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line)}
td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}
.bars{display:flex;align-items:flex-end;gap:2px;height:120px;border-bottom:1px solid var(--line)}
.bars div{flex:1;background:var(--bar);min-height:1px;border-radius:2px 2px 0 0}`;

const card = (label: string, value: string): string => `<div class="card"><span class="muted">${escapeHtml(label)}</span><b>${escapeHtml(value)}</b></div>`;
const cell = (text: string, numeric = false): string => `<td${numeric ? ' class="n"' : ""}>${escapeHtml(text)}</td>`;

function barsOf(days: ReadonlyArray<DayStats>): string {
  const top = Math.max(...days.map((day) => day.costUSD), 0);
  const bars = days.map((day) =>
    `<div style="height:${top > 0 ? Math.round((day.costUSD / top) * 100) : 0}%" title="${escapeHtml(`${day.date}: ${formatUSD(day.costUSD)}, ${day.jobs} job(s)`)}"></div>`);
  return `<div class="bars">${bars.join("")}</div>`;
}

/** One self-contained page: no scripts and no network. Everything printed is escaped. */
export function renderDashboardHtml(stats: DashboardStats): string {
  const statuses = Object.entries(stats.byStatus).map(([status, count]) => `${status} ${count}`).join(" · ");
  const models = stats.byModel.map((row) =>
    `<tr>${cell(row.model)}${cell(String(row.jobs), true)}${cell(percent(row.successRate), true)}${cell(formatUSD(row.costUSD), true)}</tr>`).join("");
  const recent = stats.recent.map((row) =>
    `<tr>${cell(row.id)}${cell(row.title || row.type)}${cell(row.status)}${cell(row.model)}${cell(formatUSD(row.costUSD), true)}${cell(duration(row.durationMs), true)}</tr>`).join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>OpenCode dashboard</title><style>${STYLE}</style></head>
<body><main>
<h1>OpenCode dashboard</h1>
<p class="muted">Last ${stats.days} day(s), ${escapeHtml(stats.scope)}. Generated ${escapeHtml(stats.generatedAt)}. Jobs removed by retention are not counted.</p>
<section class="cards">${card("Jobs", String(stats.jobs))}${card("Success rate", percent(stats.successRate))}${card("Spend", formatUSD(stats.costUSD))}${card("Tokens", formatCount(stats.tokens))}${card("Time saved", duration(stats.timeSavedMs))}</section>
<p class="muted">${escapeHtml(statuses || "No jobs in this range.")}</p>
<h2>Spend per day</h2>${barsOf(stats.byDay)}
<h2>Models</h2><table><thead><tr><th>Model</th><th class="n">Jobs</th><th class="n">Success</th><th class="n">Spend</th></tr></thead><tbody>${models}</tbody></table>
<h2>Recent jobs</h2><table><thead><tr><th>ID</th><th>Title</th><th>Status</th><th>Model</th><th class="n">Spend</th><th class="n">Time</th></tr></thead><tbody>${recent}</tbody></table>
<p class="muted">Time saved is the run time of completed jobs: work that ran without you or Claude doing it.</p>
</main></body></html>
`;
}
