// Report sections for parent jobs: fanout tasks, best-of candidates and
// queue runs, read from `job.parallel` and the child job records.

import { registerReportSection } from "../render.mjs";
import { formatDuration } from "../job-control.mjs";
import { liveEntries } from "../parallel.mjs";

const cell = (value) => String(value ?? "-").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
const money = (usd) => (typeof usd === "number" ? `$${usd.toFixed(4)}` : "-");
const changes = (e) => (e.files.length > 0 ? `${e.files.length} file(s), +${e.insertions} -${e.deletions}` : e.status === "completed" ? "none" : "-");
const verify = (e) => (e.verify ? (e.verify.passed ? "passed" : "failed") : "-");

/**
 * What happened to an entry's changes.
 * @param {object} e
 * @returns {string}
 */
function outcome(e) {
  if (e.picked) return "picked";
  if (e.applied) return "applied";
  if (e.conflicts?.length > 0) return `conflict: ${e.conflicts.join(", ")}`;
  if (e.discarded) return "discarded";
  if (e.emptyRemoved) return "no changes";
  if (e.worktree) return e.files.length > 0 || e.status !== "completed" ? "in worktree" : "no changes";
  return "-";
}

const TABLES = {
  fanout: {
    heading: "Tasks",
    columns: ["#", "Task", "Job", "Status", "Changes", "Verify", "Cost", "Result"],
    row: (e) => [e.n, e.title, e.jobId, e.status, changes(e), verify(e), money(e.costUSD), outcome(e)],
  },
  "best-of": {
    heading: "Candidates",
    columns: ["#", "Model", "Job", "Status", "Changes", "Verify", "Cost", "Tokens", "Duration", "Result"],
    row: (e) => [e.n, e.model ?? e.label, e.jobId, e.status, changes(e), verify(e), money(e.costUSD), e.tokens ?? "-",
      e.durationMs == null ? "-" : formatDuration(e.durationMs), outcome(e)],
  },
  queue: {
    heading: "Queued tasks",
    columns: ["#", "Task", "Job", "Status", "Changes", "Verify", "Cost", "Duration"],
    row: (e) => [e.n, e.title, e.jobId, e.status, changes(e), verify(e), money(e.costUSD), e.durationMs == null ? "-" : formatDuration(e.durationMs)],
  },
};

/**
 * Follow-up commands for the changes still in worktrees.
 * @param {object} job
 * @param {object[]} entries
 * @returns {string[]}
 */
function nextSteps(job, entries) {
  if (!entries.some((e) => e.worktree)) return [];
  if (job.type === "best-of") {
    return [
      `Next: \`best-of diff ${job.id} <n>\` shows a candidate's diff; \`best-of pick ${job.id} <n>\` applies it and removes`,
      `every candidate worktree; \`best-of discard ${job.id}\` removes them all.`,
    ];
  }
  return [
    `Next: \`fanout diff ${job.id} [n]\` shows the diffs; \`fanout apply ${job.id} [n]\` applies them one after the`,
    `other (a conflict writes nothing); \`fanout discard ${job.id} [n]\` removes the worktrees.`,
  ];
}

function renderParallel(job) {
  const table = TABLES[job.parallel?.kind];
  const entries = table ? liveEntries(job) : [];
  if (!table || entries.length === 0) return null;
  const overlaps = job.parallel.kind === "fanout" ? [...new Set(entries.flatMap((e) => e.overlaps ?? []))] : [];
  const total = entries.reduce((sum, e) => sum + (typeof e.costUSD === "number" ? e.costUSD : 0), 0);
  return [
    `### ${table.heading} (${entries.length})`,
    "",
    `| ${table.columns.join(" | ")} |`,
    `| ${table.columns.map(() => "---").join(" | ")} |`,
    ...entries.map((e) => `| ${table.row(e).map(cell).join(" | ")} |`),
    "",
    `Total cost: ${money(total)}${job.parallel.base ? ` | Base: ${job.parallel.base.slice(0, 12)}` : ""}`,
    ...(overlaps.length > 0 ? [`Files changed by more than one task: ${overlaps.join(", ")}`] : []),
    ...entries.filter((e) => e.error && (e.status !== "completed" || e.applied || e.discarded || e.emptyRemoved)).map((e) => `- ${e.n}. ${e.jobId}: ${e.error}`),
    ...nextSteps(job, entries),
  ].join("\n");
}

registerReportSection({ id: "flows-parallel", order: 260, render: renderParallel, summary: renderParallel });
