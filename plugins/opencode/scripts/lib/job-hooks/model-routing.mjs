import { extendOptions } from "../args.mjs";
import { usageError } from "../errors.mjs";

// "cheap,smart" or "cheap,vendor/model#high": a list of profiles or models.
const MODEL_LIST = /^[\w.-]+(\/[^\s,]+)?(,[\w.-]+(\/[^\s,]+)?)+$/;

extendOptions("task", {
  optionalValueOptions: ["escalate"],
  validate: (options, positional) => {
    if (options.escalate === "") throw usageError("--escalate= needs a list of profiles, for example --escalate=cheap,smart.");
    if (options.escalate === true && MODEL_LIST.test(positional[0] ?? "")) {
      throw usageError(`--escalate takes its list only as --escalate=${positional[0]} (with "="). Without "=", "${positional[0]}" would start the task text. To start the task text with it, use --prompt-file.`);
    }
  },
});
