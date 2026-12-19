import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Exit, Fiber, Option } from "effect";
import { request, toPlainOpenCodeError } from "../../plugins/opencode/src/core/services/OpenCode.ts";
import { readPendingInput, sendReply } from "../../plugins/opencode/src/lib/inbox.ts";

class SessionNotFoundError extends Error {
  override readonly name = "SessionNotFoundError";
}

test("a plain OpenCode error keeps an Error's own message, as the JavaScript answer printed it", async () => {
  const exit = await Effect.runPromiseExit(request(() => Promise.reject(new SessionNotFoundError("Session not found: ses_x")), toPlainOpenCodeError));
  const failure = Exit.findErrorOption(exit);
  assert.ok(Option.isSome(failure));
  assert.equal(failure.value.message, "Session not found: ses_x");
  assert.equal(toPlainOpenCodeError({ name: "BadRequest", error: "bad field" }).message, "BadRequest: bad field");
});

test("an interrupted request aborts the signal its client calls get", async () => {
  const signals: AbortSignal[] = [];
  const hang = (signal?: AbortSignal) => {
    if (signal) signals.push(signal);
    return new Promise<never>(() => undefined);
  };
  const client = {
    listForms: (_sessionId: string, signal?: AbortSignal) => hang(signal),
    listPermissions: (_sessionId: string, signal?: AbortSignal) => hang(signal),
    replyPermission: (_s: string, _r: string, _d: string, _m?: string, signal?: AbortSignal) => hang(signal),
    replyForm: (_s: string, _f: string, _a: unknown, signal?: AbortSignal) => hang(signal),
    cancelForm: (_s: string, _f: string, _m?: string, signal?: AbortSignal) => hang(signal),
  };
  await Effect.runPromise(Effect.gen(function* () {
    const reading = yield* Effect.forkChild(request((signal) => readPendingInput(client, "ses_1", signal)));
    const sending = yield* Effect.forkChild(request((signal) => sendReply(client, "ses_1", "frm_1", { dismissed: true, message: undefined, summary: "dismissed" }, signal)));
    // The facades load their program on the first call.
    while (signals.length < 3) yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 5)));
    yield* Fiber.interrupt(reading);
    yield* Fiber.interrupt(sending);
  }));
  assert.equal(signals.length, 3);
  assert.ok(signals.every((signal) => signal.aborted));
});
