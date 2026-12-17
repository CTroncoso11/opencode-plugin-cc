import { extendOptions } from "../args.mjs";
import { usageError } from "../errors.mjs";

extendOptions("task", {
  optionalValueOptions: ["escalate"],
  validate: (options) => {
    if (options.escalate === "") throw usageError("--escalate= needs a list of profiles, for example --escalate=cheap,smart.");
  },
});
