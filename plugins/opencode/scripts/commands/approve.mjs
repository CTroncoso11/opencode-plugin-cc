import { commandContext } from "../lib/cli.mjs";
import { usageError } from "../lib/errors.mjs";
import { startApproval } from "../lib/plan-first.mjs";

export const schema = {
  valueOptions: ["model", "prompt-file"],
  booleanOptions: ["background", "wait"],
};

export async function run(argv) {
  const { options, positional, workspace } = await commandContext(argv, schema);
  const [ref, ...noteWords] = positional;
  if (!ref) throw usageError("approve needs the ID of a --plan-first task.");
  return startApproval(workspace, ref, options, noteWords);
}
