// The warm companion: one long-lived process per data folder that answers
// frequent read-only calls (the status line) over a local socket, so they do
// not pay for loading the Effect core each time. It exits when idle, when a
// client of another build asks (version check), or on `daemon stop`. A
// second server on the same socket refuses to start (single instance).

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { Console as NodeConsole } from "node:console";
import { Writable } from "node:stream";
import { Clock, Console, Data, Deferred, Duration, Effect, Exit, Layer } from "effect";
import type { ExitCode } from "../lib/errors.ts";
import { isRecord } from "../lib/json.ts";
import { WARM_COMMANDS, type WarmReply, type WarmRequest } from "../lib/warm-client.ts";
import { pingWarm } from "./warm-client.ts";
import { outcomeOf, type CompanionFailure } from "./errors.ts";
import { Logging, runCommand } from "./runtime.ts";
import { Workspace, WorkspaceOnGit } from "./services/Workspace.ts";

/** Why a warm server stopped. */
export type WarmStop = "idle" | "stopped" | "replaced";

export class WarmBusyError extends Data.TaggedError("WarmBusyError")<{ readonly socket: string }> {}

export interface WarmServerOptions {
  readonly socket: string;
  readonly version: string;
  readonly idle: Duration.Duration;
  readonly handle: (request: WarmRequest) => Promise<WarmReply>;
}

export interface CapturedOutput {
  readonly exitCode: ExitCode;
  readonly stdout: string;
  readonly stderr: string;
}

const sink = (chunks: string[]): Writable =>
  new Writable({
    write(chunk: Buffer | string, _encoding, done) {
      chunks.push(String(chunk));
      done();
    },
  });

/** Run a command program with its Layer, its console output captured instead of printed. */
export const runCaptured = <R>(name: string, program: Effect.Effect<ExitCode, CompanionFailure, R>, services: Layer.Layer<R>): Promise<CapturedOutput> => {
  const out: string[] = [];
  const err: string[] = [];
  const console = new NodeConsole({ stdout: sink(out), stderr: sink(err) });
  return Effect.runPromiseExit(program.pipe(Effect.provide(Layer.mergeAll(services, Logging)), Effect.provideService(Console.Console, console)))
    .then((exit) => {
      const outcome = outcomeOf(exit);
      if (outcome.message !== undefined) err.push(`opencode-companion ${name}: ${outcome.message}\n`);
      return { exitCode: outcome.exitCode, stdout: out.join(""), stderr: err.join("") };
    });
};

const hasWorkspaceFlag = (argv: ReadonlyArray<string>): boolean =>
  argv.some((arg) => arg === "--cwd" || arg === "--workspace" || arg.startsWith("--cwd=") || arg.startsWith("--workspace="));

/** How long the warm process trusts a folder's git root. */
export const WORKSPACE_TTL = Duration.seconds(30);

/** Git roots by folder, with the time they were found. */
export type WorkspaceCache = Map<string, { readonly root: string; readonly at: number }>;

/** Workspace resolution that remembers git roots for WORKSPACE_TTL, so a warm call starts no git process. */
export const cachedWorkspace = (cache: WorkspaceCache): Layer.Layer<Workspace, never, Workspace> =>
  Layer.effect(Workspace, Effect.gen(function* () {
    const base = yield* Workspace;
    return {
      resolve: (cwd) =>
        Effect.gen(function* () {
          if (cwd === undefined) return yield* base.resolve(cwd);
          const now = yield* Clock.currentTimeMillis;
          const hit = cache.get(cwd);
          if (hit && now - hit.at < Duration.toMillis(WORKSPACE_TTL)) return hit.root;
          const root = yield* base.resolve(cwd);
          cache.set(cwd, { root, at: now });
          return root;
        }),
    };
  }));

const roots: WorkspaceCache = new Map();

/** Run a warm request in this process: the client's folder stands in for the working folder it does not share. */
export async function runWarmRequest(request: WarmRequest): Promise<WarmReply> {
  const { statuslineWith, inputDirectory, layer } = await import("./commands/statusline.ts");
  const argv = hasWorkspaceFlag(request.argv) ? request.argv : [...request.argv, "--cwd", inputDirectory(request.input) ?? request.cwd];
  const services = Layer.merge(layer, cachedWorkspace(roots).pipe(Layer.provide(WorkspaceOnGit)));
  const output = await runCaptured(request.command, statuslineWith(argv, Effect.succeed(request.input)), services);
  return { kind: "done", ...output };
}

/** The cold path after the warm process declined a request whose input the client already read. */
export async function runColdWithInput(argv: ReadonlyArray<string>, input: unknown): Promise<ExitCode> {
  const { statuslineWith, layer } = await import("./commands/statusline.ts");
  return runCommand("statusline", statuslineWith(argv, Effect.succeed(input)), layer);
}

/** Decode a request line; null when it is not one. */
export function parseRequest(line: string): WarmRequest | { readonly control: "ping" | "stop" } | null {
  try {
    const data: unknown = JSON.parse(line);
    if (!isRecord(data)) return null;
    if (data["control"] === "ping" || data["control"] === "stop") return { control: data["control"] };
    const { version, command, argv, cwd } = data;
    if (typeof version !== "string" || typeof command !== "string" || typeof cwd !== "string") return null;
    if (!Array.isArray(argv) || !argv.every((arg) => typeof arg === "string")) return null;
    return { version, command, argv, cwd, input: data["input"] ?? null };
  } catch {
    return null;
  }
}

/** Wait until no request has come for `idle` since `lastActive()`. */
export const idleWatch = (lastActive: () => number, idle: Duration.Duration): Effect.Effect<WarmStop> =>
  Effect.gen(function* () {
    const idleMs = Duration.toMillis(idle);
    for (;;) {
      const left = lastActive() + idleMs - (yield* Clock.currentTimeMillis);
      if (left <= 0) return "idle" as const;
      yield* Effect.sleep(Duration.millis(left));
    }
  });

const alive = (socket: string): Effect.Effect<boolean> => pingWarm(socket).pipe(Effect.map((pong) => pong !== null));

const isNamedPipe = (socket: string): boolean => socket.startsWith("\\\\.\\pipe\\");

const listenOnce = (server: net.Server, socket: string): Effect.Effect<void, NodeJS.ErrnoException> =>
  Effect.callback<void, NodeJS.ErrnoException>((resume) => {
    if (!isNamedPipe(socket)) fs.mkdirSync(path.dirname(socket), { recursive: true });
    const onError = (error: NodeJS.ErrnoException) => resume(Effect.fail(error));
    server.once("error", onError);
    server.listen(socket, () => {
      server.off("error", onError);
      resume(Effect.void);
    });
  });

/**
 * Listen on the socket for the life of the scope. A live server there fails
 * with WarmBusyError; a stale Unix socket file is removed first.
 */
const listen = (server: net.Server, socket: string): Effect.Effect<void, WarmBusyError | NodeJS.ErrnoException> =>
  listenOnce(server, socket).pipe(
    Effect.catch((error) => {
      if (error.code !== "EADDRINUSE") return Effect.fail(error);
      return Effect.flatMap(alive(socket), (busy) => {
        if (busy) return Effect.fail(new WarmBusyError({ socket }));
        if (!isNamedPipe(socket)) fs.rmSync(socket, { force: true });
        return listenOnce(server, socket);
      });
    }),
  );

const reply = (connection: net.Socket, message: WarmReply | { readonly kind: "stopping" }): void => {
  connection.end(`${JSON.stringify(message)}\n`);
};

/**
 * Serve warm requests until the server is idle for `idle`, stopped, or
 * replaced by a client of another build. Closing the scope closes the server.
 */
export const serveWarm = ({ socket, version, idle, handle }: WarmServerOptions): Effect.Effect<WarmStop, WarmBusyError | NodeJS.ErrnoException> =>
  Effect.scoped(Effect.gen(function* () {
    const clock = yield* Clock.Clock;
    const stop = yield* Deferred.make<WarmStop>();
    let lastActive = clock.currentTimeMillisUnsafe();
    const touch = () => {
      lastActive = clock.currentTimeMillisUnsafe();
    };
    const finish = (reason: WarmStop) => Deferred.doneUnsafe(stop, Exit.succeed(reason));

    const onRequest = (connection: net.Socket, line: string): void => {
      touch();
      const request = parseRequest(line);
      if (request === null) return reply(connection, { kind: "fallback", reason: "bad request" });
      if ("control" in request) {
        if (request.control === "ping") return reply(connection, { kind: "pong", version, pid: process.pid });
        reply(connection, { kind: "stopping" });
        finish("stopped");
        return;
      }
      if (request.version !== version) {
        reply(connection, { kind: "fallback", reason: "version" });
        finish("replaced");
        return;
      }
      if (!WARM_COMMANDS.includes(request.command)) return reply(connection, { kind: "fallback", reason: "unsupported" });
      handle(request)
        .catch((): WarmReply => ({ kind: "fallback", reason: "failed" }))
        .then((answer) => {
          touch();
          reply(connection, answer);
        });
    };

    const server = yield* Effect.acquireRelease(
      Effect.sync(() => net.createServer((connection) => {
        let data = "";
        connection.setEncoding("utf8");
        connection.on("error", () => connection.destroy());
        connection.on("data", (chunk: string) => {
          data += chunk;
          const end = data.indexOf("\n");
          if (end < 0) return;
          connection.removeAllListeners("data");
          onRequest(connection, data.slice(0, end));
        });
      })),
      (server) => Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
      }),
    );
    yield* listen(server, socket);
    return yield* Effect.raceFirst(Deferred.await(stop), idleWatch(() => lastActive, idle));
  }));
