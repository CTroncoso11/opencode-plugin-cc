import assert from "node:assert/strict";
import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Duration, Effect, Fiber, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { idleTimeout } from "../../../plugins/opencode/src/core/commands/daemon.ts";
import { Workspace } from "../../../plugins/opencode/src/core/services/Workspace.ts";
import {
  cachedWorkspace, idleWatch, parseRequest, runWarmRequest, serveWarm, WarmBusyError, type WarmStop, type WorkspaceCache,
} from "../../../plugins/opencode/src/core/warm.ts";
import { DAEMON_START_BACKOFF_MS, daemonStartMarker, startWarmDaemonBackoff, parseReply, privateSocketDir, warmEnabled, warmOrCold, warmSocketPath, warmVersion, type WarmReply, type WarmRequest } from "../../../plugins/opencode/src/lib/warm-client.ts";
import { connectWarm, exchange, pingWarm, stopWarm } from "../../promise-api/warm.ts";
import { createTmpDir } from "../../helpers.mjs";
import { jsonField, useDataDir, waitFor } from "../../support.ts";

const socketFor = (): string => warmSocketPath(path.join(os.tmpdir(), `warm-${crypto.randomUUID()}`));

const echo = (request: WarmRequest): Promise<WarmReply> =>
  Promise.resolve({ kind: "done", exitCode: 0, stdout: `${request.command} ${request.argv.join(" ")}\n`, stderr: "" });

function startServer(t: TestContext, socket: string, version = "v1", idle = Duration.minutes(5)) {
  const result: { stop?: WarmStop | "busy" } = {};
  const fiber = Effect.runFork(serveWarm({ socket, version, idle, handle: echo }).pipe(
    Effect.map((stop) => {
      result.stop = stop;
    }),
    Effect.catchTag("WarmBusyError", () => Effect.sync(() => {
      result.stop = "busy";
    })),
    Effect.ignore,
  ));
  t.after(() => Effect.runPromise(Fiber.interrupt(fiber)));
  return result;
}

const request = (version: string, command = "statusline"): WarmRequest => ({ version, command, argv: ["--json"], cwd: os.tmpdir(), input: null });

async function ask(socket: string, message: unknown): Promise<WarmReply> {
  const client = await connectWarm(socket, 2_000);
  assert.ok(client, "the warm server accepts a connection");
  return exchange(client, message);
}

test("the warm path is opt-in and only for read-only commands", () => {
  assert.equal(warmEnabled("statusline", { OPENCODE_COMPANION_WARM: "1" }), true);
  assert.equal(warmEnabled("statusline", {}), false);
  assert.equal(warmEnabled("task", { OPENCODE_COMPANION_WARM: "1" }), false);
  assert.match(warmSocketPath("C:/data", "win32"), /^\\\\\.\\pipe\\opencode-companion-[0-9a-f]{16}$/);
  assert.equal(warmSocketPath("/data", "linux"), path.join("/data", "companion.sock"));
  assert.match(warmVersion(), /^\d+\.\d+\.\d+.*\+\d+$/);
  assert.equal(idleTimeout({ OPENCODE_COMPANION_WARM_IDLE_MS: "250" }).toString(), Duration.millis(250).toString());
  assert.equal(Duration.toMillis(idleTimeout({ OPENCODE_COMPANION_WARM_IDLE_MS: "soon" })), 600_000);
});

test("a socket path too long for the data folder goes to a folder only this user can use", { skip: process.platform === "win32" }, (t) => {
  const long = `/${"x".repeat(120)}`;
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), "warm-runtime-"));
  t.after(() => fs.rmSync(runtime, { recursive: true, force: true }));
  fs.chmodSync(runtime, 0o700);
  assert.match(warmSocketPath(long, "linux", { XDG_RUNTIME_DIR: runtime }), new RegExp(`^${runtime}/opencode-companion-[0-9a-f]{16}\\.sock$`));
  fs.chmodSync(runtime, 0o777);
  assert.equal(privateSocketDir({ XDG_RUNTIME_DIR: runtime }), null);
  assert.equal(warmSocketPath(long, "linux", { XDG_RUNTIME_DIR: runtime }), path.join(long, "companion.sock"));
  assert.match(warmSocketPath(long, "linux", {}), /opencode-companion-\d+\/opencode-companion-[0-9a-f]{16}\.sock$/);
});

test("requests and replies decode strictly; anything else is a fallback", () => {
  assert.deepEqual(parseRequest('{"control":"ping"}'), { control: "ping" });
  assert.deepEqual(parseRequest(JSON.stringify(request("v1"))), request("v1"));
  for (const bad of ["nope", "[]", '{"version":"v1","command":"statusline","argv":[1],"cwd":"/"}']) assert.equal(parseRequest(bad), null);
  assert.deepEqual(parseReply('{"kind":"done","exitCode":0,"stdout":"x","stderr":""}'), { kind: "done", exitCode: 0, stdout: "x", stderr: "" });
  assert.deepEqual(parseReply('{"kind":"pong","version":"v","pid":3}'), { kind: "pong", version: "v", pid: 3 });
  assert.deepEqual(parseReply('{"kind":"done","exitCode":9,"stdout":"","stderr":""}'), { kind: "fallback", reason: "malformed reply" });
  assert.deepEqual(parseReply(""), { kind: "fallback", reason: "malformed reply" });
});

test("the idle watch ends only after the idle time passes since the last request", async () => {
  let last = 0;
  const outcome = await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(idleWatch(() => last, Duration.seconds(10)));
    yield* Effect.yieldNow;
    yield* TestClock.adjust(Duration.seconds(6));
    last = 6_000;
    yield* TestClock.adjust(Duration.seconds(6));
    const early = fiber.pollUnsafe();
    yield* TestClock.adjust(Duration.seconds(5));
    return { early, stop: yield* Fiber.join(fiber) };
  }).pipe(Effect.provide(TestClock.layer())));
  assert.equal(outcome.early, undefined);
  assert.equal(outcome.stop, "idle");
});

test("a warm server answers pings and requests, refuses unsupported commands, and stops on request", async (t) => {
  const socket = socketFor();
  const server = startServer(t, socket);
  assert.deepEqual(await waitPing(socket), { version: "v1", pid: process.pid });
  assert.deepEqual(await ask(socket, request("v1")), { kind: "done", exitCode: 0, stdout: "statusline --json\n", stderr: "" });
  assert.deepEqual(await ask(socket, request("v1", "task")), { kind: "fallback", reason: "unsupported" });
  assert.deepEqual(await ask(socket, "garbage"), { kind: "fallback", reason: "bad request" });
  assert.equal(await stopWarm(socket), true);
  await waitFor("the server to stop", () => server.stop === "stopped");
  assert.equal(await pingWarm(socket), null);
  assert.equal(await stopWarm(socket), false);
});

async function waitPing(socket: string): Promise<{ readonly version: string; readonly pid: number }> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const pong = await pingWarm(socket);
    if (pong) return pong;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("the warm server did not answer");
}

test("a client of another build gets a fallback and the old server exits", async (t) => {
  const socket = socketFor();
  const server = startServer(t, socket, "old");
  await waitPing(socket);
  assert.deepEqual(await ask(socket, request("new")), { kind: "fallback", reason: "version" });
  await waitFor("the old server to exit", () => server.stop === "replaced");
});

test("one warm server per socket: a second one reports busy", async (t) => {
  const socket = socketFor();
  startServer(t, socket);
  await waitPing(socket);
  const second = await Effect.runPromise(Effect.flip(serveWarm({ socket, version: "v1", idle: Duration.minutes(1), handle: echo })));
  assert.ok(second instanceof WarmBusyError);
});

test("an idle warm server exits by itself", async (t) => {
  const socket = socketFor();
  const server = startServer(t, socket, "v1", Duration.millis(200));
  await waitFor("the idle server to exit", () => server.stop === "idle", 10_000);
  assert.equal(await pingWarm(socket), null);
});

test("a daemon that cannot start is retried only after the backoff", (t) => {
  const marker = path.join(createTmpDir("opencode-warm-marker"), "m.start");
  t.after(() => fs.rmSync(path.dirname(marker), { recursive: true, force: true }));
  let starts = 0;
  const start = () => {
    starts += 1;
  };
  assert.equal(startWarmDaemonBackoff(marker, start), true);
  assert.equal(startWarmDaemonBackoff(marker, start), false);
  assert.equal(startWarmDaemonBackoff(marker, start, Date.now() + DAEMON_START_BACKOFF_MS + 1_000), true);
  assert.equal(starts, 2);
  assert.ok(daemonStartMarker("a").startsWith(os.tmpdir()));
});

test("without the opt-in, or for a command the warm process does not run, the call runs cold", async (t) => {
  let cold = 0;
  const run = () => {
    cold += 1;
    return Promise.resolve(0 as const);
  };
  assert.equal(await warmOrCold("statusline", [], run), 0);
  assert.equal(cold, 1);
  useDataDir(t, createTmpDir("opencode-warm-data"));
  const previous = { warm: process.env["OPENCODE_COMPANION_WARM"] };
  process.env["OPENCODE_COMPANION_WARM"] = "1";
  t.after(() => {
    if (previous.warm === undefined) delete process.env["OPENCODE_COMPANION_WARM"];
    else process.env["OPENCODE_COMPANION_WARM"] = previous.warm;
  });
  assert.equal(await warmOrCold("task", [], run), 0);
  assert.equal(cold, 2);
});

test("a warm request runs the status line against the client's folder", async (t) => {
  useDataDir(t, createTmpDir("opencode-warm-data"));
  const dir = createTmpDir("opencode-warm-cwd");
  const reply = await runWarmRequest({ version: warmVersion(), command: "statusline", argv: ["--json"], cwd: dir, input: null });
  assert.equal(reply.kind, "done");
  if (reply.kind !== "done") return;
  assert.equal(reply.exitCode, 0, reply.stderr);
  assert.equal(jsonField(reply.stdout, "running"), 0);
});

test("the warm workspace cache resolves a folder once within its time to live", async () => {
  let calls = 0;
  const base = Layer.succeed(Workspace, { resolve: (cwd) => Effect.sync(() => {
    calls += 1;
    return `${cwd ?? "here"}-root`;
  }) });
  const cache: WorkspaceCache = new Map();
  const roots = await Effect.runPromise(Effect.gen(function* () {
    const workspace = yield* Workspace;
    const first = yield* workspace.resolve("/a");
    const second = yield* workspace.resolve("/a");
    yield* TestClock.adjust(Duration.seconds(31));
    const third = yield* workspace.resolve("/a");
    const none = yield* workspace.resolve(undefined);
    return [first, second, third, none];
  }).pipe(Effect.provide(Layer.mergeAll(cachedWorkspace(cache).pipe(Layer.provide(base)), TestClock.layer()))));
  assert.deepEqual(roots, ["/a-root", "/a-root", "/a-root", "here-root"]);
  assert.equal(calls, 3);
  assert.equal(Option.isSome(Option.fromNullishOr(cache.get("/a"))), true);
});
