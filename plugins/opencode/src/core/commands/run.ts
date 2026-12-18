// task --wait: start a tracked task and block until it ends or --max-wait passes.

import { task } from "./task.ts";

export { layer } from "./task.ts";

export const run = (argv: ReadonlyArray<string>) => task(["--wait", ...argv]);
