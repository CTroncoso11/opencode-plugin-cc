import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { Effect, Exit, Fiber } from "effect";
import { StateStore, StateStoreWithLock } from "../../plugins/opencode/src/core/services/StateStore.ts";
import { appendLine } from "../../plugins/opencode/scripts/lib/fs.mjs";
import { jobLogPath, loadState, upsertJob } from "../../plugins/opencode/scripts/lib/state.mjs";
import { stateFilePath } from "../../plugins/opencode/src/lib/state.ts";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-core-state-"));
const previous = process.env["OPENCODE_COMPANION_DATA"];
process.env["OPENCODE_COMPANION_DATA"] = dataDir;
after(() => {
  if (previous === undefined) delete process.env["OPENCODE_COMPANION_DATA"];
  else process.env["OPENCODE_COMPANION_DATA"] = previous;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const useStore = <A, E>(f: (store: StateStore["Service"]) => Effect.Effect<A, E>) =>
  Effect.runPromise(Effect.flatMap(StateStore, f).pipe(Effect.provide(StateStoreWithLock)));

test("the live StateStore reads what the JavaScript companion writes", async () => {
  const workspace = path.join(dataDir, "repo");
  upsertJob(workspace, { id: "task-1", type: "task", status: "running", sessionId: "s", prompt: "secret" });
  appendLine(jobLogPath(workspace, "task-1"), "one");
  appendLine(jobLogPath(workspace, "task-1"), "two");

  const state = await useStore((store) => store.load(workspace));
  assert.deepEqual(state.jobs.map((job) => [job.id, job.status, job.sessionId]), [["task-1", "running", "s"]]);
  assert.deepEqual(await useStore((store) => store.readLogTail(workspace, "task-1", 1)), ["two"]);
  const listed = await useStore((store) => store.listWorkspaces);
  assert.deepEqual(listed.map((entry) => entry.workspace), [workspace]);
});

test("setReviewGate keeps the jobs and the other settings", async () => {
  const workspace = path.join(dataDir, "gate");
  upsertJob(workspace, { id: "task-2", status: "completed" });
  await useStore((store) => store.setReviewGate(workspace, true));
  const raw = loadState(workspace);
  assert.equal(raw.jobs?.length, 1);
  assert.deepEqual(raw.config, { reviewGate: true });
  assert.equal((await useStore((store) => store.load(workspace))).config.reviewGate, true);
});

test("modify runs under the state lock, so concurrent updates are all kept", async () => {
  const workspace = path.join(dataDir, "modify");
  const add = (id: string) => useStore((store) => store.modify(workspace, (state) => [id, { ...state, jobs: [...(state.jobs ?? []), { id }] }]));
  const ids = Array.from({ length: 12 }, (_, i) => `task-${i}`);
  assert.deepEqual(await Promise.all(ids.map(add)), ids);
  assert.deepEqual(loadState(workspace).jobs?.map((job) => job.id).sort(), [...ids].sort());
  assert.equal(loadState(workspace).workspace, workspace);
  assert.equal(fs.existsSync(`${path.dirname(jobLogPath(workspace, "x"))}/../state.json.lock`), false);
});

test("a modify that fails releases the state lock", async () => {
  const workspace = path.join(dataDir, "interrupt");
  const lock = `${path.dirname(jobLogPath(workspace, "x"))}/../state.json.lock`;
  const exit = await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.flatMap(StateStore, (store) =>
      store.modify(workspace, () => {
        throw new Error("boom");
      })));
    return yield* Fiber.await(fiber);
  }).pipe(Effect.provide(StateStoreWithLock)));
  assert.ok(Exit.isFailure(exit));
  assert.equal(fs.existsSync(lock), false);
});

test("modify leaves state.json as it is when the change returns no state", async () => {
  const workspace = path.join(dataDir, "unchanged");
  assert.equal(await useStore((store) => store.modify(workspace, () => ["kept", null] as const)), "kept");
  assert.equal(fs.existsSync(stateFilePath(workspace)), false);
});
