// One line for a status bar: active OpenCode jobs and today's spend. Reads
// only local job state, never the OpenCode server, so it stays fast.

import process from "node:process";

import { commandContext } from "../lib/cli.mjs";
import { getConfig, getScopeConfig } from "../lib/config.mjs";
import { workspaceStatesWith } from "../lib/state.mjs";
import { isActiveJob } from "../lib/job-control.mjs";
import { isProcessAlive } from "../lib/process.mjs";
import { resolveWorkspace } from "../lib/workspace.mjs";

const STDIN_WAIT_MS = 300;

export const schema = { booleanOptions: ["json", "all"] };

export async function run(argv) {
  const input = await readStatusInput();
  const { options, workspace: cwdWorkspace } = await commandContext(argv, schema);
  const fromInput = input?.workspace?.current_dir ?? input?.cwd;
  const workspace = options.cwd === undefined && options.workspace === undefined && typeof fromInput === "string"
    ? await resolveWorkspace(fromInput).catch(() => cwdWorkspace)
    : cwdWorkspace;

  const summary = summarize(workspace, { all: !!options.all, now: new Date() });
  if (options.json) {
    console.log(JSON.stringify(summary));
    return;
  }
  console.log(formatStatusline(summary));
}

/**
 * Active jobs count as running while their companion process lives; the
 * others are stale until `status` or `heal` settles them. Today's spend is
 * that of every workspace against the global `budgets.dailyUSD`, or, when the
 * workspace sets its own daily budget, that of the workspace alone.
 * @param {string} workspace
 * @param {{ all: boolean, now: Date }} opts
 */
export function summarize(workspace, { all, now }) {
  const states = workspaceStatesWith(workspace);
  const everyJob = states.flatMap((entry) => entry.jobs);
  const ownJobs = states[0].jobs;
  const ownBudget = all ? undefined : getScopeConfig(workspace).budgets?.dailyUSD;
  const budget = typeof ownBudget === "number" ? ownBudget : getConfig().budgets?.dailyUSD;
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const today = (typeof ownBudget === "number" ? ownJobs : everyJob)
    .filter((job) => Date.parse(job.completedAt ?? job.createdAt ?? "") >= midnight);
  const active = (all ? everyJob : ownJobs).filter(isActiveJob);
  const stale = active.filter((job) => job.pid && !isProcessAlive(job.pid)).length;
  return {
    workspace: all ? null : workspace,
    running: active.length - stale,
    stale,
    today: {
      jobs: today.length,
      failed: today.filter((job) => job.status === "failed").length,
      costUSD: today.reduce((sum, job) => sum + (Number(job.usage?.costUSD) || 0), 0),
    },
    dailyBudgetUSD: typeof budget === "number" ? budget : null,
  };
}

/**
 * @param {ReturnType<typeof summarize>} summary
 * @returns {string}
 */
export function formatStatusline({ running, stale = 0, today, dailyBudgetUSD }) {
  const usd = (value) => (value > 0 && value < 0.005 ? "<$0.01" : `$${value.toFixed(2)}`);
  const activity = [running > 0 ? `${running} running` : "idle", ...(stale > 0 ? [`${stale} stale`] : [])].join(", ");
  if (today.jobs === 0) return `OpenCode: ${activity}`;
  const spend = dailyBudgetUSD === null ? usd(today.costUSD) : `${usd(today.costUSD)}/${usd(dailyBudgetUSD)}`;
  const failed = today.failed > 0 ? `, ${today.failed} failed` : "";
  return `OpenCode: ${activity} | today ${spend} (${today.jobs} job${today.jobs === 1 ? "" : "s"}${failed})`;
}

/**
 * The JSON Claude Code pipes to a statusLine command, when there is one.
 * @returns {Promise<object|null>}
 */
function readStatusInput() {
  if (process.stdin.isTTY) return Promise.resolve(null);
  return new Promise((resolve) => {
    let data = "";
    const done = () => {
      clearTimeout(timer);
      process.stdin.removeAllListeners("data");
      process.stdin.destroy();
      try {
        resolve(data.trim() ? JSON.parse(data) : null);
      } catch {
        resolve(null);
      }
    };
    const timer = setTimeout(done, STDIN_WAIT_MS);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { data += chunk; });
    process.stdin.once("end", done);
    process.stdin.once("error", done);
  });
}
