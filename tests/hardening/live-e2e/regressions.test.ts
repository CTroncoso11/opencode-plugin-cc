// Regression tests for bugs the live E2E suite found. They run without a server.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { TASK_SCHEMA } from "../../../plugins/opencode/src/lib/task-options.ts";
import { withTaskOptions } from "../../../plugins/opencode/src/lib/parallel.ts";
import "../../../plugins/opencode/src/lib/job-hooks/safety.ts";

describe("queue add with --prompt-file", () => {
  it("runs the task validators on the words after the action, not on the action", (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "queue-prompt-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const promptFile = path.join(dir, "prompt.md");
    fs.writeFileSync(promptFile, "Create a file.");
    const options = { "prompt-file": promptFile };

    const queue = withTaskOptions(TASK_SCHEMA, {}, 1);
    for (const validate of queue.validators) assert.doesNotThrow(() => validate(options, ["add"], dir));

    const plain = withTaskOptions(TASK_SCHEMA, {});
    assert.throws(() => plain.validators.forEach((validate) => validate(options, ["add"], dir)), /not both/);
  });
});
