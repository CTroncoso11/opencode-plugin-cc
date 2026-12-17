// Report mode flags for every command that prints a job report. The run
// subcommand shares the task options.

import { extendOptions } from "../args.mjs";
import { usageError } from "../errors.mjs";

const REPORT_COMMANDS = ["task", "review", "result", "wait-and-result"];

for (const command of REPORT_COMMANDS) {
  extendOptions(command, {
    booleanOptions: ["summary", "full"],
    validate: (options) => {
      if (options.summary && options.full) throw usageError("Use only one of --summary and --full.");
    },
  });
}
