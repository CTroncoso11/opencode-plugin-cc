// `daemon [serve|status|stop]`: the warm companion process (see core/warm.ts).

import { Console, Duration, Effect } from "effect";
import { EXIT } from "../../lib/errors.ts";
import { pingWarm, stopWarm, warmSocketPath, warmVersion } from "../../lib/warm-client.ts";
import { commandInput, defineOptions, Flag } from "../cli.ts";
import { CommandFailedError, UsageError } from "../errors.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";
import { runWarmRequest, serveWarm } from "../warm.ts";

export const DaemonOptions = defineOptions({ json: Flag });
const ACTIONS = ["serve", "status", "stop"] as const;
type DaemonAction = (typeof ACTIONS)[number];
const isAction = (value: string): value is DaemonAction => ACTIONS.some((action) => action === value);

export const WARM_IDLE_ENV = "OPENCODE_COMPANION_WARM_IDLE_MS";
export const DEFAULT_IDLE = Duration.minutes(10);

/** How long the warm process waits for a request before it exits. */
export function idleTimeout(env: NodeJS.ProcessEnv = process.env): Duration.Duration {
  const ms = Number(env[WARM_IDLE_ENV]);
  return Number.isInteger(ms) && ms > 0 ? Duration.millis(ms) : DEFAULT_IDLE;
}

const serve = (json: boolean) =>
  Effect.gen(function* () {
    const socket = warmSocketPath();
    const reason = yield* serveWarm({ socket, version: warmVersion(), idle: idleTimeout(), handle: runWarmRequest }).pipe(
      Effect.catchTag("WarmBusyError", () => Effect.succeed("busy" as const)),
      Effect.mapError((cause) => new CommandFailedError({ message: `The warm companion cannot listen on ${socket}: ${cause.message}`, cause })),
    );
    yield* Console.log(json ? JSON.stringify({ socket, stopped: reason }) : reason === "busy" ? "The warm companion already runs." : `The warm companion stopped (${reason}).`);
    return EXIT.OK;
  });

const status = (json: boolean) =>
  Effect.gen(function* () {
    const socket = warmSocketPath();
    const pong = yield* Effect.promise(() => pingWarm(socket));
    const current = warmVersion();
    if (json) {
      yield* Console.log(JSON.stringify({ running: pong !== null, socket, pid: pong?.pid ?? null, version: pong?.version ?? null, current: pong?.version === current }));
    } else if (pong === null) yield* Console.log(`The warm companion is not running (${socket}).`);
    else yield* Console.log(`The warm companion runs as pid ${pong.pid}${pong.version === current ? "" : " (another build; it exits at the next call)"}.`);
    return EXIT.OK;
  });

const stop = (json: boolean) =>
  Effect.gen(function* () {
    const stopped = yield* Effect.promise(() => stopWarm());
    yield* Console.log(json ? JSON.stringify({ stopped }) : stopped ? "The warm companion stops." : "The warm companion is not running.");
    return EXIT.OK;
  });

export const daemon = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { options, positional } = yield* commandInput(argv, DaemonOptions);
    const action = positional[0] ?? "status";
    if (!isAction(action) || positional.length > 1) {
      return yield* Effect.fail(new UsageError({ message: `Usage: daemon [${ACTIONS.join("|")}] [--json]` }));
    }
    const json = options.json === true;
    if (action === "serve") return yield* serve(json);
    if (action === "stop") return yield* stop(json);
    return yield* status(json);
  });

export const layer = WorkspaceOnGit;
