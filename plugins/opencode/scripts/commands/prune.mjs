import { usageError } from "../lib/errors.mjs";
import { commandContext } from "../lib/cli.mjs";
import { pruneAllWorkspaces, pruneWorkspace, retentionFor } from "../lib/prune.mjs";
import { sweepSnapshots } from "../lib/isolation.mjs";

const wholeNumber = (flag) => (options) => {
  const value = options[flag];
  if (value !== undefined && !/^\d+$/.test(String(value))) {
    throw usageError(`--${flag} needs a whole number of 0 or more (0 means no limit).`);
  }
};

export const schema = {
  valueOptions: ["days", "max-jobs"],
  booleanOptions: ["dry-run", "all", "json"],
  validators: [wholeNumber("days"), wholeNumber("max-jobs")],
};

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * @param {import("../lib/prune.mjs").PruneReport} report
 * @returns {string}
 */
function describe(report) {
  const verb = report.dryRun ? "Would remove" : "Removed";
  return `${verb} ${report.removedJobs.length} job(s) and ${report.removedFiles} file(s) (${formatBytes(report.freedBytes)}) in ${report.workspace}; ${report.keptJobs} job(s) kept.`;
}

export async function run(argv) {
  const { options, workspace } = await commandContext(argv, schema);
  const overrides = {
    ...(options.days !== undefined ? { days: Number(options.days) } : {}),
    ...(options["max-jobs"] !== undefined ? { maxJobs: Number(options["max-jobs"]) } : {}),
  };
  const dryRun = !!options["dry-run"];
  const reports = options.all
    ? pruneAllWorkspaces({ ...overrides, dryRun })
    : [pruneWorkspace(workspace, { ...retentionFor(workspace, overrides), dryRun })];
  if (!dryRun) {
    for (const report of reports) await sweepSnapshots(report.workspace).catch(() => {});
  }

  if (options.json) {
    console.log(JSON.stringify({ dryRun, workspaces: reports }, null, 2));
  } else if (reports.length === 0) {
    console.log("No workspace state to prune.");
  } else {
    for (const report of reports) console.log(describe(report));
  }
}
