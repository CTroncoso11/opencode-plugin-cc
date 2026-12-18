import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { Effect, Exit } from "effect";
import { serveV2 } from "../v2-fixture.mjs";
import { OpenCode, OpenCodeLive } from "../../plugins/opencode/src/core/services/OpenCode.ts";

test("interrupting a server command interrupts the session and stops waiting before the effect ends", async (t) => {
  const { client, calls, emit, sessionID } = await serveV2(t, { active: true, events: true });

  const exit = await Effect.runPromise(Effect.gen(function* () {
    const opencode = yield* OpenCode;
    return yield* Effect.exit(opencode.command(client, sessionID, "review", "", { agent: "plan" }).pipe(Effect.timeout("300 millis")));
  }).pipe(Effect.provide(OpenCodeLive)));

  assert.ok(Exit.isFailure(exit));
  assert.ok(calls.some((call) => call.path === `/api/session/${sessionID}/command`));
  assert.equal(calls.filter((call) => call.path === `/api/session/${sessionID}/interrupt`).length, 1);
  const settled = calls.length;
  emit({ type: "session.idle", data: { sessionID } });
  await sleep(500);
  assert.equal(calls.length, settled, "no polling after the effect ended");
});
