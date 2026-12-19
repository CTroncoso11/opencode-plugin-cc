// Started by spawnOrphan: starts one detached process, prints its pid and
// exits, so the process is not in the caller's process tree.
// Plain on purpose: a standalone script that does one synchronous spawn and must start fast.

import { messageOf } from "./errors.ts";
import { isRecord, isStringArray, stringField } from "./json.ts";
import { spawnDetached, type OrphanSpec } from "./process.ts";

function parseSpec(raw: string | undefined): OrphanSpec {
  const value: unknown = JSON.parse(raw ?? "");
  const cmd = stringField(value, "cmd");
  const args = isRecord(value) ? value["args"] : undefined;
  if (cmd === undefined || !isStringArray(args)) throw new Error("The launcher spec needs cmd and args.");
  return { cmd, args, cwd: stringField(value, "cwd"), logFile: stringField(value, "logFile") };
}

function fail(err: unknown): never {
  process.stderr.write(`${messageOf(err)}\n`);
  process.exit(1);
}

try {
  const { cmd, args, cwd, logFile } = parseSpec(process.argv[2]);
  const child = spawnDetached(cmd, args, { cwd, logFile });
  child.once("error", fail);
  if (child.pid) {
    process.stdout.write(`${child.pid}\n`);
    process.exit(0);
  }
} catch (err) {
  fail(err);
}
