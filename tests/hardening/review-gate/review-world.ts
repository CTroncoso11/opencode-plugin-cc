// A real git repository and state store, a fake OpenCode server for the client, and test Layers for the review command.

import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { Cause, Effect, Exit, Option } from "effect";
import { createGitRepo, createTmpDir } from "../../helpers.mjs";
import { useDataDir, verdictText } from "../../support.ts";
import { serveV2, type V2Options } from "../../v2-fixture.mjs";
import { makeWorld, run, type World } from "../../core/fakes.ts";
import { review } from "../../../plugins/opencode/src/core/commands/review.ts";
import { ProcessLive } from "../../../plugins/opencode/src/core/services/Process.ts";
import { StateStoreWithLock } from "../../../plugins/opencode/src/core/services/StateStore.ts";
import type { SessionMessage } from "../../../plugins/opencode/src/lib/opencode-server.ts";

const SERVER_ENV = ["OPENCODE_SERVER_URL", "OPENCODE_SERVER_PASSWORD", "OPENCODE_SERVER_USERNAME", "OPENCODE_SETTLE_TIMEOUT_MS"] as const;

/** Point the companion at a fake server for one test. */
export function useServer(t: TestContext, baseUrl: string): void {
  const saved = SERVER_ENV.map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, {
    OPENCODE_SERVER_URL: baseUrl, OPENCODE_SERVER_PASSWORD: "fixture", OPENCODE_SERVER_USERNAME: "opencode", OPENCODE_SETTLE_TIMEOUT_MS: "100",
  });
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

/** The fixture server's final answer (an approval), for fake OpenCode calls that succeed. */
export async function finalAnswer(t: TestContext, options: V2Options = {}): Promise<SessionMessage> {
  const server = await serveV2(t, { text: verdictText("approve"), ...options });
  const answer = (await server.client.readSessionResult(server.sessionID)).message;
  assert.ok(answer);
  return answer;
}

type Answer = ReturnType<NonNullable<World["prompt"]>>;

/** Answers the adversarial prompt with `challenge` and every other one with `first`. */
export const answering = (first: () => Answer, challenge: () => Answer): NonNullable<World["prompt"]> =>
  (_sessionId, text) => (text.includes("adversarial reviewer") ? challenge() : first());

export async function reviewSetup(t: TestContext, world: World = {}) {
  useDataDir(t, createTmpDir("opencode-hard-review"));
  const repo = await createGitRepo(t, { branch: "main", files: { "app.js": "export const one = 1;\n" } });
  const server = await serveV2(t);
  useServer(t, server.baseUrl);
  const { layer, recorder } = makeWorld(world);
  return { repo, layer, recorder };
}

/** Run `review` on the TestClock; the result is the exit of the program. */
export const runReview = (argv: ReadonlyArray<string>, layer: Parameters<typeof run>[1]) =>
  run(Effect.exit(review(argv).pipe(Effect.provide(StateStoreWithLock), Effect.provide(ProcessLive))), layer);

/** The tag of the failure of an exit, or null. */
export function failureTag<A, E extends { readonly _tag: string }>(exit: Exit.Exit<A, E>): string | null {
  if (Exit.isSuccess(exit)) return null;
  const failure = Cause.findErrorOption(exit.cause);
  return Option.isSome(failure) ? failure.value._tag : null;
}

/** The exit code a successful review returned. */
export function exitCodeOf<E>(exit: Exit.Exit<number, E>): number {
  assert.ok(Exit.isSuccess(exit), "the review failed");
  return exit.value;
}
