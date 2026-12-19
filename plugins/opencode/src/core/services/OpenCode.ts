import { Context, Effect, Layer, Option, Schema, Stream } from "effect";
import { eventSessionId, WAKE_TYPES } from "../../lib/session-events.ts";
import { extractResponseText, formatModel, MODEL_TYPES, type CompanionClient, type ConnectedClient, type PromptOptions, type SessionMessage } from "../../lib/opencode-server.ts";
import { lenientDecoder } from "../domain/decode.ts";
import { Activity } from "../domain/job.ts";
import type { Usage } from "../domain/usage.ts";
import { ModelEntryFields, type ModelCatalog, type ModelEntry } from "../domain/models.ts";
import { BackgroundJob } from "../domain/progress.ts";
import { OpenCodeError, type CompanionFailure } from "../errors.ts";
import { apiOf } from "../opencode/client.ts";
import * as discovery from "../opencode/discovery.ts";
import { eventStream, type EventType, type ServerEvent } from "../opencode/events.ts";
import { listModelsSettled, validateModel } from "../opencode/models.ts";
import { fetchBackgroundJobs } from "../opencode/progress.ts";
import { toOpenCodeError, toPlainOpenCodeError, request, withAbort } from "../opencode/request.ts";
import { fromPromiseOptions, sendPrompt } from "../opencode/session-wait.ts";
import { apiMessages, sessionMessages, usageForSession } from "../opencode/usage.ts";

export { request, toPlainOpenCodeError };
export type { EventType, ServerEvent };

/**
 * The OpenCode V2 service, as the companion uses it. Task runs create a
 * session and send their prompt here; hooks get the typed promise client.
 */
export class OpenCode extends Context.Service<OpenCode, {
  /** Whether a compatible V2 service answers; never starts one. */
  readonly serverRunning: Effect.Effect<boolean>;
  /** The URL of the discovered V2 service; none when no service is found. */
  readonly endpoint: Effect.Effect<Option.Option<string>>;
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
  /** The models of a directory once the list stops changing (`all`: every type, else chat models), and the server's default model. */
  readonly models: (directory: string, options: { readonly all: boolean }) => Effect.Effect<ModelCatalog, OpenCodeError>;
  /**
   * Check a model against the running service's list: false when no service
   * answers or the list cannot be read, a UsageError when the model is unknown.
   */
  readonly checkModel: (directory: string, model: string) => Effect.Effect<boolean, CompanionFailure>;
  /** The URL of the running V2 service; none when it is not found. */
  readonly serverUrl: Effect.Effect<Option.Option<string>>;
  /** What the session has used since `sinceMs` (0: the whole session). */
  readonly sessionUsage: (client: CompanionClient, sessionId: string, sinceMs: number) => Effect.Effect<Usage, OpenCodeError>;
  /** One value per event that shows the session did something; ends or fails when the event stream drops, and is empty without a stream. */
  readonly sessionActivity: (client: CompanionClient, sessionId: string) => Stream.Stream<void, OpenCodeError>;
  /** The session's server events of these types, undecoded; ends or fails when the event stream drops, and is empty without a stream. */
  readonly sessionEvents: (client: CompanionClient, sessionId: string, types: ReadonlyArray<EventType>) => Stream.Stream<ServerEvent, OpenCodeError>;
  /** Interrupt a session on the server. */
  readonly abortSession: (client: CompanionClient, sessionId: string) => Effect.Effect<void, OpenCodeError>;
  /** The text of the last assistant message since `sinceMs`; empty when there is none or it cannot be read. */
  readonly partialOutput: (client: CompanionClient, sessionId: string, sinceMs: number) => Effect.Effect<string>;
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
let modelDecoder: ReturnType<typeof lenientDecoder<typeof ModelEntryFields>> | undefined;
/** Built on first use, so the commands that never list models do not pay for it. */
const decodeModel = (raw: unknown) => (modelDecoder ??= lenientDecoder(ModelEntryFields))(raw);

/** The listed models that decode; the others are left out. */
export const decodeModels = (listed: ReadonlyArray<unknown>): ReadonlyArray<ModelEntry> =>
  listed.flatMap((model): ReadonlyArray<ModelEntry> => Option.toArray(decodeModel(model)));

/** A prompt of this client: sent, then waited for until the session is idle; see `OpenCode.prompt`. */
const prompt = (client: CompanionClient, sessionId: string, text: string, options: PromptOptions) =>
  sendPrompt(apiOf(client), sessionId, text, fromPromiseOptions(options, client.subscribeEvents)).pipe(
    withAbort(options.signal),
    Effect.mapError((error) => (error._tag === "UsageError" ? new OpenCodeError({ message: error.message, cause: error }) : error)),
  );

const client = (directory: string, options: { readonly start?: boolean } = {}) =>
  discovery.connect({ start: options.start ?? true, cwd: directory });

const sessionEvents = (connected: CompanionClient, sessionId: string, types: ReadonlyArray<EventType>): Stream.Stream<ServerEvent, OpenCodeError> =>
  eventStream(connected.subscribeEvents, types).pipe(Stream.filter((event) => eventSessionId(event) === sessionId));

const sessionActivity = (connected: CompanionClient, sessionId: string): Stream.Stream<void, OpenCodeError> =>
  sessionEvents(connected, sessionId, WAKE_TYPES).pipe(Stream.map(() => undefined));

const models = (directory: string, { all }: { readonly all: boolean }) =>
  Effect.gen(function* () {
    const api = apiOf(yield* client(directory));
    const listed = yield* listModelsSettled((types) => api.listModels({ types }), { types: all ? MODEL_TYPES : undefined });
    // Asked after the list: in a folder the server has not loaded yet, an earlier answer has no default.
    const serverDefault = yield* api.defaultModel.pipe(Effect.map(formatModel), Effect.catch(() => Effect.succeed(null)));
    return {
      models: decodeModels(listed.data),
      listed: listed.data.length,
      complete: listed.settled,
      serverDefault,
    } satisfies ModelCatalog;
  });

const checkModel = (directory: string, model: string): Effect.Effect<boolean, CompanionFailure> =>
  Effect.gen(function* () {
    if (!(yield* discovery.isServerRunning)) return false;
    const connected = yield* Effect.option(client(directory, { start: false }));
    if (Option.isNone(connected)) return false;
    const api = apiOf(connected.value);
    return yield* validateModel((types) => api.listModels({ types }), model);
  });

/** The healing programs load on first use, so the commands that never ask for an activity stay light. */
const lastActivity = (sessionId: string, directory: string): Effect.Effect<Option.Option<Activity>> =>
  Effect.gen(function* () {
    const connected = yield* client(directory, { start: false });
    const { lastActivityOf } = yield* Effect.tryPromise(() => import("../auto-heal.ts"));
    return yield* lastActivityOf(connected, sessionId);
  }).pipe(
    Effect.orElseSucceed((): Activity | null => null),
    Effect.map(Schema.decodeUnknownOption(Activity)),
  );

export const OpenCodeLive = Layer.succeed(OpenCode, {
  serverRunning: discovery.isServerRunning,
  endpoint: discovery.discoverServer.pipe(Effect.map((found) => Option.fromNullishOr(found?.url || undefined)), Effect.catch(() => Effect.succeed(Option.none()))),
  serverVersion: ({ anyVersion }) => discovery.serverVersion({ anyVersion }).pipe(Effect.map(Option.fromNullishOr)),
  providers: (directory) =>
    client(directory, { start: false }).pipe(
      Effect.flatMap((connected) => apiOf(connected).listProviders),
      Effect.flatMap((raw) => Schema.decodeUnknownEffect(ProviderList)(raw).pipe(Effect.mapError(toOpenCodeError))),
      Effect.map((list) => list.data.map((provider) => provider.id)),
    ),
  lastActivity,
  backgroundJobs: (directory, sessionIds) =>
    Effect.gen(function* () {
      if (sessionIds.length === 0) return new Map();
      const connected = yield* Effect.option(client(directory, { start: false }));
      if (Option.isNone(connected)) return new Map();
      const api = apiOf(connected.value);
      const entries = yield* Effect.forEach(sessionIds, (sessionId) =>
        fetchBackgroundJobs(api, sessionId).pipe(
          Effect.map((raw) => Option.map(decodeBackgroundJobs(raw), (jobs) => [sessionId, jobs] as const)),
        ), { concurrency: "unbounded" });
      return new Map(entries.flatMap(Option.toArray));
    }),
  client,
  models,
  checkModel,
  serverUrl: discovery.discoverServer.pipe(Effect.map((endpoint) => Option.fromNullishOr(endpoint?.url || undefined)), Effect.catch(() => Effect.succeed(Option.none()))),
  createSession: (connected, { title, readOnly, allowShell, allowSubagent }) =>
    apiOf(connected).createSession({ title, readOnly, allowShell, allowSubagent }).pipe(
      Effect.map((session) => session.id),
      Effect.mapError((error) => (error._tag === "UsageError" ? new OpenCodeError({ message: error.message, cause: error }) : error)),
    ),
  prompt,
  sessionUsage: (connected, sessionId, sinceMs) => usageForSession(apiMessages(apiOf(connected)), sessionId, sinceMs),
  sessionActivity,
  sessionEvents,
  abortSession: (connected, sessionId) => Effect.asVoid(apiOf(connected).abortSession(sessionId)),
  partialOutput: (connected, sessionId, sinceMs) =>
    sessionMessages(apiMessages(apiOf(connected)), sessionId, sinceMs).pipe(
      Effect.catch(() => Effect.succeed([])),
      Effect.map((messages) => {
        const last = messages.findLast((message) => message.type === "assistant");
        return last && "content" in last ? extractResponseText(last) : "";
      }),
    ),
});
