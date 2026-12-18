import { extendOptions } from "../args.ts";
import { usageError } from "../errors.ts";

// "cheap,smart" or "cheap,vendor/model#high": a list of profiles or models.
const MODEL_LIST = /^[\w.-]+(\/[^\s,]+)?(,[\w.-]+(\/[^\s,]+)?)+$/;

extendOptions("task", {
  optionalValueOptions: ["escalate"],
  validate: (options, positional) => {
    if (options["escalate"] === "") throw usageError("--escalate= needs a list of profiles, for example --escalate=cheap,smart.");
    const first = positional[0] ?? "";
    if (options["escalate"] === true && MODEL_LIST.test(first)) {
      throw usageError(`--escalate takes its list only as --escalate=${first} (with "="). Without "=", "${first}" would start the task text. To start the task text with it, use --prompt-file.`);
    }
  },
});
