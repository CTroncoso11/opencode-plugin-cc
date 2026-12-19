import { Effect, Layer, Option } from "effect";
import type { BackgroundJob } from "../../plugins/opencode/src/core/domain/progress.ts";
import type { OpenCodeError } from "../../plugins/opencode/src/core/errors.ts";
import { toPromise } from "../../plugins/opencode/src/core/promise.ts";
import { InboxWithDeps } from "../../plugins/opencode/src/core/services/Inbox.ts";
import { OpenCodeLive } from "../../plugins/opencode/src/core/services/OpenCode.ts";
import { PriceCacheLive } from "../../plugins/opencode/src/core/services/Pricing.ts";
import { SettingsLive } from "../../plugins/opencode/src/core/services/Settings.ts";
import { StateStoreWithLock } from "../../plugins/opencode/src/core/services/StateStore.ts";
import { runClientCall } from "../../plugins/opencode/src/core/opencode/bridge.ts";
import * as discovery from "../../plugins/opencode/src/core/opencode/discovery.ts";
import * as inbox from "../../plugins/opencode/src/core/opencode/inbox.ts";
import { refreshInbox as refreshInboxProgram } from "../../plugins/opencode/src/core/opencode/inbox-refresh.ts";
import { refreshBackgroundJobs as refreshJobsProgram } from "../../plugins/opencode/src/core/opencode/job-refresh.ts";
import * as models from "../../plugins/opencode/src/core/opencode/models.ts";
import { pricedUsage } from "../../plugins/opencode/src/core/opencode/priced-usage.ts";
import * as progress from "../../plugins/opencode/src/core/opencode/progress.ts";
import { request } from "../../plugins/opencode/src/core/opencode/request.ts";
import * as usage from "../../plugins/opencode/src/core/opencode/usage.ts";
import type { InboxJobRef } from "../../plugins/opencode/src/lib/inbox-state.ts";
import type { FormAnswer, InboxItem, InboxReply, PermissionDecision } from "../../plugins/opencode/src/lib/inbox.ts";
import type {
  AgentInfo, ConnectedClient, ConnectOptions, Endpoint, Listed, ListedModel, ModelInfo, ModelLister, ModelReference, SettledList,
} from "../../plugins/opencode/src/lib/opencode-server.ts";
import type { MeasuredProgress, ProgressOptions, SessionJob } from "../../plugins/opencode/src/lib/progress.ts";
import type { MessageClient } from "../../plugins/opencode/src/lib/session-changes.ts";
import type { MessagePager, Usage, UsageMessage } from "../../plugins/opencode/src/lib/usage.ts";

type Listing = Promise<ReadonlyArray<unknown> | null | undefined>;

export interface PendingInputSource {
  readonly listForms: (sessionId: string, signal?: AbortSignal) => Listing;
  readonly listPermissions: (sessionId: string, signal?: AbortSignal) => Listing;
}

export interface InboxReplier {
  readonly replyPermission: (
    sessionId: string, requestId: string, decision: PermissionDecision, message?: string, signal?: AbortSignal,
  ) => Promise<unknown>;
  readonly replyForm: (sessionId: string, formId: string, answer: FormAnswer, signal?: AbortSignal) => Promise<unknown>;
  readonly cancelForm: (sessionId: string, formId: string, message?: string, signal?: AbortSignal) => Promise<unknown>;
}

export interface JobLister {
  readonly listJobs: (sessionID: string) => Promise<unknown>;
}

export type ProgressClient = MessageClient & JobLister;

export interface UsageClient<M extends UsageMessage> extends MessagePager<M> {
  readonly listModels: () => Promise<{ readonly data: ReadonlyArray<unknown> }>;
}

export interface AgentLister {
  readonly listAgents: () => Promise<Listed<AgentInfo>>;
}

export interface SettleOptions<M> {
  readonly types?: ReadonlyArray<string> | undefined;
  readonly first?: ReadonlyArray<M> | undefined;
  readonly signal?: AbortSignal | undefined;
}

export const discoverServer = (): Promise<Endpoint | undefined> => runClientCall(discovery.discoverServer);
export const serverVersion = (options: { readonly anyVersion?: boolean } = {}): Promise<string | null> => runClientCall(discovery.serverVersion(options));
export const isServerRunning = (): Promise<boolean> => runClientCall(discovery.isServerRunning);
export const ensureServer = (): Promise<Endpoint> => runClientCall(discovery.ensureServer);
export const connect = (options: ConnectOptions = {}): Promise<ConnectedClient> => runClientCall(discovery.connect(options));

const readModels = <M extends ListedModel>(client: ModelLister<M>): models.ModelRead<M, OpenCodeError> =>
  (types) => request(() => client.listModels({ types }));

export const listModelsSettled = <M extends ListedModel = ModelInfo>(
  client: ModelLister<M>, { types, first, signal }: SettleOptions<M> = {},
): Promise<SettledList<M>> => runClientCall(models.listModelsSettled(readModels(client), { types, first }), signal);

export const validateModel = <M extends ListedModel>(client: ModelLister<M>, model: string, signal?: AbortSignal): Promise<boolean> => {
  const check = models.checkModelStrict(readModels(client), model).pipe(
    Effect.catchTag("OpenCodeError", (error) => (signal?.aborted ? Effect.fail(error) : Effect.succeed(false))),
  );
  return runClientCall(check, signal?.aborted ? undefined : signal);
};

export const validateAgent = (client: AgentLister, agent: string): Promise<void> =>
  runClientCall(models.validateAgent(request(() => client.listAgents()), agent));

export const sessionMessages = <M extends UsageMessage>(client: MessagePager<M>, sessionId: string, sinceMs = 0): Promise<M[]> =>
  runClientCall(usage.sessionMessages(usage.promiseMessages(client), sessionId, sinceMs));

export const usageForSession = <M extends UsageMessage>(client: MessagePager<M>, sessionId: string, sinceMs = 0): Promise<Usage> =>
  runClientCall(usage.usageForSession(usage.promiseMessages(client), sessionId, sinceMs));

const promiseJobs = (client: JobLister): progress.JobSource<OpenCodeError> => ({ listJobs: (sessionId) => request(() => client.listJobs(sessionId)) });

export const fetchBackgroundJobs = (client: JobLister, sessionId: string): Promise<BackgroundJob[] | null> =>
  runClientCall(progress.fetchBackgroundJobs(promiseJobs(client), sessionId));

export const collectProgress = (client: ProgressClient, sessionId: string, options: ProgressOptions = {}): Promise<MeasuredProgress> => {
  const { readMessages, ...rest } = options;
  const source = { ...promiseJobs(client), messages: usage.promiseMessages(client) };
  const read = readMessages && request(() => readMessages());
  return runClientCall(progress.collectProgress(source, sessionId, rest, read));
};

export const messageReader = (client: MessageClient, sessionId: string, sinceMs = 0): () => Promise<unknown[]> => {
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

export const sessionUsage = <M extends UsageMessage>(
  client: UsageClient<M>,
  sessionId: string,
  sinceMs: number,
  modelRef: string | ModelReference | null | undefined,
  messages: ReadonlyArray<UsageMessage> | null = null,
  directory: string = process.cwd(),
): Promise<Usage | null> =>
  Effect.runPromise(pricedUsage(
    { messages: usage.promiseMessages(client), listModels: request(() => client.listModels()) }, sessionId, sinceMs, modelRef, messages, directory,
  ).pipe(Effect.provide(Layer.mergeAll(SettingsLive, PriceCacheLive)), Effect.map(Option.getOrNull)));

export const refreshBackgroundJobs = (workspace: string, jobs: SessionJob[], options: { readonly persist?: boolean } = {}): Promise<void> =>
  toPromise(refreshJobsProgram(workspace, jobs, options).pipe(Effect.provide(Layer.mergeAll(OpenCodeLive, StateStoreWithLock))));

export const refreshInbox = (workspace: string, job: InboxJobRef | null | undefined): Promise<void> =>
  toPromise(refreshInboxProgram(workspace, job).pipe(Effect.provide(InboxWithDeps)));
