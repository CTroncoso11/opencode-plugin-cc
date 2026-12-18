import assert from "node:assert/strict";
import { test } from "node:test";
import { heal } from "../../plugins/opencode/src/core/commands/heal.ts";
import { keysOf } from "../support.ts";
import { job, makeWorld, run, WORKSPACE } from "./fakes.ts";

const states = {
  [WORKSPACE]: {
    jobs: [
      job({ id: "task-mine", sessionId: "claude-1", status: "running", opencodeSessionId: "ses_1" }),
      job({ id: "task-other", sessionId: "claude-2", status: "running", opencodeSessionId: "ses_2" }),
      job({ id: "task-unowned", status: "running", opencodeSessionId: "ses_3" }),
      job({ id: "task-alive", sessionId: "claude-1", status: "running", opencodeSessionId: "ses_4" }),
    ],
  },
};
const stuckJobIds = ["task-mine", "task-other", "task-unowned"];

test("heal scans the stuck jobs of this Claude session and the unowned ones, and prints what it did as JSON", async () => {
  const { layer, recorder } = makeWorld({
    states, stuckJobIds, claudeSessionId: "claude-1",
    healAction: (id, dryRun) => ({ id, action: dryRun ? "would-complete" : "healed-completed", details: { finish: "stop" } }),
  });
  const out = await run(heal(["--json", "--dry-run"]), layer);
  assert.equal(out.value, 0);
  assert.deepEqual(recorder.healRequests, [{ workspace: WORKSPACE, jobIds: ["task-mine", "task-unowned"], dryRun: true }]);
  const report: unknown = JSON.parse(out.stdout.join("\n"));
  assert.deepEqual(report, {
    workspaceRoot: WORKSPACE, dryRun: true, scanned: 2,
    actions: [
      { id: "task-mine", action: "would-complete", details: { finish: "stop" } },
      { id: "task-unowned", action: "would-complete", details: { finish: "stop" } },
    ],
  });
  assert.deepEqual(keysOf(report), ["workspaceRoot", "dryRun", "scanned", "actions"]);
});

test("heal --all scans the jobs of every session and lists each action", async () => {
  const { layer, recorder } = makeWorld({
    states, stuckJobIds, claudeSessionId: "claude-1",
    healAction: (id) => (id === "task-other" ? { id, action: "healed-failed", details: undefined } : undefined),
  });
  const out = await run(heal(["--all"]), layer);
  assert.deepEqual(recorder.healRequests.map((request) => request.jobIds), [stuckJobIds]);
  assert.equal(out.stdout.join("\n"), [
    "## Auto-Heal \n",
    `- Workspace: ${WORKSPACE}`,
    "- Scanned stuck jobs: 3",
    "- Actions: 1\n",
    "- **task-other**: healed-failed",
  ].join("\n"));
});

test("heal says when nothing needs healing", async () => {
  const { layer, recorder } = makeWorld({ states });
  const out = await run(heal(["--dry-run"]), layer);
  assert.deepEqual(recorder.healRequests, [{ workspace: WORKSPACE, jobIds: [], dryRun: true }]);
  assert.match(out.stdout.join("\n"), /^## Auto-Heal \(dry-run\)\n/);
  assert.match(out.stdout.join("\n"), /- Scanned stuck jobs: 0\n- No actions needed\.$/);
});
