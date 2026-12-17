// One line for a status bar: active OpenCode jobs and today's spend. Reads
// only local job state, never the OpenCode server, so it stays fast.

import process from "node:process";

import { commandContext } from "../lib/cli.mjs";
import { getConfig } from "../lib/config.mjs";
import { listWorkspaceStates, loadState } from "../lib/state.mjs";
import { isActiveJob } from "../lib/job-control.mjs";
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
 * @param {string} workspace
 * @param {{ all: boolean, now: Date }} opts
 */
export function summarize(workspace, { all, now }) {
  const states = listWorkspaceStates();
  if (!states.some((entry) => entry.workspace === workspace)) states.push({ workspace, jobs: loadState(workspace).jobs ?? [] });
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const today = states.flatMap((entry) => entry.jobs).filter((job) => Date.parse(job.completedAt ?? job.createdAt ?? "") >= midnight);
  const scoped = all ? states.flatMap((entry) => entry.jobs) : states.find((entry) => entry.workspace === workspace).jobs;
  const budget = getConfig(workspace).budgets?.dailyUSD;
  return {
    workspace: all ? null : workspace,
    running: scoped.filter(isActiveJob).length,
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
export function formatStatusline({ running, today, dailyBudgetUSD }) {
  const usd = (value) => (value > 0 && value < 0.005 ? "<$0.01" : `$${value.toFixed(2)}`);
  const activity = running > 0 ? `${running} running` : "idle";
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
