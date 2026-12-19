// Live E2E: the step timeline and its roll back, and a checkpoint answered through the inbox.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expectCode, jobId, LIVE, LIVE_TIMEOUT_MS, MODEL, readRepoFile, repoFileExists, sandbox, waitFor } from "./live-support.ts";

const FLAGS = ["--model", MODEL];
const TWO_FILES = "Create one.txt containing one. Then, in a separate tool call, create two.txt containing two. Reply done.";
/** The write needs the word from the read, so the model cannot do both in one step. */
const TWO_STEPS = "Read word.txt. Then create two.txt containing exactly the word you read. Reply done.";

describe("live E2E: step timeline", { skip: !LIVE, timeout: LIVE_TIMEOUT_MS * 2 }, () => {
  it("shows each step's diff and rolls back to a step", async (t) => {
    const sb = await sandbox(t, "history");
    const id = jobId(expectCode(await sb.run(["task", "--wait", ...FLAGS, TWO_FILES]), 0));
    const steps = expectCode(await sb.run(["history", id]), 0);
    assert.match(steps, /Step 1 .*\n\s+one\.txt/);
    assert.match(expectCode(await sb.run(["history", id, "--rollback", "0", "--dry-run"]), 0), /two\.txt/);
    expectCode(await sb.run(["history", id, "--rollback", "0"]), 0);
    assert.equal(repoFileExists(sb, "one.txt"), false);
    assert.equal(repoFileExists(sb, "two.txt"), false);
  });

  it("pauses at a checkpoint until the inbox item is answered", async (t) => {
    const sb = await sandbox(t, "checkpoint", { "word.txt": "marmalade\n" });
    const id = jobId(expectCode(await sb.run(["task", "--background", "--checkpoint-every", "1", ...FLAGS, TWO_STEPS]), 0));
    await waitFor(async () => (/waiting for input/i.test((await sb.run(["status", id])).stdout) ? true : undefined), "the checkpoint pause", 180_000);
    await waitFor(async () => {
      const status = (await sb.run(["status", id])).stdout;
      if (/waiting for input/i.test(status)) expectCode(await sb.run(["answer", id, "once"]), 0);
      return /waiting for input|running/i.test(status) ? undefined : true;
    }, "the job to finish after its checkpoints", 300_000, 2000);
    const report = expectCode(await sb.run(["wait-and-result", id, "--max-wait", "300"]), 0);
    assert.match(report, /\*\*Time\*\*: .*waiting/);
    assert.match(readRepoFile(sb, "two.txt"), /marmalade/);
  });
});
