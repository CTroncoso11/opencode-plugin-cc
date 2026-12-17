// Started by spawnOrphan: starts one detached process, prints its pid and
// exits, so the process is not in the caller's process tree.

import { spawnDetached } from "./process.mjs";

const { cmd, args, cwd, logFile } = JSON.parse(process.argv[2]);
try {
  const child = spawnDetached(cmd, args, { cwd, logFile });
  child.once("error", (err) => {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  });
  if (child.pid) {
    process.stdout.write(`${child.pid}\n`);
    process.exit(0);
  }
} catch (err) {
  process.stderr.write(`${err.message}\n`);
  process.exit(1);
}
