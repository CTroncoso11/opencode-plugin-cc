// The promise functions of src/lib that run the OpenCode programs. The last
// step of the move to Effect switches their callers to the programs and
// deletes this file.

import { Effect } from "effect";
import type {
  AgentLister, ConnectedClient, ConnectOptions, Endpoint, ListedModel, ModelInfo, ModelLister, NativeClient, PromptOptions, SessionMessage,
  SettleOptions, SettledList, WaitOptions,
} from "../../lib/opencode-server.ts";
import type { InboxItem, InboxReplier, InboxReply, PendingInputSource } from "../../lib/inbox.ts";
import type { MeasuredProgress, ProgressClient, ProgressOptions, JobLister } from "../../lib/progress.ts";
import type { MessageClient } from "../../lib/session-diff.ts";
import type { BackgroundJob } from "../domain/progress.ts";
import type { CompanionFailure, OpenCodeError } from "../errors.ts";
import type { OpenCodeApi } from "./api.ts";
import { runClientCall } from "./bridge.ts";
import { apiFor } from "./client.ts";
import * as discovery from "./discovery.ts";
import type { Subscribe } from "./events.ts";
import * as inbox from "./inbox.ts";
import * as models from "./models.ts";
import * as progress from "./progress.ts";
import { request } from "./request.ts";
import * as wait from "./session-wait.ts";
import * as usage from "./usage.ts";
import type { MessagePager, Usage, UsageMessage } from "../../lib/usage.ts";

export const runWith = <A>(
  native: NativeClient, directory: string | undefined, use: (api: OpenCodeApi) => Effect.Effect<A, CompanionFailure>, signal?: AbortSignal,
): Promise<A> => runClientCall(use(apiFor(native, directory)), signal);

export const waitForSession = (api: OpenCodeApi, sessionId: string, startedAt: number, options: WaitOptions, subscribe: Subscribe): Effect.Effect<SessionMessage, OpenCodeError> =>
  wait.waitForSession(api, sessionId, startedAt, wait.fromPromiseOptions(options, subscribe));

export const sendPrompt = (api: OpenCodeApi, sessionId: string, text: string, options: PromptOptions, subscribe: Subscribe) =>
  wait.sendPrompt(api, sessionId, text, wait.fromPromiseOptions(options, subscribe));

export const discoverServer = (): Promise<Endpoint | undefined> => runClientCall(discovery.discoverServer);
export const serverVersion = (options: { readonly anyVersion?: boolean }): Promise<string | null> => runClientCall(discovery.serverVersion(options));
export const isServerRunning = (): Promise<boolean> => runClientCall(discovery.isServerRunning);
export const ensureServer = (): Promise<Endpoint> => runClientCall(discovery.ensureServer);
export const connect = (options: ConnectOptions): Promise<ConnectedClient> => runClientCall(discovery.connect(options));

const readModels = <M extends ListedModel>(client: ModelLister<M>): models.ModelRead<M, OpenCodeError> =>
  (types) => request(() => client.listModels({ types }));

export const listModelsSettled = <M extends ListedModel = ModelInfo>(
  client: ModelLister<M>, { types, first, signal }: SettleOptions<M>,
): Promise<SettledList<M>> => runClientCall(models.listModelsSettled(readModels(client), { types, first }), signal);

export const validateModel = <M extends ListedModel>(client: ModelLister<M>, model: string, signal?: AbortSignal): Promise<boolean> => {
  // A list that cannot be read skips the check, unless the caller stopped it.
  const check = models.checkModelStrict(readModels(client), model).pipe(
    Effect.catchTag("OpenCodeError", (error) => (signal?.aborted ? Effect.fail(error) : Effect.succeed(false))),
  );
  return runClientCall(check, signal?.aborted ? undefined : signal);
};

export const validateAgent = (client: AgentLister, agent: string): Promise<void> =>
  runClientCall(models.validateAgent(request(() => client.listAgents()), agent));

export const sessionMessages = <M extends UsageMessage>(client: MessagePager<M>, sessionId: string, sinceMs: number): Promise<M[]> =>
  runClientCall(usage.sessionMessages(usage.promiseMessages(client), sessionId, sinceMs));

export const usageForSession = <M extends UsageMessage>(client: MessagePager<M>, sessionId: string, sinceMs: number): Promise<Usage> =>
  runClientCall(usage.usageForSession(usage.promiseMessages(client), sessionId, sinceMs));

const promiseJobs = (client: JobLister): progress.JobSource<OpenCodeError> => ({ listJobs: (sessionId) => request(() => client.listJobs(sessionId)) });

export const fetchBackgroundJobs = (client: JobLister, sessionId: string): Promise<BackgroundJob[] | null> =>
  runClientCall(progress.fetchBackgroundJobs(promiseJobs(client), sessionId));

export const collectProgress = (client: ProgressClient, sessionId: string, options: ProgressOptions): Promise<MeasuredProgress> => {
  const { readMessages, ...rest } = options;
  const source = { ...promiseJobs(client), messages: usage.promiseMessages(client) };
  const read = readMessages && request(() => readMessages());
  return runClientCall(progress.collectProgress(source, sessionId, rest, read));
};

/** A reader of the messages of a running session; see `progress.messageReader`. */
export const messageReader = (client: MessageClient, sessionId: string, sinceMs: number): () => Promise<unknown[]> => {
  const reader = Effect.runSync(progress.messageReader(usage.promiseMessages(client), sessionId, sinceMs));
  return () => runClientCall(reader);
};

const promiseInput = (client: PendingInputSource, signal: AbortSignal | undefined): inbox.PendingInputSource<OpenCodeError> => ({
  listForms: (sessionId) => request(() => client.listForms(sessionId, signal)),
  listPermissions: (sessionId) => request(() => client.listPermissions(sessionId, signal)),
});

export const readPendingInput = (client: PendingInputSource, sessionId: string, signal?: AbortSignal): Promise<InboxItem[]> =>
  runClientCall(inbox.readPendingInput(promiseInput(client, signal), sessionId), signal);

export const sendReply = (client: InboxReplier, sessionId: string, itemId: string, reply: InboxReply, signal?: AbortSignal): Promise<void> =>
  runClientCall(inbox.sendReply({
    replyPermission: (s, r, decision, message) => request(() => client.replyPermission(s, r, decision, message, signal)),
    replyForm: (s, f, answer) => request(() => client.replyForm(s, f, answer, signal)),
    cancelForm: (s, f, message) => request(() => client.cancelForm(s, f, message, signal)),
  }, sessionId, itemId, reply), signal);
