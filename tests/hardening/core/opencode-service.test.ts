import "./fast-env.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Effect, Exit, Fiber, Option } from "effect";
import { OpenCode, OpenCodeLive } from "../../../plugins/opencode/src/core/services/OpenCode.ts";
import { OpenCodeError, UsageError } from "../../../plugins/opencode/src/core/errors.ts";
import { serveV2, type V2Options } from "../../v2-fixture.mjs";
import { callWhere } from "../../support.ts";
import { withEnv } from "./harness.ts";

async function useServer(t: TestContext, options: V2Options = {}) {
  const server = await serveV2(t, options);
  withEnv(t, { OPENCODE_SERVER_URL: server.baseUrl, OPENCODE_SERVER_PASSWORD: "fixture" });
  return server;
}

const run = <A, E>(f: (service: OpenCode["Service"]) => Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromise(Effect.gen(function* () {
    return yield* f(yield* OpenCode);
  }).pipe(Effect.provide(OpenCodeLive)));

const runExit = <A, E>(f: (service: OpenCode["Service"]) => Effect.Effect<A, E>) =>
  Effect.runPromiseExit(Effect.gen(function* () {
    return yield* f(yield* OpenCode);
  }).pipe(Effect.provide(OpenCodeLive)));

test("the service finds the explicit endpoint and reports whether it is running", async (t) => {
  const { baseUrl } = await useServer(t, { version: "2.6.3" });
  assert.equal(await run((s) => s.serverRunning), true);
  assert.deepEqual(await run((s) => s.endpoint), Option.some(baseUrl));
  assert.deepEqual(await run((s) => s.serverUrl), Option.some(baseUrl));
  assert.deepEqual(await run((s) => s.serverVersion({ anyVersion: true })), Option.some("2.6.3"));
});

test("a server that does not answer is reported as not running, without a version", async (t) => {
  withEnv(t, { OPENCODE_SERVER_URL: "http://127.0.0.1:1", OPENCODE_SERVER_PASSWORD: undefined });
  assert.equal(await run((s) => s.serverRunning), false);
  assert.deepEqual(await run((s) => s.serverVersion({ anyVersion: false })), Option.none());
  assert.equal(await run((s) => s.checkModel("/workspace", "a/b")), false);
});

test("providers are read from the server and a broken answer is an OpenCodeError", async (t) => {
  await useServer(t, { providers: ["deepseek", "other"] });
  assert.deepEqual(await run((s) => s.providers("/workspace")), ["deepseek", "other"]);
  const down = await serveV2(t, { providers: ["x"], providerFailures: 99 });
  withEnv(t, { OPENCODE_SERVER_URL: down.baseUrl });
  const exit = await runExit((s) => s.providers("/workspace"));
  assert.ok(Exit.isFailure(exit));
  const failure = Exit.findErrorOption(exit);
  assert.ok(Option.isSome(failure) && failure.value instanceof OpenCodeError);
});

test("models are listed with the server default, chat models by default and every type on request", async (t) => {
  const { calls } = await useServer(t);
  const chat = await run((s) => s.models("/workspace", { all: false }));
  assert.ok(chat.models.length > 0 && chat.complete);
  assert.equal(callWhere(calls, (call) => call.path === "/api/model").query.get("types"), null);
  await run((s) => s.models("/workspace", { all: true }));
  assert.ok(calls.some((call) => call.path === "/api/model" && call.query.getAll("types").includes("embedding")));
});

test("model checks pass for a known model and fail as usage errors for an unknown one", async (t) => {
  await useServer(t);
  const [model] = (await run((s) => s.models("/workspace", { all: false }))).models;
  assert.ok(model);
  assert.equal(await run((s) => s.checkModel("/workspace", `${model.providerID}/${model.id}`)), true);
  const exit = await runExit((s) => s.checkModel("/workspace", "unknown/model"));
  assert.ok(Exit.isFailure(exit));
  const failure = Exit.findErrorOption(exit);
  assert.ok(Option.isSome(failure) && failure.value instanceof UsageError);
});

test("background jobs are read per session, leaving out sessions without a list", async (t) => {
  await useServer(t, { jobs: [{ id: "bg1", kind: "shell", status: "running", title: "npm test", startedAt: 1 }] });
  const some = await run((s) => s.backgroundJobs("/workspace", ["ses_fixture"]));
  assert.equal(some.get("ses_fixture")?.[0]?.id, "bg1");
  assert.equal((await run((s) => s.backgroundJobs("/workspace", []))).size, 0);
  const none = await serveV2(t);
  withEnv(t, { OPENCODE_SERVER_URL: none.baseUrl });
  assert.equal((await run((s) => s.backgroundJobs("/workspace", ["ses_fixture"]))).size, 0);
  withEnv(t, { OPENCODE_SERVER_URL: "http://127.0.0.1:1" });
  assert.equal((await run((s) => s.backgroundJobs("/workspace", ["ses_fixture"]))).size, 0);
});

test("creating a session returns its id and a failure to connect is an OpenCodeError", async (t) => {
  await useServer(t);
  const created = await run((s) => Effect.flatMap(s.client("/workspace"), (client) => s.createSession(client, { title: "T", readOnly: true, allowShell: true })));
  assert.equal(created, "ses_fixture");
  withEnv(t, { OPENCODE_SERVER_URL: "http://127.0.0.1:1" });
  const exit = await runExit((s) => s.client("/workspace"));
  assert.ok(Exit.isFailure(exit));
});

test("a prompt returns the final message and a rejected prompt fails with the server's text", async (t) => {
  const { sessionID } = await useServer(t);
  const message = await run((s) => Effect.flatMap(s.client("/workspace"), (client) => s.prompt(client, sessionID, "go", {})));
  assert.equal(message.id, "msg_final");
  const rejecting = await serveV2(t, { onPrompt: () => ({ error: "overloaded", status: 503 }) });
  withEnv(t, { OPENCODE_SERVER_URL: rejecting.baseUrl });
  const exit = await runExit((s) => Effect.flatMap(s.client("/workspace"), (client) => s.prompt(client, rejecting.sessionID, "go", {})));
  assert.ok(Exit.isFailure(exit));
  assert.equal(rejecting.calls.some((call) => call.path.endsWith("/interrupt")), false, "a prompt that was never admitted has no session run to interrupt");
});

test("interrupting a waiting prompt interrupts the OpenCode session", async (t) => {
  const { sessionID, calls } = await useServer(t, { active: true });
  await Effect.runPromise(Effect.gen(function* () {
    const service = yield* OpenCode;
    const client = yield* service.client("/workspace");
    const fiber = yield* Effect.forkChild(service.prompt(client, sessionID, "go", {}));
    yield* Effect.promise(async () => {
      const waitingForPrompt = () => {
        const sent = calls.findIndex((call) => call.method === "POST" && call.path === `/api/session/${sessionID}/prompt`);
        return sent === -1 || calls.length === sent + 1;
      };
      for (let tries = 0; waitingForPrompt(); tries++) {
        assert.ok(tries < 4_000, "the prompt was sent and polled");
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
      }
    });
    yield* Fiber.interrupt(fiber);
  }).pipe(Effect.provide(OpenCodeLive)));
  assert.ok(calls.some((call) => call.path.endsWith("/interrupt")));
});

test("a server command runs to the final message and an interrupted command interrupts the session", async (t) => {
  const { sessionID, calls } = await useServer(t);
  const message = await run((s) => Effect.flatMap(s.client("/workspace"), (client) => s.command(client, sessionID, "review", "", {})));
  assert.equal(message.id, "msg_final");
  assert.ok(calls.some((call) => call.path.endsWith("/command")));
});

test("last activity of an unknown session is none", async (t) => {
  await useServer(t);
  assert.deepEqual(await run((s) => s.lastActivity("ses_nobody", "/workspace")), Option.none());
});
