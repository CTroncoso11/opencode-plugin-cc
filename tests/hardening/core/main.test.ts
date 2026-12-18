import assert from "node:assert/strict";
import { test } from "node:test";
import { CORE_COMMANDS, runCoreCommand, type CoreCommand } from "../../../plugins/opencode/src/core/main.ts";
import { setCommandName } from "../../../plugins/opencode/src/lib/command-name.ts";
import { EXIT } from "../../../plugins/opencode/src/lib/errors.ts";
import { captureConsole, isolatedData, tempDir } from "./harness.ts";

const NAMES = Object.keys(CORE_COMMANDS) as CoreCommand[];
const NAMED_BY_ENTRY: ReadonlyArray<CoreCommand> = ["task", "run"];
const ENTRY = NAMES[0] ?? "setup";

test("every core command is listed once and loads on demand", () => {
  assert.equal(new Set(NAMES).size, NAMES.length);
  for (const expected of ["setup", "status", "task", "task-worker", "result", "wait-and-result", "cancel", "config", "answer"]) {
    assert.ok(NAMES.includes(expected as CoreCommand), expected);
  }
});

for (const name of NAMES) {
  test(`${name} rejects an unknown option with the usage exit code and names itself`, async (t) => {
    isolatedData(t);
    const dir = tempDir(t);
    setCommandName(name);
    const out = await captureConsole(() => runCoreCommand(name, ["--cwd", dir, "--no-such-flag-hard-core"]));
    assert.equal(out.value, EXIT.USAGE);
    assert.equal(out.err.length, 1);
    assert.match(out.err[0] ?? "", new RegExp(`^opencode-companion ${NAMED_BY_ENTRY.includes(name) ? ENTRY : name}: Unknown option --no-such-flag-hard-core`));
    assert.deepEqual(out.out, []);
  });
}
