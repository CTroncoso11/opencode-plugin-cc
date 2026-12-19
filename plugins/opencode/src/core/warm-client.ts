// The client of the warm companion (`daemon serve`, see core/warm.ts): with
// OPENCODE_COMPANION_WARM=1 a `statusline` call asks the warm process over a
// local socket instead of loading the Effect core. Anything unexpected (no
// daemon, another version, a time limit) falls back to the cold path, and a
// missing daemon is started in the background for the next call.
//
// The socket is a scoped resource: it is destroyed on every ending, an
// interruption included. Output is printed only once, after a complete
// "done" reply, so a fallback never prints twice and a command never runs
// twice.

import net from "node:net";
import os from "node:os";
import { Clock, Data, Duration, Effect, Option, Scope } from "effect";
import type { ExitCode } from "../lib/errors.ts";
import { entryArgs } from "../lib/plugin-paths.ts";
import { spawnOrphan } from "../lib/process.ts";
import {
  daemonStartDue, daemonStartMarker, parseReply, warmSocketPath, warmVersion,
  type WarmOutcome, type WarmReply, type WarmRequest,
} from "../lib/warm-client.ts";
import { writeTextAtomic } from "./fs.ts";

export const CONNECT_TIMEOUT_MS = 150;
export const REPLY_TIMEOUT_MS = 3_000;
export const STDIN_WAIT_MS = 300;

/** No warm process answered in time. */
export class WarmUnavailableError extends Data.TaggedError("WarmUnavailableError")<{ readonly socket: string }> {}

const fallback = (reason: string): WarmReply => ({ kind: "fallback", reason });

/** Resolves when the socket connects; fails when it errors first. */
const awaitConnect = (client: net.Socket, socket: string) =>
  Effect.callback<void, WarmUnavailableError>((resume) => {
    const onConnect = () => resume(Effect.void);
    const onError = () => resume(Effect.fail(new WarmUnavailableError({ socket })));
    client.once("connect", onConnect);
    client.once("error", onError);
    return Effect.sync(() => {
      client.off("connect", onConnect);
      client.off("error", onError);
    });
  });

/**
 * Connect to the warm process for the life of the scope. The socket is
 * destroyed when the scope closes, also when the connection never came up.
 */
export const connectWarm = (socket: string, timeoutMs = CONNECT_TIMEOUT_MS): Effect.Effect<net.Socket, WarmUnavailableError, Scope.Scope> =>
  Effect.gen(function* () {
    const client = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const created = net.connect(socket);
        // A later socket error is read as a lost connection; it must not be unhandled.
        created.on("error", () => undefined);
        return created;
      }),
      (created) => Effect.sync(() => void created.destroy()),
    );
    const connected = yield* awaitConnect(client, socket).pipe(Effect.timeoutOption(Duration.millis(timeoutMs)));
    if (Option.isNone(connected)) return yield* new WarmUnavailableError({ socket });
    return client;
  });

/**
 * Connect and hand back an open socket, or null when none answers in time.
 * The caller destroys the socket (exchange does).
 */
export const openWarm = (socket: string, timeoutMs = CONNECT_TIMEOUT_MS): Effect.Effect<net.Socket | null> =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const client = yield* connectWarm(socket, timeoutMs).pipe(
      Effect.provideService(Scope.Scope, scope),
      Effect.option,
      Effect.onExit((exit) => (exit._tag === "Success" && Option.isSome(exit.value) ? Effect.void : Scope.close(scope, exit))),
    );
    return Option.getOrNull(client);
  });

/** Send one JSON line and read the one-line reply; the socket is destroyed afterwards. */
export const exchange = (client: net.Socket, message: unknown, timeoutMs = REPLY_TIMEOUT_MS): Effect.Effect<WarmReply> =>
  Effect.callback<WarmReply>((resume) => {
    // A socket that closed before this call sends no more events.
    if (client.destroyed) return resume(Effect.succeed(fallback("connection lost")));
    let data = "";
    const onData = (chunk: string) => {
      data += chunk;
      const end = data.indexOf("\n");
      if (end >= 0) resume(Effect.succeed(parseReply(data.slice(0, end))));
    };
    const onError = () => resume(Effect.succeed(fallback("connection lost")));
    const onClose = () => resume(Effect.succeed(parseReply(data)));
    client.setEncoding("utf8");
    client.on("data", onData);
    client.once("error", onError);
    client.once("close", onClose);
    client.write(`${JSON.stringify(message)}\n`);
    return Effect.sync(() => {
      client.off("data", onData);
      client.off("error", onError);
      client.off("close", onClose);
    });
  }).pipe(
    Effect.timeoutOption(Duration.millis(timeoutMs)),
    Effect.map(Option.getOrElse(() => fallback("timeout"))),
    Effect.ensuring(Effect.sync(() => void client.destroy())),
  );

/** The part of a stdin stream the status line input needs. */
export type Stdin = NodeJS.ReadableStream & { readonly isTTY?: boolean; readonly destroy: () => unknown };

/** What Claude Code pipes to the status line: JSON read until the stream ends or the time passes; null otherwise. */
export const readStdinJson = (stdin: Stdin = process.stdin, waitMs = STDIN_WAIT_MS): Effect.Effect<unknown> => {
  if (stdin.isTTY) return Effect.succeed(null);
  return Effect.suspend(() => {
    let data = "";
    const onData = (chunk: string) => {
      data += chunk;
    };
    return Effect.callback<void>((resume) => {
      const done = () => resume(Effect.void);
      stdin.setEncoding("utf8");
      stdin.on("data", onData);
      stdin.once("end", done);
      stdin.once("error", done);
      return Effect.sync(() => {
        stdin.off("end", done);
        stdin.off("error", done);
      });
    }).pipe(
      Effect.timeoutOption(Duration.millis(waitMs)),
      Effect.ensuring(Effect.sync(() => {
        stdin.off("data", onData);
        stdin.destroy();
      })),
      Effect.flatMap(() => Effect.try(() => {
        const parsed: unknown = data.trim() ? JSON.parse(data) : null;
        return parsed;
      }).pipe(Effect.orElseSucceed(() => null))),
    );
  });
};

/** Start `daemon serve` outside the caller's process tree; errors are ignored. */
export const startWarmDaemon: Effect.Effect<void> = Effect.tryPromise(
  () => spawnOrphan(process.execPath, entryArgs("opencode-companion.mjs", ["daemon", "serve"]), { cwd: os.homedir() }),
).pipe(Effect.ignore);

/**
 * Start the daemon unless an attempt was made within the backoff, so a daemon
 * that cannot start is not respawned by every call; whether it started. The
 * marker is written first, so a failed write starts nothing, and the start
 * runs in the background: the caller does not wait for the launcher.
 */
export const startWarmDaemonBackoff = (marker: string = daemonStartMarker(), start: Effect.Effect<void> = startWarmDaemon): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (!daemonStartDue(marker, now)) return false;
    const written = yield* writeTextAtomic(marker, String(now)).pipe(Effect.as(true), Effect.orElseSucceed(() => false));
    if (!written) return false;
    yield* Effect.forkDetach(start);
    return true;
  }).pipe(Effect.catchDefect(() => Effect.succeed(false)));

/** Ping the warm process: its version and pid, or null when none answers. */
export const pingWarm = (socket = warmSocketPath()): Effect.Effect<{ readonly version: string; readonly pid: number } | null> =>
  Effect.scoped(Effect.gen(function* () {
    const client = yield* connectWarm(socket).pipe(Effect.option);
    if (Option.isNone(client)) return null;
    const reply = yield* exchange(client.value, { control: "ping" });
    return reply.kind === "pong" ? { version: reply.version, pid: reply.pid } : null;
  }));

/** Ask the warm process to stop; whether one answered. */
export const stopWarm = (socket = warmSocketPath()): Effect.Effect<boolean> =>
  Effect.scoped(Effect.gen(function* () {
    const client = yield* connectWarm(socket).pipe(Effect.option);
    if (Option.isNone(client)) return false;
    yield* exchange(client.value, { control: "stop" });
    return true;
  }));

/** Where a warm call reads its input and prints the output of the command. */
export interface WarmIo {
  readonly stdin: Stdin;
  readonly stdout: (text: string) => unknown;
  readonly stderr: (text: string) => unknown;
}

const processIo = (): WarmIo => ({
  stdin: process.stdin,
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
});

const print = (io: WarmIo, stdout: string, stderr: string): Effect.Effect<void> =>
  Effect.sync(() => {
    if (stdout) io.stdout(stdout);
    if (stderr) io.stderr(stderr);
  });

/**
 * Ask the warm process to run a command. The output is printed once, after
 * the whole "done" reply arrived; every other ending leaves the stdout and
 * stderr untouched and tells the caller to run cold (with the stdin input,
 * when it was already read).
 */
export const runWarm = (name: string, argv: ReadonlyArray<string>, socket = warmSocketPath(), io: WarmIo = processIo()): Effect.Effect<WarmOutcome> =>
  Effect.scoped(Effect.gen(function* () {
    const client = yield* connectWarm(socket).pipe(Effect.option);
    if (Option.isNone(client)) {
      yield* startWarmDaemonBackoff();
      return { kind: "cold" } as const;
    }
    const version = yield* Effect.sync(warmVersion);
    const input = yield* readStdinJson(io.stdin);
    const request: WarmRequest = { version, command: name, argv, cwd: process.cwd(), input };
    const reply = yield* exchange(client.value, request);
    if (reply.kind !== "done") return { kind: "cold-with-input", input } as const;
    yield* print(io, reply.stdout, reply.stderr);
    const exitCode: ExitCode = reply.exitCode;
    return { kind: "done", exitCode } as const;
  })).pipe(Effect.catchDefect(() => Effect.succeed<WarmOutcome>({ kind: "cold" })));
