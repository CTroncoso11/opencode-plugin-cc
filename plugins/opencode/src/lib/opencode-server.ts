// OpenCode V2 transport. Service discovery owns startup and authentication;
// the released client owns endpoint names, envelopes and event decoding.

import { OpenCode, type OpenCodeClient } from "@opencode/client";
import { Service } from "@opencode/client/service";
import { setTimeout as delay } from "node:timers/promises";
import { promptFiles } from "./attachments.ts";
import { watchSession } from "./session-events.ts";
import { usageError } from "./errors.ts";
import { isRecord } from "./json.ts";
import { opencodeServiceCommand } from "./process.ts";

const envMs = (name: string, fallback: number): number => Number(process.env[name]) || fallback;
const REQUEST_TIMEOUT_MS = envMs("OPENCODE_REQUEST_TIMEOUT_MS", 1_800_000);
const PROMPT_TIMEOUT_MS = envMs("OPENCODE_PROMPT_TIMEOUT_MS", 14_400_000);
const POLL_MS = envMs("OPENCODE_COMPLETION_POLL_MS", 5_000);

type Native = OpenCodeClient;
type Input<F> = F extends (input: infer I, ...rest: infer _R) => unknown ? I : never;
type Output<F> = F extends (...args: infer _A) => Promise<infer O> ? O : never;

export type SessionInfo = Output<Native["session"]["get"]>;
export type SessionMessage = Output<Native["session"]["context"]>[number];
export type MessagePage = Output<Native["message"]["list"]>;
export type MessageListInput = Input<Native["message"]["list"]>;
export type AgentInfo = Output<Native["agent"]["list"]> extends infer L ? (L extends { data: ReadonlyArray<infer A> } ? A : L extends ReadonlyArray<infer A> ? A : never) : never;
export type ModelInfo = Output<Native["model"]["list"]> extends { data: ReadonlyArray<infer M> } ? M : never;
export type PermissionRule = NonNullable<Input<Native["session"]["update"]>["permissions"]>[number];
export type ModelRef = NonNullable<Input<Native["session"]["switchModel"]>["model"]>;
export type SubscribeInput = Input<Native["event"]["subscribe"]>;

/** What watchSession needs: the server's event stream. */
export interface EventSource {
  readonly subscribeEvents?: (options: SubscribeInput) => AsyncIterable<{ readonly type: string }>;
}

export interface Endpoint {
  readonly url: string;
  readonly auth?: { readonly type: "basic"; readonly username: string; readonly password: string } | undefined;
}

function explicitEndpoint(): Endpoint | undefined {
  const url = process.env["OPENCODE_SERVER_URL"];
  if (!url) return undefined;
  const password = process.env["OPENCODE_SERVER_PASSWORD"];
  return {
    url,
    auth: password ? { type: "basic", username: process.env["OPENCODE_SERVER_USERNAME"] || "opencode", password } : undefined,
  };
}

const isV2 = (version: string | null | undefined): boolean => typeof version === "string" && version.startsWith("2.");

export const endpointHeaders = (endpoint: Endpoint): Record<string, string> =>
  Service.headers(endpoint.auth ? { url: endpoint.url, auth: endpoint.auth } : { url: endpoint.url }) ?? {};

export async function discoverServer(): Promise<Endpoint | undefined> {
  return explicitEndpoint() ?? await Service.discover({ version: isV2 });
}

/**
 * The version of the OpenCode server, whatever its major release, so a
 * server the plugin cannot use can still be reported. `anyVersion: false`
 * finds only V2 servers. Null when no server answers.
 */
export async function serverVersion({ anyVersion = true }: { readonly anyVersion?: boolean } = {}): Promise<string | null> {
  try {
    const endpoint = explicitEndpoint() ?? await Service.discover({ version: anyVersion ? () => true : isV2 });
    if (!endpoint) return null;
    return (await createClient(endpoint.url, { headers: endpointHeaders(endpoint) }).health()).version ?? null;
  } catch {
    return null;
  }
}

export async function isServerRunning(): Promise<boolean> {
  const version = await serverVersion({ anyVersion: false });
  return !!version && isV2(version);
}

export async function ensureServer(): Promise<Endpoint> {
  const command = opencodeServiceCommand();
  const endpoint = explicitEndpoint() ?? await Service.ensure({ version: isV2, ...(command ? { command } : {}) });
  const info = await createClient(endpoint.url, { headers: endpointHeaders(endpoint) }).health();
  if (!isV2(info.version)) {
    throw new Error(`OpenCode V2 is required (server reports ${info.version ?? "no version"}).`);
  }
  return endpoint;
}

/** Parse "provider/model" or "provider/model#variant". */
export function parseModel(model: string): ModelRef;
export function parseModel<T>(model: T): T;
export function parseModel(model: unknown): unknown {
  if (typeof model !== "string") return model;
  const slash = model.indexOf("/");
  const [id, variant] = model.slice(slash + 1).split("#");
  if (slash < 1 || !id) {
    throw usageError(`Invalid model "${model}". Use provider/model or provider/model#variant.`);
  }
  return { providerID: model.slice(0, slash), id, ...(variant ? { variant } : {}) };
}

export interface ModelReference {
  readonly providerID?: string | null | undefined;
  readonly id?: string | null | undefined;
  readonly variant?: string | null | undefined;
}

/**
 * Format a V2 model reference as "provider/model#variant". The server's
 * implicit "default" variant is left out: it cannot be passed back as --model.
 */
export function formatModel(ref: ModelReference | null | undefined): string | null {
  if (!ref?.providerID || !ref.id) return null;
  const variant = ref.variant && ref.variant !== "default" ? `#${ref.variant}` : "";
  return `${ref.providerID}/${ref.id}${variant}`;
}

/** Every model type the server can list; without `types` it lists chat models only. */
export const MODEL_TYPES = ["chat", "decision", "image", "video", "realtime", "embedding", "transcription", "speech"];

const LIST_TRIES = 12;
const LIST_INTERVAL_MS = 250;

type Listed<T> = ReadonlyArray<T> | { readonly data?: ReadonlyArray<T> | undefined } | null | undefined;

const isList = <T>(listed: Listed<T>): listed is ReadonlyArray<T> => Array.isArray(listed);

const listData = <T>(listed: Listed<T>): ReadonlyArray<T> => (isList(listed) ? listed : listed?.data) ?? [];

export interface SettledList<T> {
  readonly data: ReadonlyArray<T>;
  /** False when the list never became stable. */
  readonly settled: boolean;
}

/**
 * Read a server list (models, agents) until it stops changing. In a
 * workspace the server has not loaded yet, the first answers are empty or
 * partial. `first` is a list already read; `signal` stops the reads.
 */
async function listSettled<T>(read: () => Promise<Listed<T>>, first: ReadonlyArray<T> | null = null, signal?: AbortSignal): Promise<SettledList<T>> {
  let previous = first;
  for (let i = 0; i < LIST_TRIES; i++) {
    signal?.throwIfAborted();
    if (previous) await delay(LIST_INTERVAL_MS, undefined, { signal });
    const data = listData(await read());
    if (previous && data.length > 0 && data.length === previous.length) return { data, settled: true };
    previous = data;
  }
  return { data: previous ?? [], settled: false };
}

/** The fields of a listed model that the model checks read. */
export interface ListedModel {
  readonly providerID: string;
  readonly id: string;
  readonly modelID?: string | undefined;
  readonly variants?: ReadonlyArray<{ readonly id: string }> | undefined;
}

export interface ModelLister<M extends ListedModel = ModelInfo> {
  readonly listModels: (input?: { readonly types?: ReadonlyArray<string> | undefined }) => Promise<Listed<M>>;
}

export interface AgentLister {
  readonly listAgents: () => Promise<Listed<AgentInfo>>;
}

export interface SettleOptions<M> {
  readonly types?: ReadonlyArray<string> | undefined;
  /** A list already read. */
  readonly first?: ReadonlyArray<M> | undefined;
  /** Stops the reads when it aborts. */
  readonly signal?: AbortSignal | undefined;
}

/** The server's model list once it stops changing. */
export function listModelsSettled<M extends ListedModel = ModelInfo>(
  client: ModelLister<M>,
  { types, first, signal }: SettleOptions<M> = {},
): Promise<SettledList<M>> {
  return listSettled(() => client.listModels({ types }), first ?? null, signal);
}

/**
 * Check a model reference against the server's model list. A model that is
 * missing from the first answer is checked again once the list is complete.
 * Skipped (false) when the list cannot be read, so validation never blocks a
 * working setup. An aborted `signal` stops the check with its reason.
 */
export async function validateModel<M extends ListedModel>(client: ModelLister<M>, model: string, signal?: AbortSignal): Promise<boolean> {
  const ref = parseModel(model);
  const find = (models: ReadonlyArray<M>) =>
    models.find((m) => m.providerID === ref.providerID && (m.id === ref.id || m.modelID === ref.id));
  let models: ReadonlyArray<M>;
  try {
    models = listData(await client.listModels());
    if (!find(models)) models = (await listModelsSettled(client, { first: models, signal })).data;
  } catch (error) {
    if (signal?.aborted) throw error;
    return false;
  }
  if (models.length === 0) return false;
  const match = find(models);
  if (!match) {
    const providers = [...new Set(models.map((m) => m.providerID))].sort();
    const hint = providers.includes(ref.providerID)
      ? `Provider "${ref.providerID}" has no model "${ref.id}". Run "opencode models" to list model ids.`
      : `Unknown provider "${ref.providerID}". Configured providers: ${providers.join(", ")}.`;
    throw usageError(`Unknown model "${model}". ${hint}`);
  }
  const variants = (match.variants ?? []).map((v) => v.id);
  if (ref.variant && variants.length > 0 && !variants.includes(ref.variant)) {
    throw usageError(`Model "${ref.providerID}/${ref.id}" has no variant "${ref.variant}". Variants: ${variants.join(", ")}.`);
  }
  return true;
}

/**
 * Check an agent name against the server's agents. An agent missing from the
 * first answer is checked again once the list is complete. Skipped when the
 * list cannot be read, so validation never blocks a working setup.
 */
export async function validateAgent(client: AgentLister, agent: string): Promise<void> {
  const known = (list: ReadonlyArray<AgentInfo>) => list.some((a) => a.id === agent);
  let agents: ReadonlyArray<AgentInfo>;
  try {
    agents = listData(await client.listAgents());
    if (!known(agents)) agents = (await listSettled(() => client.listAgents(), agents)).data;
  } catch {
    return;
  }
  if (agents.length === 0 || known(agents)) return;
  const usable = agents.filter((a) => !a.hidden && a.mode !== "subagent").map((a) => a.id).sort();
  throw usageError(`Unknown agent "${agent}". Agents: ${usable.join(", ")}.`);
}

export interface TextContent {
  readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }> | undefined;
}

export function extractResponseText(message: string | TextContent | null | undefined): string {
  if (typeof message === "string") return message;
  return (message?.content ?? [])
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n");
}

/** Actions a read-only session denies on every resource. */
export const READ_ONLY_ACTIONS: ReadonlyArray<string> = Object.freeze(["edit", "shell", "subagent"]);

function headlessPermissions(readOnly: boolean, allow: ReadonlyArray<string> = []): PermissionRule[] {
  const rules: PermissionRule[] = [{ action: "question", resource: "*", effect: allow.includes("question") ? "allow" : "deny" }];
  if (readOnly) {
    // A plan agent denies edits, but its shell permission can still mutate the
    // tree. Task sessions deny shell and subagents too. Review sessions opt
    // back in: OpenCode's built-in /review runs git and may call Explore.
    for (const action of READ_ONLY_ACTIONS) {
      if (!allow.includes(action)) rules.push({ action, resource: "*", effect: "deny" });
    }
  }
  return rules;
}

export interface SessionAccess {
  readonly readOnly?: boolean | undefined;
  readonly allowShell?: boolean | undefined;
  readonly allowSubagent?: boolean | undefined;
  readonly allowQuestion?: boolean | undefined;
}

function allowedActions(options: SessionAccess): string[] {
  return [
    ...(options.allowShell ? ["shell"] : []),
    ...(options.allowSubagent ? ["subagent"] : []),
    ...(options.allowQuestion ? ["question"] : []),
  ];
}

export type CreateSessionOptions = Omit<NonNullable<Input<Native["session"]["create"]>>, "location" | "model" | "permissions"> & SessionAccess & {
  readonly model?: string | undefined;
};

export interface PrepareOptions extends SessionAccess {
  readonly agent?: string | null | undefined;
  readonly model?: string | null | undefined;
}

export interface WaitOptions {
  /** Stops the wait early. */
  readonly signal?: AbortSignal | undefined;
  /** Sees every non-terminal poll. */
  readonly onProgress?: ((result: SessionResult) => unknown) | undefined;
  /** Replaces the default completion timeout. */
  readonly timeoutMs?: number | undefined;
  /** Wait on a pending permission request instead of failing the run. */
  readonly relayInput?: boolean | undefined;
}

export interface PromptOptions extends PrepareOptions, WaitOptions {
  readonly files?: ReadonlyArray<string> | undefined;
}

/** One read of a session's completion state. */
export interface SessionResult {
  readonly terminal: boolean;
  readonly outcome: SessionInfo["outcome"];
  readonly completed: number;
  readonly message: SessionMessage | undefined;
  readonly text: string;
  readonly finish: unknown;
  readonly error: string | undefined;
  readonly lastUpdatedAt: number;
}

interface ClientOptions {
  readonly headers?: Record<string, string> | undefined;
  readonly directory?: string | undefined;
}

const field = (value: unknown, key: string): unknown => (isRecord(value) ? value[key] : undefined);

/** A header value must be ASCII: a folder with other characters travels percent-encoded, which the service decodes. */
export const directoryHeader = (directory: string): string => (/^[\x20-\x7e]*$/.test(directory) ? directory : encodeURIComponent(directory));

export function createClient(baseUrl: string, opts: ClientOptions = {}) {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.directory) headers["x-opencode-directory"] = directoryHeader(opts.directory);
  const native = OpenCode.make({ baseUrl, headers });
  const requestOptions = (signal?: AbortSignal, timeoutMs = REQUEST_TIMEOUT_MS) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    return { signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
  };
  const location = opts.directory ? { directory: opts.directory } : undefined;

  const listAgents = () => native.agent.list({ location }, requestOptions());

  const agentModel = async (agent: string | null | undefined): Promise<ModelRef | undefined> => {
    if (!agent) return undefined;
    try {
      return listData<AgentInfo>(await listAgents()).find((a) => a.id === agent)?.model ?? undefined;
    } catch {
      return undefined; // fall back to the server default
    }
  };

  const getSession = (sessionID: string) => native.session.get({ sessionID }, requestOptions());
  const abortSession = (sessionID: string) => native.session.interrupt({ sessionID, resume: false }, { signal: AbortSignal.timeout(10_000) });
  // A cursor carries its page order; the server rejects a cursor with an order.
  const getMessagePage = (sessionID: string, options: Omit<MessageListInput, "sessionID"> = {}) => native.message.list({
    sessionID, ...(options.cursor ? {} : { order: "desc" as const }), ...options,
  }, requestOptions());

  // Only an idle SESSION completes a job. A completed assistant tool-call
  // message is an intermediate step, not a terminal result in V2.
  const readSessionResult = async (sessionID: string, startedAt = 0, signal?: AbortSignal): Promise<SessionResult> => {
    const request = requestOptions(signal, 10_000);
    const [session, active, messages, inbox] = await Promise.all([
      native.session.get({ sessionID }, request), native.session.active(request),
      native.session.context({ sessionID }, request),
      native.session.inbox.list({ sessionID }, request),
    ]);
    const last = messages.findLast((m) => m.type === "assistant");
    const idle = session.time.idle || 0;
    const terminal = !field(active, sessionID) && inbox.length === 0 && idle > 0 && idle >= startedAt;
    const error = field(messages.findLast((m) => m.type === "idle"), "error") ?? field(last, "error");
    const message = field(error, "message");
    return {
      terminal, outcome: session.outcome, completed: idle, message: last,
      text: extractResponseText(last && "content" in last ? last : null), finish: field(last, "finish"),
      error: typeof message === "string" ? message : undefined,
      lastUpdatedAt: session.time.updated || 0,
    };
  };

  const prepareSession = async (sessionID: string, options: PrepareOptions = {}): Promise<SessionInfo> => {
    if (options.agent) await native.session.switchAgent({ sessionID, agent: options.agent }, requestOptions());
    // Without an explicit --model, use the model configured for the agent
    // instead of letting the server fall back to its own default.
    const model = options.model ? parseModel(options.model) : await agentModel(options.agent);
    if (model) await native.session.switchModel({ sessionID, model }, requestOptions());
    const session = await getSession(sessionID);
    const headless = headlessPermissions(!!options.readOnly || options.agent === "plan", allowedActions(options));
    await native.session.update({
      sessionID,
      permissions: [
        ...(session.permissions ?? []).filter((rule) =>
          !headless.some((restriction) => restriction.action === rule.action && restriction.resource === rule.resource)),
        ...headless,
      ],
    }, requestOptions());
    return session;
  };

  const sendPromptAsync = async (sessionID: string, text: string, options: PromptOptions = {}) => {
    await prepareSession(sessionID, options);
    // Keep default steering delivery so the task is consumed alongside any
    // pending Plan reminder, rather than leaving only the reminder runnable.
    const files = options.files?.length ? { files: promptFiles([...options.files]) } : {};
    return native.session.prompt({ sessionID, text, ...files }, requestOptions());
  };

  // `signal` stops the wait early; `onProgress` sees every non-terminal poll;
  // `timeoutMs` replaces the default completion timeout. Session events wake
  // the loop at once; polling stays as the fallback. With `relayInput` a
  // pending permission request waits for an answer instead of failing the run.
  const waitForSession = async (sessionID: string, startedAt: number, { signal: stop, onProgress, timeoutMs, relayInput = false }: WaitOptions = {}): Promise<SessionMessage> => {
    const timeout = AbortSignal.timeout(timeoutMs || PROMPT_TIMEOUT_MS);
    const signal = stop ? AbortSignal.any([timeout, stop]) : timeout;
    const events = watchSession(client, sessionID, { signal });
    try {
      while (true) {
        signal.throwIfAborted();
        const result = await readSessionResult(sessionID, startedAt, signal);
        if (result.terminal) {
          if (result.outcome !== "succeeded" || !result.message) {
            throw new Error(result.error || `OpenCode session ${result.outcome || "ended without a response"}.`);
          }
          return result.message;
        }
        if (onProgress) await onProgress(result);
        const pending = relayInput ? [] : await native.permission.list({ sessionID }, { signal });
        const first = pending[0];
        if (first) {
          throw new Error(`OpenCode needs permission for ${first.action}: ${first.resources.join(", ")}. Configure a narrow allow rule and retry, or run the task with --background (without --unattended) to answer it with the answer subcommand; no global permissions were changed.`);
        }
        await events.next(POLL_MS, signal);
      }
    } catch (error) {
      await abortSession(sessionID).catch(() => {});
      throw stop?.aborted ? stop.reason : error;
    } finally {
      events.close();
    }
  };

  const client = {
    baseUrl,
    health: () => native.server.info({ signal: AbortSignal.timeout(3_000) }),
    createSession: ({ readOnly = false, allowShell = false, allowSubagent = false, allowQuestion = false, model, ...input }: CreateSessionOptions = {}) => native.session.create({
      ...input, location, ...(model ? { model: parseModel(model) } : {}),
      permissions: headlessPermissions(readOnly, allowedActions({ allowShell, allowSubagent, allowQuestion })),
    }, requestOptions()),
    getSession,
    setSessionPermissions: (sessionID: string, permissions: PermissionRule[]) => native.session.update({ sessionID, permissions }, requestOptions()),
    abortSession,
    getSessionDiff: (sessionID: string, range: Omit<Input<Native["session"]["diff"]>, "sessionID"> = {}) => native.session.diff({ sessionID, ...range }, requestOptions()),
    getMessagePage,
    getMessages: async (sessionID: string, options: Omit<MessageListInput, "sessionID"> = {}) => (await getMessagePage(sessionID, options)).data,
    // Closes the server's handles on a folder, so Windows lets it be deleted.
    releaseDirectory: (directory: string) => native.debug.location.evict({ location: { directory } }, { signal: AbortSignal.timeout(10_000) }),
    listAgents,
    listProviders: () => native.provider.list({ location }, requestOptions()),
    listModels: ({ types }: { readonly types?: ReadonlyArray<string> | undefined } = {}) =>
      native.model.list({ location, ...(types ? { types: [...types] } : {}) }, { signal: AbortSignal.timeout(10_000) }),
    defaultModel: async () => (await native.model.default({ location }, { signal: AbortSignal.timeout(10_000) })).data,
    vcsBase: async () => (await native.vcs.base({ location }, requestOptions())).data,
    vcsStatus: async () => (await native.vcs.status({ location }, requestOptions())).data ?? [],
    listJobs: (sessionID: string) => native.experimental.job.list({ sessionID, descendants: true }, { signal: AbortSignal.timeout(10_000) }),
    subscribeEvents: (options: Input<Native["event"]["subscribe"]> = {}) => native.event.subscribe(options),
    sessionStats: (input: Input<Native["experimental"]["session"]["stats"]> = {}) => native.experimental.session.stats(input, requestOptions()),
    listProjects: () => native.project.list({}, requestOptions()),
    listForms: (sessionID: string, signal?: AbortSignal) => native.session.form.list({ sessionID }, requestOptions(signal)),
    replyForm: (sessionID: string, formID: string, answer: Input<Native["session"]["form"]["reply"]>["answer"], signal?: AbortSignal) =>
      native.session.form.reply({ sessionID, formID, answer }, requestOptions(signal)),
    cancelForm: (sessionID: string, formID: string, message?: string, signal?: AbortSignal) =>
      native.session.form.cancel({ sessionID, formID, message }, requestOptions(signal)),
    listPermissions: (sessionID: string, signal?: AbortSignal) => native.permission.list({ sessionID }, requestOptions(signal)),
    replyPermission: (
      sessionID: string, requestID: string, decision: Input<Native["permission"]["reply"]>["decision"], message?: string, signal?: AbortSignal,
    ) => native.permission.reply({ sessionID, requestID, decision, message }, requestOptions(signal)),
    readSessionResult,
    prepareSession,
    sendPromptAsync,

    // session.command returns 204. The built-in command admits its own prompt
    // before that response, so completion is the next idle timestamp after the
    // session's pre-command clock.
    sendCommand: async (sessionID: string, name: string, text = "", options: PromptOptions = {}) => {
      const before = await prepareSession(sessionID, options);
      const startedAt = Math.max(before.time.idle || 0, before.time.updated || 0) + 1;
      await native.session.command({ sessionID, name, text }, requestOptions());
      return waitForSession(sessionID, startedAt, options);
    },
    waitForSession,
    sendPrompt: async (sessionID: string, text: string, options: PromptOptions = {}) => {
      const admitted = await sendPromptAsync(sessionID, text, options);
      return waitForSession(sessionID, admitted.time.created, options);
    },
  };
  return client;
}

export type CompanionClient = ReturnType<typeof createClient>;
export type ConnectedClient = CompanionClient & { readonly serverInfo: { readonly url: string } };

export interface ConnectOptions {
  /** false: only use a running service, never start one. */
  readonly start?: boolean | undefined;
  readonly cwd?: string | undefined;
}

export async function connect(opts: ConnectOptions = {}): Promise<ConnectedClient> {
  const endpoint = opts.start === false ? await discoverServer() : await ensureServer();
  if (!endpoint) throw new Error("OpenCode V2 service is not running. Start OpenCode or run opencode service start.");
  const client = createClient(endpoint.url, { directory: opts.cwd, headers: endpointHeaders(endpoint) });
  return { ...client, serverInfo: { url: endpoint.url } };
}
