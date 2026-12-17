import { EXIT } from "../lib/errors.mjs";
import { commandContext } from "../lib/cli.mjs";
import { loadState } from "../lib/state.mjs";
import { buildStatusSnapshot, enrichJob, findJob, locateJob, isActiveJob, toJobView } from "../lib/job-control.mjs";
import { getClaudeSessionId } from "../lib/tracked-jobs.mjs";
import { renderStatus } from "../lib/render.mjs";
import { healJobs, addBreadcrumbs } from "../lib/auto-heal.mjs";
import { hasRunningBackgroundJobs, refreshBackgroundJobs } from "../lib/progress.mjs";

const STATUS_SCHEMA_VERSION = 2;

export const schema = { booleanOptions: ["json", "all"] };

export async function run(argv) {
  const { options, positional, workspace: cwdWorkspace } = await commandContext(argv, schema);
  const wantJson = !!options.json;
  const ref = positional[0];

  if (ref) {
    const located = locateJob(ref, cwdWorkspace);
    if (!located.job) {
      const error = located.ambiguous ? "ambiguous" : "not_found";
      if (wantJson) {
        console.log(JSON.stringify({ schemaVersion: STATUS_SCHEMA_VERSION, workspaceRoot: cwdWorkspace, job: null, error }));
      } else {
        console.error(`opencode-companion status: ${located.ambiguous ? `"${ref}" matches more than one job` : `no job found for "${ref}"`}.`);
      }
      return EXIT.NOT_FOUND;
    }
    const { workspace } = located;
    await healJobs(workspace, [located.job]);
    const job = enrichJob(findJob(workspace, located.job.id) ?? located.job, workspace);
    if (isActiveJob(job)) await addBreadcrumbs([job], workspace);
    await refreshBackgroundJobs(workspace, [job]);
    if (wantJson) {
      console.log(JSON.stringify({ schemaVersion: STATUS_SCHEMA_VERSION, workspaceRoot: workspace, job: toJobView(job, workspace) }));
    } else {
      const active = isActiveJob(job);
      console.log(renderStatus({ running: active ? [job] : [], latestFinished: active ? null : job, recent: [] }));
    }
    return EXIT.OK;
  }

  const workspace = cwdWorkspace;
  await healJobs(workspace, loadState(workspace).jobs);
  // --all shows every Claude session's jobs; otherwise only this session's.
  const sessionFilter = options.all ? undefined : getClaudeSessionId();
  const snapshot = buildStatusSnapshot(loadState(workspace).jobs ?? [], workspace, { sessionId: sessionFilter });
  const latest = snapshot.latestFinished;
  const stillWorking = hasRunningBackgroundJobs(latest?.backgroundJobs) ? [latest] : [];
  await Promise.all([
    addBreadcrumbs(snapshot.running, workspace),
    refreshBackgroundJobs(workspace, [...snapshot.running, ...stillWorking]),
  ]);

  if (wantJson) {
    const view = (job) => toJobView(job, workspace);
    console.log(JSON.stringify({
      schemaVersion: STATUS_SCHEMA_VERSION,
      workspaceRoot: workspace,
      running: snapshot.running.map(view),
      latestFinished: snapshot.latestFinished ? view(snapshot.latestFinished) : null,
      recent: snapshot.recent.map(view),
    }));
    return EXIT.OK;
  }

  console.log(renderStatus(snapshot));
  return EXIT.OK;
}
