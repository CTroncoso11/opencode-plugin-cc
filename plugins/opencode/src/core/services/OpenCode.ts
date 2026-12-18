import { Context, Effect, Layer, Option, Schema } from "effect";
import { getSessionLastActivity } from "../../../scripts/lib/auto-heal.mjs";
import { fetchBackgroundJobs } from "../../../scripts/lib/progress.mjs";
import { errorText } from "../../lib/errors.ts";
import { connect, isServerRunning, serverVersion, type ConnectedClient } from "../../lib/opencode-server.ts";
import { Activity } from "../domain/job.ts";
import { BackgroundJob } from "../domain/progress.ts";
import { OpenCodeError } from "../errors.ts";

/**
 * The OpenCode V2 service, as the companion uses it. Planned for the groups
 * that port task runs: `session` (scoped: abort unless the run succeeded),
 * `prompt`, `completion` (events with polling fallback) and `events` (a
 * Stream); until then `client` gives the typed promise client.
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
}>()("opencode/OpenCode") {}

const ProviderList = Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) });
const decodeBackgroundJobs = Schema.decodeUnknownOption(Schema.Array(BackgroundJob));

const toOpenCodeError = (cause: unknown) => new OpenCodeError({ message: errorText(cause), cause });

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
});
