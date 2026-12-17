// task --wait: start a tracked task and block until it ends or --max-wait passes.

import * as task from "./task.mjs";

export const schema = task.schema;

export function run(argv) {
  return task.run(["--wait", ...argv]);
}
