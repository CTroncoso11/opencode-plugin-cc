import { Context, Effect, Exit, Layer, Option, Schema } from "effect";
import { fetchBackgroundJobs } from "../../../scripts/lib/progress.mjs";
import { getSessionLastActivity } from "../../lib/auto-heal.ts";
import { errorText } from "../../lib/errors.ts";
import {
  connect, isServerRunning, serverVersion, type CompanionClient, type ConnectedClient, type PromptOptions, type SessionMessage,
} from "../../lib/opencode-server.ts";
import { Activity } from "../domain/job.ts";
import { BackgroundJob } from "../domain/progress.ts";
import { OpenCodeError } from "../errors.ts";
import { settledPromise } from "../promise.ts";

/**
 * The OpenCode V2 service, as the companion uses it. Task runs create a
 * session and send their prompt here; hooks get the typed promise client.
 */
export class OpenCode extends Context.Service<OpenCode, {
  /** Whether a compatible V2 service answers; never starts one. */
  readonly serverRunning: Effect.Effect<boolean>;
  /** The version of the running server; `anyVersion: false` finds only V2 servers. */
  readonly serverVersion: (options: { readonly anyVersion: boolean }) => Effect.Effect<Option.Option<string>>;
  /** IDs of the providers configured for a directory. */
  readonly providers: (directory: string) => Effect.Effect<ReadonlyArray<string>, OpenCodeError>;
  /** What a session did last; none when unknown or unreachable. */
  readonly lastActivity: (sessionId: string, directory: string) => Effect.Effect<Option.Option<Activity>>;
  /** The background jobs of sessions, by session ID; a session the server cannot list is left out. */
  readonly backgroundJobs: (directory: string, sessionIds: ReadonlyArray<string>) => Effect.Effect<ReadonlyMap<string, ReadonlyArray<BackgroundJob>>>;
  /** The connected promise client; `start: false` only uses a running service. */
  readonly client: (directory: string, options?: { readonly start?: boolean }) => Effect.Effect<ConnectedClient, OpenCodeError>;
  /** Create a session; its ID. */
  readonly createSession: (client: CompanionClient, input: SessionInput) => Effect.Effect<string, OpenCodeError>;
  /**
   * Send a prompt and wait until the session is idle. Once the prompt is
   * admitted, a failure or an interruption interrupts the session before the
   * effect ends. A rejection keeps the client's error as `cause`.
   */
  readonly prompt: (client: CompanionClient, sessionId: string, text: string, options: PromptOptions) => Effect.Effect<SessionMessage, OpenCodeError>;
  /** Run a server command (such as the built-in /review) and wait until the session is idle; interruption interrupts the session. */
  readonly command: (client: CompanionClient, sessionId: string, name: string, text: string, options: PromptOptions) => Effect.Effect<SessionMessage, OpenCodeError>;
}>()("opencode/OpenCode") {}

export interface SessionInput {
  readonly title: string;
  readonly readOnly: boolean;
  /** A read-only session that may still run shell commands (git) or subagents, as reviews do. */
  readonly allowShell?: boolean;
  readonly allowSubagent?: boolean;
}

const ProviderList = Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) });
const decodeBackgroundJobs = Schema.decodeUnknownOption(Schema.Array(BackgroundJob));

const toOpenCodeError = (cause: unknown) => new OpenCodeError({ message: errorText(cause), cause });

const request = <A>(run: (signal: AbortSignal) => Promise<A>) => Effect.tryPromise({ try: run, catch: toOpenCodeError });

const withSignal = (options: PromptOptions, signal: AbortSignal): PromptOptions =>
  ({ ...options, signal: options.signal ? AbortSignal.any([options.signal, signal]) : signal });

const prompt = (client: CompanionClient, sessionId: string, text: string, options: PromptOptions) => {
  let waiting = false;
  return Effect.acquireUseRelease(
    request(() => client.sendPromptAsync(sessionId, text, options)),
    (admitted) => Effect.suspend(() => {
      waiting = true;
      // An interrupted wait interrupts the session itself before it settles.
      return settledPromise((signal) => client.waitForSession(sessionId, admitted.time.created, withSignal(options, signal)), toOpenCodeError);
    }),
    (_admitted, exit) => (Exit.isSuccess(exit) || waiting ? Effect.void : Effect.promise(() => client.abortSession(sessionId).then(() => undefined, () => undefined))),
  );
};

const command = (client: CompanionClient, sessionId: string, name: string, text: string, options: PromptOptions) =>
  request(() => client.sendCommand(sessionId, name, text, options)).pipe(
    Effect.onInterrupt(() => Effect.promise(() => client.abortSession(sessionId).then(() => undefined, () => undefined))),
  );

const client = (directory: string, options: { readonly start?: boolean } = {}) =>
  Effect.tryPromise({ try: (): Promise<ConnectedClient> => connect({ start: options.start ?? true, cwd: directory }), catch: toOpenCodeError });

export const OpenCodeLive = Layer.succeed(OpenCode, {
  serverRunning: Effect.promise(() => isServerRunning()),
  serverVersion: ({ anyVersion }) => Effect.promise(() => serverVersion({ anyVersion })).pipe(Effect.map(Option.fromNullishOr)),
  providers: (directory) =>
    client(directory, { start: false }).pipe(
      Effect.flatMap((connected) => Effect.tryPromise({ try: (): Promise<unknown> => connected.listProviders(), catch: toOpenCodeError })),
      Effect.flatMap((raw) => Schema.decodeUnknownEffect(ProviderList)(raw).pipe(Effect.mapError(toOpenCodeError))),
      Effect.map((list) => list.data.map((provider) => provider.id)),
    ),
  lastActivity: (sessionId, directory) =>
    Effect.promise((): Promise<unknown> => getSessionLastActivity(sessionId, { cwd: directory })).pipe(
      Effect.map(Schema.decodeUnknownOption(Activity)),
    ),
  backgroundJobs: (directory, sessionIds) =>
    Effect.gen(function* () {
      if (sessionIds.length === 0) return new Map();
      const connected = yield* Effect.option(client(directory, { start: false }));
      if (Option.isNone(connected)) return new Map();
      const entries = yield* Effect.forEach(sessionIds, (sessionId) =>
        Effect.promise((): Promise<unknown> => fetchBackgroundJobs(connected.value, sessionId)).pipe(
          Effect.map((raw) => Option.map(decodeBackgroundJobs(raw), (jobs) => [sessionId, jobs] as const)),
        ), { concurrency: "unbounded" });
      return new Map(entries.flatMap(Option.toArray));
    }),
  client,
  createSession: (connected, { title, readOnly, allowShell, allowSubagent }) =>
    request(() => connected.createSession({ title, readOnly, allowShell, allowSubagent })).pipe(Effect.map((session) => session.id)),
  prompt,
  command,
});
