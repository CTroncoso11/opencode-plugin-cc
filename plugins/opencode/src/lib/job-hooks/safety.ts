// Safety pack: --isolate, --allow-path, --allow-protected, --allow-secrets,
// and the snapshots that undo needs. The programs are in core/job-hooks/safety.ts.

import { extendOptions, readPrompt } from "../args.ts";
import { guardRun, recordRunEnd } from "../../core/job-hooks/safety.ts";
import { usageError } from "../errors.ts";
import { hasPendingWorktree, isolationMode } from "../isolation-state.ts";
import { registerJobHook } from "../job-hooks.ts";
import { isStringArray } from "../json.ts";
import { normalizePathGlob } from "../path-rules.ts";
import { assertNoSecrets } from "../secret-scan.ts";
import { retainJobsWhen } from "../state.ts";

export const TASK_COMMANDS: ReadonlyArray<string> = ["task", "run"];

const stringList = (value: unknown): string[] => (isStringArray(value) ? value : []);

for (const command of TASK_COMMANDS) {
  extendOptions(command, {
    booleanOptions: ["isolate", "allow-protected", "allow-secrets"],
    valueOptions: ["isolation"],
    listOptions: ["allow-path"],
    validate: (options, positional, workspace) => {
      isolationMode(options);
      const allowPaths = options["allow-path"];
      for (const glob of stringList(allowPaths)) normalizePathGlob(glob, workspace);
      if (allowPaths && options["agent"] === "plan") {
        throw usageError("--allow-path limits edits; the plan agent makes none.");
      }
      if (!options["allow-secrets"]) assertNoSecrets(readPrompt(options, positional));
    },
  });
}

retainJobsWhen(hasPendingWorktree);

registerJobHook({
  id: "safety",
  onBeforePrompt: guardRun,
  onAfterRun: recordRunEnd,
});
