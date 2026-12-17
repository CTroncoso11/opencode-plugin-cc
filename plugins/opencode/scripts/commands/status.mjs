import { EXIT } from "../lib/errors.mjs";
import { commandContext } from "../lib/cli.mjs";
import { loadState, workspaceStatesWith } from "../lib/state.mjs";
import { filterJobs, parseLimit, parseStatusFilter } from "../lib/job-filters.mjs";
import { buildStatusSnapshot, enrichJob, findJob, locateJob, isActiveJob, toJobView } from "../lib/job-control.mjs";
import { getClaudeSessionId } from "../lib/tracked-jobs.mjs";
import { renderStatus } from "../lib/render.mjs";
import { healJobs, addBreadcrumbs } from "../lib/auto-heal.mjs";
import { hasRunningBackgroundJobs, refreshBackgroundJobs } from "../lib/progress.mjs";

const STATUS_SCHEMA_VERSION = 2;

export const schema = {
  valueOptions: ["status", "title", "limit"],
  booleanOptions: ["json", "all"],
};

export async function run(argv) {
  const { options, positional, workspace: cwdWorkspace } = await commandContext(argv, schema);
  const wantJson = !!options.json;
  const filters = { status: parseStatusFilter(options.status), title: options.title };
  const limit = parseLimit(options.limit);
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
  // --all shows every Claude session's jobs in every workspace; otherwise
  // only this session's jobs in this workspace.
  const workspaces = options.all ? workspaceStatesWith(workspace).map((entry) => entry.workspace) : [workspace];
  for (const owner of workspaces) await healJobs(owner, loadState(owner).jobs);
  const jobs = workspaces.flatMap((owner) => (loadState(owner).jobs ?? []).map((job) => ({ ...job, workspace: owner })));
  const sessionFilter = options.all ? undefined : getClaudeSessionId();
  const snapshot = buildStatusSnapshot(filterJobs(jobs, filters), workspace, { sessionId: sessionFilter, limit });
  const latest = snapshot.latestFinished;
  const stillWorking = hasRunningBackgroundJobs(latest?.backgroundJobs) ? [latest] : [];
  await Promise.all(workspaces.flatMap((owner) => {
    const own = (job) => (job.workspace ?? workspace) === owner;
    return [
      addBreadcrumbs(snapshot.running.filter(own), owner),
      refreshBackgroundJobs(owner, [...snapshot.running, ...stillWorking].filter(own)),
    ];
  }));

  if (wantJson) {
    const view = (job) => toJobView(job, job.workspace ?? workspace);
    console.log(JSON.stringify({
      schemaVersion: STATUS_SCHEMA_VERSION,
      workspaceRoot: workspace,
      running: snapshot.running.map(view),
      latestFinished: snapshot.latestFinished ? view(snapshot.latestFinished) : null,
      recent: snapshot.recent.map(view),
    }));
    return EXIT.OK;
  }

  const filtering = filters.status || filters.title;
  console.log(renderStatus(snapshot, {
    showWorkspace: workspaces.length > 1,
    emptyMessage: filtering ? "No OpenCode jobs match the filters." : options.all ? "No OpenCode jobs found." : undefined,
  }));
  return EXIT.OK;
}
