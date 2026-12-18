// Runs in its own process: takes a lock file, announces it and then holds it until it is killed.

import { tryAcquireLock } from "../../../../plugins/opencode/src/lib/file-lock.ts";

const lockPath = process.argv[2] ?? "";
const attempt = tryAcquireLock(lockPath);
process.stdout.write(`${attempt.kind}\n`);
setInterval(() => undefined, 1_000);
