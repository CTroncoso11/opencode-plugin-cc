import { Context, Effect, Layer, Option, Schema } from "effect";
import { getSessionLastActivity } from "../../../scripts/lib/auto-heal.mjs";
import { connect, isServerRunning } from "../../../scripts/lib/opencode-server.mjs";
import { Activity } from "../domain/job.ts";
import { messageOf, OpenCodeError } from "../errors.ts";

/** The OpenCode V2 service, as the companion uses it. */
export class OpenCode extends Context.Service<OpenCode, {
  /** Whether a compatible V2 service answers; never starts one. */
  readonly serverRunning: Effect.Effect<boolean>;
  /** IDs of the providers configured for a directory. */
  readonly providers: (directory: string) => Effect.Effect<ReadonlyArray<string>, OpenCodeError>;
  /** What a session did last; none when unknown or unreachable. */
  readonly lastActivity: (sessionId: string, directory: string) => Effect.Effect<Option.Option<Activity>>;
}>()("opencode/OpenCode") {}

const ProviderList = Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) });

const toOpenCodeError = (cause: unknown) => new OpenCodeError({ message: messageOf(cause), cause });

export const OpenCodeLive = Layer.succeed(OpenCode, {
  serverRunning: Effect.promise(() => isServerRunning()),
  providers: (directory) =>
    Effect.tryPromise({
      try: async (): Promise<unknown> => (await connect({ start: false, cwd: directory })).listProviders(),
      catch: toOpenCodeError,
    }).pipe(
      Effect.flatMap((raw) => Schema.decodeUnknownEffect(ProviderList)(raw).pipe(Effect.mapError(toOpenCodeError))),
      Effect.map((list) => list.data.map((provider) => provider.id)),
    ),
  lastActivity: (sessionId, directory) =>
    Effect.promise((): Promise<unknown> => getSessionLastActivity(sessionId, { cwd: directory })).pipe(
      Effect.map(Schema.decodeUnknownOption(Activity)),
    ),
});
