import { Context, Effect, Exit, Layer, Option, Schema, Stream } from "effect";
import { fetchBackgroundJobs } from "../../lib/progress.ts";
import { getSessionLastActivity } from "../../lib/auto-heal.ts";
import { errorText } from "../../lib/errors.ts";
import { eventSessionId, WAKE_TYPES } from "../../lib/session-events.ts";
import { sessionMessages, usageForSession } from "../../lib/usage.ts";
import {
  connect, discoverServer, extractResponseText, formatModel, isServerRunning, listModelsSettled, MODEL_TYPES, serverVersion, validateModel,
  type CompanionClient, type ConnectedClient, type PromptOptions, type SessionMessage, type SubscribeInput,
} from "../../lib/opencode-server.ts";
import { lenientDecoder } from "../domain/decode.ts";
import { Activity } from "../domain/job.ts";
import type { Usage } from "../domain/usage.ts";
import { ModelEntryFields, type ModelCatalog, type ModelEntry } from "../domain/models.ts";
import { BackgroundJob } from "../domain/progress.ts";
import { fromLegacy, OpenCodeError, type CompanionFailure } from "../errors.ts";
import { settledPromise } from "../promise.ts";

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
  /**
   * Run a server command (such as the built-in /review) and wait until the
   * session is idle. An interruption interrupts the session before the effect ends.
   */
  readonly command: (client: CompanionClient, sessionId: string, name: string, text: string, options: PromptOptions) => Effect.Effect<SessionMessage, OpenCodeError>;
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

const openCodeError = (text: (cause: unknown) => string) => (cause: unknown) => new OpenCodeError({ message: text(cause), cause });

const toOpenCodeError = openCodeError(errorText);

/** An Error's own message without its name, as the v2 subcommands printed it. */
export const toPlainOpenCodeError = openCodeError((cause) => (cause instanceof Error ? cause.message : errorText(cause)));

/** A client request whose AbortSignal is aborted when the effect is interrupted. */
export const request = <A>(run: (signal: AbortSignal) => Promise<A>, toError: (cause: unknown) => OpenCodeError = toOpenCodeError) =>
  Effect.tryPromise({ try: run, catch: toError });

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
  settledPromise((signal) => client.sendCommand(sessionId, name, text, withSignal(options, signal)), toOpenCodeError);

const client = (directory: string, options: { readonly start?: boolean } = {}) =>
  Effect.tryPromise({ try: (): Promise<ConnectedClient> => connect({ start: options.start ?? true, cwd: directory }), catch: toOpenCodeError });

/** A server event as the stream yields it; decode its fields with Schema. */
export interface ServerEvent {
  readonly type: string;
}

export type EventType = NonNullable<NonNullable<SubscribeInput>["types"]>[number];

const sessionEvents = (connected: CompanionClient, sessionId: string, types: ReadonlyArray<EventType>): Stream.Stream<ServerEvent, OpenCodeError> => {
  const subscribe = connected.subscribeEvents?.bind(connected);
  if (!subscribe) return Stream.empty;
  // The signal closes the connection when the stream ends; an open one would keep the process alive.
  const connection = Effect.acquireRelease(Effect.sync(() => new AbortController()), (controller) => Effect.sync(() => controller.abort()));
  return Stream.unwrap(Effect.map(connection, (controller) =>
    Stream.fromAsyncIterable(subscribe({ types: [...types], signal: controller.signal }), toOpenCodeError))).pipe(
    Stream.filter((event) => eventSessionId(event) === sessionId),
  );
};

const sessionActivity = (connected: CompanionClient, sessionId: string): Stream.Stream<void, OpenCodeError> =>
  sessionEvents(connected, sessionId, WAKE_TYPES).pipe(Stream.map(() => undefined));

const models = (directory: string, { all }: { readonly all: boolean }) =>
  Effect.gen(function* () {
    const connected = yield* client(directory);
    const listed = yield* request((signal) => listModelsSettled(connected, { types: all ? MODEL_TYPES : undefined, signal }));
    // Asked after the list: in a folder the server has not loaded yet, an earlier answer has no default.
    const serverDefault = yield* Effect.promise(() => connected.defaultModel().then(formatModel, () => null));
    return {
      models: decodeModels(listed.data),
      listed: listed.data.length,
      complete: listed.settled,
      serverDefault,
    } satisfies ModelCatalog;
  });

const checkModel = (directory: string, model: string) =>
  Effect.gen(function* () {
    if (!(yield* Effect.promise(() => isServerRunning()))) return false;
    const connected = yield* Effect.option(client(directory, { start: false }));
    if (Option.isNone(connected)) return false;
    return yield* Effect.tryPromise({ try: (signal) => validateModel(connected.value, model, signal), catch: fromLegacy });
  });

export const OpenCodeLive = Layer.succeed(OpenCode, {
  serverRunning: Effect.promise(() => isServerRunning()),
  endpoint: Effect.promise(() => discoverServer().then((found) => found?.url || undefined, () => undefined)).pipe(Effect.map(Option.fromNullishOr)),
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
  models,
  checkModel,
  serverUrl: Effect.promise(() => discoverServer().catch(() => undefined)).pipe(Effect.map((endpoint) => Option.fromNullishOr(endpoint?.url || undefined))),
  createSession: (connected, { title, readOnly, allowShell, allowSubagent }) =>
    request(() => connected.createSession({ title, readOnly, allowShell, allowSubagent })).pipe(Effect.map((session) => session.id)),
  prompt,
  command,
  sessionUsage: (connected, sessionId, sinceMs) => request(() => usageForSession(connected, sessionId, sinceMs)),
  sessionActivity,
  sessionEvents,
  abortSession: (connected, sessionId) => request(() => connected.abortSession(sessionId).then(() => undefined)),
  partialOutput: (connected, sessionId, sinceMs) =>
    Effect.promise(async () => {
      const messages = await sessionMessages(connected, sessionId, sinceMs).catch(() => []);
      const last = messages.findLast((message) => message.type === "assistant");
      return last && "content" in last ? extractResponseText(last) : "";
    }),
});
