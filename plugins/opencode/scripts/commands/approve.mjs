import { commandContext } from "../lib/cli.mjs";
import { usageError } from "../lib/errors.mjs";
import { startApproval } from "../lib/plan-first.mjs";
import { blockingWait } from "../lib/task-launch.mjs";

export const schema = {
  valueOptions: ["model", "prompt-file", "max-wait"],
  booleanOptions: ["background", "wait"],
};

export async function run(argv) {
  const startedAt = Date.now();
  const { options, positional, workspace } = await commandContext(argv, schema);
  const wait = blockingWait(options, startedAt);
  const [ref, ...noteWords] = positional;
  if (!ref) throw usageError("approve needs the ID of a --plan-first task.");
  return startApproval(workspace, ref, options, noteWords, { wait });
}
