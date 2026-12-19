import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { Effect, Exit, Fiber } from "effect";
import { waitFor } from "../support.ts";
import { serveV2 } from "../v2-fixture.mjs";
import { OpenCode, OpenCodeLive } from "../../plugins/opencode/src/core/services/OpenCode.ts";

test("interrupting a prompt interrupts the session and stops waiting before the effect ends", async (t) => {
  const { client, calls, emit, sessionID } = await serveV2(t, { active: true, events: true });
  const prompted = () => calls.some((call) => call.path === `/api/session/${sessionID}/prompt`);

  const exit = await Effect.runPromise(Effect.gen(function* () {
    const opencode = yield* OpenCode;
    const fiber = yield* Effect.forkChild(opencode.prompt(client, sessionID, "go", { agent: "plan" }));
    yield* Effect.promise(() => waitFor("the prompt request", prompted));
    yield* Fiber.interrupt(fiber);
    return yield* Fiber.await(fiber);
  }).pipe(Effect.provide(OpenCodeLive)));

  assert.ok(Exit.isFailure(exit));
  assert.ok(prompted());
  assert.equal(calls.filter((call) => call.path === `/api/session/${sessionID}/interrupt`).length, 1);
  const settled = calls.length;
  emit({ type: "session.idle", data: { sessionID } });
  await sleep(500);
  assert.equal(calls.length, settled, "no polling after the effect ended");
});
