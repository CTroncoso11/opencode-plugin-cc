import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { Duration, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import {
  connectWarm, exchange, openWarm, pingWarm, readStdinJson, runWarm, startWarmDaemonBackoff, stopWarm, WarmUnavailableError, type WarmIo,
} from "../../plugins/opencode/src/core/warm-client.ts";
import { warmOrCold, warmSocketPath } from "../../plugins/opencode/src/lib/warm-client.ts";
import { createTmpDir } from "../helpers.mjs";
import { jsonField, useDataDir, waitFor } from "../support.ts";

const socketFor = (): string => warmSocketPath(path.join(os.tmpdir(), `warm-client-${crypto.randomUUID()}`));

interface Peer {
  readonly connections: net.Socket[];
  readonly lines: string[];
  readonly closed: () => number;
}

/** A local server; `onLine` answers each request line (or stays silent). */
async function listen(t: TestContext, socket: string, onLine: (connection: net.Socket, line: string) => void = () => undefined): Promise<Peer> {
  const peer = { connections: [] as net.Socket[], lines: [] as string[] };
  let closed = 0;
  const server = net.createServer((connection) => {
    peer.connections.push(connection);
    connection.on("error", () => undefined);
    connection.on("close", () => {
      closed += 1;
    });
    let data = "";
    connection.setEncoding("utf8");
    connection.on("data", (chunk: string) => {
      data += chunk;
      const end = data.indexOf("\n");
      if (end < 0) return;
      const line = data.slice(0, end);
      data = "";
      peer.lines.push(line);
      onLine(connection, line);
    });
  });
  if (process.platform !== "win32") {
    const folder = path.dirname(socket);
    fs.mkdirSync(folder, { recursive: true });
    t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  }
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  t.after(() => {
    for (const connection of peer.connections) connection.destroy();
    server.close();
  });
  return { ...peer, closed: () => closed };
}

const reply = (message: unknown) => (connection: net.Socket) => {
  connection.end(`${JSON.stringify(message)}\n`);
};

const done = { kind: "done", exitCode: 0, stdout: "line one\n", stderr: "warn\n" };

/** An io that records what a warm call prints. */
function recordingIo(stdin: PassThrough): WarmIo & { readonly out: string[]; readonly err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { stdin, stdout: (text) => out.push(text), stderr: (text) => err.push(text), out, err };
}

const input = (text: string): PassThrough => {
  const stream = new PassThrough();
  stream.end(text);
  return stream;
};

test("no warm process: connecting fails, openWarm gives null, and the socket is destroyed with the scope", async () => {
  const socket = socketFor();
  const failure = await Effect.runPromise(Effect.flip(Effect.scoped(connectWarm(socket, 1_000))));
  assert.ok(failure instanceof WarmUnavailableError);
  assert.equal(await Effect.runPromise(openWarm(socket, 1_000)), null);
  assert.equal(await Effect.runPromise(pingWarm(socket)), null);
  assert.equal(await Effect.runPromise(stopWarm(socket)), false);
});

test("a scope that closes destroys the connected socket", async (t) => {
  const socket = socketFor();
  const peer = await listen(t, socket);
  const client = await Effect.runPromise(Effect.scoped(connectWarm(socket, 2_000).pipe(Effect.map((connected) => {
    assert.equal(connected.destroyed, false);
    return connected;
  }))));
  assert.equal(client.destroyed, true);
  await waitFor("the server to see the close", () => peer.closed() === 1);
});

test("an interrupted exchange destroys the socket and prints nothing", async (t) => {
  const socket = socketFor();
  const peer = await listen(t, socket);
  const outcome = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const client = yield* connectWarm(socket, 2_000);
    const fiber = yield* Effect.forkChild(exchange(client, { control: "ping" }));
    yield* Effect.promise(() => waitFor("the request to arrive", () => peer.lines.length === 1));
    yield* Fiber.interrupt(fiber);
    return client.destroyed;
  })));
  assert.equal(outcome, true);
  await waitFor("the server to see the close", () => peer.closed() === 1);
});

test("a reply that never comes ends with the reply time limit, driven by the test clock", async (t) => {
  const socket = socketFor();
  const peer = await listen(t, socket);
  const result = await Effect.runPromise(Effect.gen(function* () {
    const client = yield* openWarm(socket, 2_000);
    assert.ok(client);
    const fiber = yield* Effect.forkChild(exchange(client, { control: "ping" }, 3_000));
    yield* Effect.promise(() => waitFor("the request to arrive", () => peer.lines.length === 1));
    yield* TestClock.adjust(Duration.millis(2_999));
    const early = fiber.pollUnsafe();
    yield* TestClock.adjust(Duration.millis(1));
    return { early, reply: yield* Fiber.join(fiber), destroyed: client.destroyed };
  }).pipe(Effect.provide(TestClock.layer())));
  assert.equal(result.early, undefined);
  assert.deepEqual(result.reply, { kind: "fallback", reason: "timeout" });
  assert.equal(result.destroyed, true);
});

test("a reply with a lost connection or no complete line is one fallback", async (t) => {
  const socket = socketFor();
  await listen(t, socket, (connection) => connection.end("not json\n"));
  const client = await Effect.runPromise(openWarm(socket, 2_000));
  assert.ok(client);
  assert.deepEqual(await Effect.runPromise(exchange(client, {})), { kind: "fallback", reason: "malformed reply" });
  const silent = socketFor();
  await listen(t, silent, (connection) => connection.destroy());
  const other = await Effect.runPromise(openWarm(silent, 2_000));
  assert.ok(other);
  const answer = await Effect.runPromise(exchange(other, {}));
  assert.equal(answer.kind, "fallback");
});

test("stdin is read until it ends, or until its time limit with what came so far", async () => {
  assert.deepEqual(await Effect.runPromise(readStdinJson(input('{"a":1}'))), { a: 1 });
  assert.equal(await Effect.runPromise(readStdinJson(input(""))), null);
  assert.equal(await Effect.runPromise(readStdinJson(input("{broken"))), null);
  const open = new PassThrough();
  open.write('{"b":2}');
  const timed = await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(readStdinJson(open, 300));
    yield* Effect.promise(() => waitFor("the data to be read", () => open.readableLength === 0 && open.listenerCount("data") > 0));
    yield* TestClock.adjust(Duration.millis(300));
    return yield* Fiber.join(fiber);
  }).pipe(Effect.provide(TestClock.layer())));
  assert.deepEqual(timed, { b: 2 });
  assert.equal(open.listenerCount("data"), 0);
  assert.equal(open.destroyed, true);
});

test("a complete done reply is printed once and the call does not run cold", async (t) => {
  const socket = socketFor();
  const peer = await listen(t, socket, reply(done));
  const output = recordingIo(input('{"cwd":"/x"}'));
  const outcome = await Effect.runPromise(runWarm("statusline", ["--json"], socket, output));
  assert.deepEqual(outcome, { kind: "done", exitCode: 0 });
  assert.deepEqual(output.out, ["line one\n"]);
  assert.deepEqual(output.err, ["warn\n"]);
  assert.equal(peer.lines.length, 1);
  const sent = peer.lines[0] ?? "";
  assert.equal(jsonField(sent, "command"), "statusline");
  assert.deepEqual(jsonField(sent, "input"), { cwd: "/x" });
});

test("a fallback reply prints nothing and hands the input to the cold path once", async (t) => {
  const socket = socketFor();
  await listen(t, socket, reply({ kind: "fallback", reason: "version" }));
  const output = recordingIo(input('{"n":1}'));
  const outcome = await Effect.runPromise(runWarm("statusline", [], socket, output));
  assert.deepEqual(outcome, { kind: "cold-with-input", input: { n: 1 } });
  assert.deepEqual(output.out, []);
  assert.deepEqual(output.err, []);
});

test("a reply cut off before it is complete prints nothing", async (t) => {
  const socket = socketFor();
  await listen(t, socket, (connection) => connection.end('{"kind":"done","exitCode":0,"stdout":"part'));
  const output = recordingIo(input(""));
  const outcome = await Effect.runPromise(runWarm("statusline", [], socket, output));
  assert.equal(outcome.kind, "cold-with-input");
  assert.deepEqual(output.out, []);
});

test("warmOrCold does not run cold after a done reply was printed", async (t) => {
  useDataDir(t, createTmpDir("opencode-warm-client-data"));
  const previous = process.env["OPENCODE_COMPANION_WARM"];
  process.env["OPENCODE_COMPANION_WARM"] = "1";
  t.after(() => {
    if (previous === undefined) delete process.env["OPENCODE_COMPANION_WARM"];
    else process.env["OPENCODE_COMPANION_WARM"] = previous;
  });
  let cold = 0;
  const run = () => {
    cold += 1;
    return Promise.resolve(3 as const);
  };
  const socket = warmSocketPath();
  const peer = await listen(t, socket, reply({ ...done, stdout: "", stderr: "" }));
  assert.equal(await warmOrCold("statusline", [], run), 0);
  assert.equal(cold, 0);
  assert.equal(peer.lines.length, 1);
});

test("the daemon start backs off after an attempt and the start does not block the caller", async () => {
  const marker = path.join(createTmpDir("opencode-warm-client-marker"), "m.start");
  let starts = 0;
  const start = Effect.sync(() => {
    starts += 1;
  });
  const first = await Effect.runPromise(startWarmDaemonBackoff(marker, start));
  assert.equal(first, true);
  assert.equal(await Effect.runPromise(startWarmDaemonBackoff(marker, start)), false);
  await waitFor("the start to run", () => starts === 1);
  fs.utimesSync(marker, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
  assert.equal(await Effect.runPromise(startWarmDaemonBackoff(marker, start)), true);
  await waitFor("the second start to run", () => starts === 2);
  fs.rmSync(path.dirname(marker), { recursive: true, force: true });
});

test("a socket that closed before the exchange is a lost connection at once", async () => {
  const client = new net.Socket();
  client.destroy();
  const reply = await Effect.runPromise(exchange(client, {}, 60_000).pipe(Effect.timeout(Duration.seconds(2))));
  assert.deepEqual(reply, { kind: "fallback", reason: "connection lost" });
});
