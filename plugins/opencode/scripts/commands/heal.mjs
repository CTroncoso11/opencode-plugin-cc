import { commandContext } from "../lib/cli.mjs";
import { loadState } from "../lib/state.mjs";
import { getClaudeSessionId } from "../lib/tracked-jobs.mjs";
import { autoHealJobs, healableJobs } from "../lib/auto-heal.mjs";

export const schema = { booleanOptions: ["json", "dry-run", "all"] };

export async function run(argv) {
  const { options, workspace } = await commandContext(argv, schema);
  const sessionId = getClaudeSessionId();
  const dryRun = !!options["dry-run"];

  let jobs = loadState(workspace).jobs ?? [];
  if (!options.all && sessionId) {
    jobs = jobs.filter((j) => !j.sessionId || j.sessionId === sessionId);
  }
  const healable = healableJobs(jobs);
  const { actions } = await autoHealJobs(workspace, healable, { dryRun });

  if (options.json) {
    console.log(JSON.stringify({ workspaceRoot: workspace, dryRun, scanned: healable.length, actions }, null, 2));
    return;
  }

  console.log(`## Auto-Heal ${dryRun ? "(dry-run)" : ""}\n`);
  console.log(`- Workspace: ${workspace}`);
  console.log(`- Scanned stuck jobs: ${healable.length}`);
  if (actions.length === 0) {
    console.log(`- No actions needed.`);
    return;
  }
  console.log(`- Actions: ${actions.length}\n`);
  for (const a of actions) {
    const det = a.details ? ` — ${JSON.stringify(a.details)}` : "";
    console.log(`- **${a.id}**: ${a.action}${det}`);
  }
}
