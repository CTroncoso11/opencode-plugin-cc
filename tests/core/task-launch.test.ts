import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Exit } from "effect";
import { cleanupTmpDir, createTmpDir } from "../helpers.mjs";
import { makeWorld, run } from "./fakes.ts";
import { liftPlanRestrictions } from "../../plugins/opencode/src/core/plan-first.ts";
import { spawnJobProcess } from "../../plugins/opencode/src/core/task-launch.ts";
import type { CompanionClient } from "../../plugins/opencode/src/lib/opencode-server.ts";

test("a worker that does not start marks the job failed and fails the program with the reason", async (t) => {
  const workspace = createTmpDir("task-launch");
  t.after(() => cleanupTmpDir(workspace));
  const { layer, recorder } = makeWorld();
  const exit = await Effect.runPromise(Effect.exit(spawnJobProcess(workspace, "task-1", "task-worker").pipe(Effect.provide(layer))));

  assert.ok(Exit.isFailure(exit));
  assert.deepEqual(recorder.upserts.map((entry) => entry.job["status"]), ["queued", "failed"]);
  assert.equal(recorder.upserts[1]?.job["errorMessage"], "Worker did not start: no processes in unit tests");
});

test("lifting the plan restrictions removes only the read-only denies", async () => {
  const written: unknown[] = [];
  const rules = [
    { effect: "deny", resource: "*", action: "edit" },
    { effect: "allow", resource: "src/**", action: "read" },
  ];
  const client = {
    getSession: () => Promise.resolve({ permissions: rules }),
    setSessionPermissions: (_id: string, kept: unknown) => {
      written.push(kept);
      return Promise.resolve();
    },
  } as unknown as Pick<CompanionClient, "getSession" | "setSessionPermissions">;

  await run(liftPlanRestrictions(client, "ses_1"), makeWorld().layer);
  assert.deepEqual(written, [[rules[1]]]);
});
