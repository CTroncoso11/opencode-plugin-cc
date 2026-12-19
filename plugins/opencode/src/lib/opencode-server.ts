// OpenCode V2 transport. Service discovery owns startup and authentication;
// the released client owns endpoint names, envelopes and event decoding.

import { OpenCode, type OpenCodeClient } from "@opencode/client";
import { Service } from "@opencode/client/service";
import type { Effect } from "effect";
import { usageError } from "./errors.ts";
import type { CompanionFailure } from "../core/errors.ts";
import type { OpenCodeApi } from "../core/opencode/api.ts";

type Native = OpenCodeClient;
export type { Native as NativeClient };
export type Input<F> = F extends (input: infer I, ...rest: infer _R) => unknown ? I : never;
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

/** A client that may stream the server's events. */
export interface EventSource {
  readonly subscribeEvents?: (options: SubscribeInput) => AsyncIterable<{ readonly type: string }>;
}

export interface Endpoint {
  readonly url: string;
  readonly auth?: { readonly type: "basic"; readonly username: string; readonly password: string } | undefined;
}

/** The server the environment names (OPENCODE_SERVER_URL), read at call time. */
export function explicitEndpoint(): Endpoint | undefined {
  const url = process.env["OPENCODE_SERVER_URL"];
  if (!url) return undefined;
  const password = process.env["OPENCODE_SERVER_PASSWORD"];
  return {
    url,
    auth: password ? { type: "basic", username: process.env["OPENCODE_SERVER_USERNAME"] || "opencode", password } : undefined,
  };
}

export const isV2 = (version: string | null | undefined): boolean => typeof version === "string" && version.startsWith("2.");

export const endpointHeaders = (endpoint: Endpoint): Record<string, string> =>
  Service.headers(endpoint.auth ? { url: endpoint.url, auth: endpoint.auth } : { url: endpoint.url }) ?? {};

const facades = () => import("../core/opencode/facades.ts");

export const discoverServer = async (): Promise<Endpoint | undefined> => (await facades()).discoverServer();

/**
 * The version of the OpenCode server, whatever its major release, so a
 * server the plugin cannot use can still be reported. `anyVersion: false`
 * finds only V2 servers. Null when no server answers.
 */
export const serverVersion = async (options: { readonly anyVersion?: boolean } = {}): Promise<string | null> => (await facades()).serverVersion(options);

export const isServerRunning = async (): Promise<boolean> => (await facades()).isServerRunning();

export const ensureServer = async (): Promise<Endpoint> => (await facades()).ensureServer();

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

export type Listed<T> = ReadonlyArray<T> | { readonly data?: ReadonlyArray<T> | undefined } | null | undefined;

const isList = <T>(listed: Listed<T>): listed is ReadonlyArray<T> => Array.isArray(listed);

export const listData = <T>(listed: Listed<T>): ReadonlyArray<T> => (isList(listed) ? listed : listed?.data) ?? [];

export interface SettledList<T> {
  readonly data: ReadonlyArray<T>;
  /** False when the list never became stable. */
  readonly settled: boolean;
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
export async function listModelsSettled<M extends ListedModel = ModelInfo>(client: ModelLister<M>, options: SettleOptions<M> = {}): Promise<SettledList<M>> {
  return (await facades()).listModelsSettled(client, options);
}

/**
 * Check a model reference against the server's model list. A model that is
 * missing from the first answer is checked again once the list is complete.
 * Skipped (false) when the list cannot be read, so validation never blocks a
 * working setup. An aborted `signal` stops the check with its reason.
 */
export async function validateModel<M extends ListedModel>(client: ModelLister<M>, model: string, signal?: AbortSignal): Promise<boolean> {
  return (await facades()).validateModel(client, model, signal);
}

/**
 * Check an agent name against the server's agents. An agent missing from the
 * first answer is checked again once the list is complete. Skipped when the
 * list cannot be read, so validation never blocks a working setup.
 */
export async function validateAgent(client: AgentLister, agent: string): Promise<void> {
  return (await facades()).validateAgent(client, agent);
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

export function headlessPermissions(readOnly: boolean, allow: ReadonlyArray<string> = []): PermissionRule[] {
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

export function allowedActions(options: SessionAccess): string[] {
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
  /** Whether the session works, or has a prompt it did not start yet. */
  readonly running: boolean;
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

/** A header value must be ASCII: a folder with other characters travels percent-encoded, which the service decodes. */
export const directoryHeader = (directory: string): string => (/^[\x20-\x7e]*$/.test(directory) ? directory : encodeURIComponent(directory));

type ClientProgram<A> = Effect.Effect<A, CompanionFailure>;

/**
 * The promise client of one server and folder: each call runs the Effect
 * program of `core/opencode/api.ts`. `native` and `directory` let the Effect
 * side use the same connection. A call that takes a signal is interrupted by it.
 */
export function createClient(baseUrl: string, opts: ClientOptions = {}) {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.directory) headers["x-opencode-directory"] = directoryHeader(opts.directory);
  const native = OpenCode.make({ baseUrl, headers });
  const { directory } = opts;
  const run = <A>(use: (api: OpenCodeApi) => ClientProgram<A>, signal?: AbortSignal): Promise<A> =>
    facades().then((core) => core.runWith(native, directory, use, signal));
  const subscribeEvents = (options: SubscribeInput = {}) => native.event.subscribe(options);
  const waitFor = (sessionID: string, startedAt: number, options: WaitOptions): Promise<SessionMessage> =>
    facades().then((core) => core.runWith(native, directory, (api) => core.waitForSession(api, sessionID, startedAt, options, subscribeEvents), options.signal));

  return {
    baseUrl,
    native,
    directory,
    health: () => run((api) => api.health),
    createSession: (options: CreateSessionOptions = {}) => run((api) => api.createSession(options)),
    getSession: (sessionID: string) => run((api) => api.getSession(sessionID)),
    setSessionPermissions: (sessionID: string, permissions: PermissionRule[]) => run((api) => api.setSessionPermissions(sessionID, permissions)),
    abortSession: (sessionID: string) => run((api) => api.abortSession(sessionID)),
    getSessionDiff: (sessionID: string, range: Omit<Input<Native["session"]["diff"]>, "sessionID"> = {}) => run((api) => api.getSessionDiff(sessionID, range)),
    getMessagePage: (sessionID: string, options: Omit<MessageListInput, "sessionID"> = {}) => run((api) => api.getMessagePage(sessionID, options)),
    getMessages: (sessionID: string, options: Omit<MessageListInput, "sessionID"> = {}) => run((api) => api.getMessages(sessionID, options)),
    // Closes the server's handles on a folder, so Windows lets it be deleted.
    releaseDirectory: (folder: string) => run((api) => api.releaseDirectory(folder)),
    listAgents: () => run((api) => api.listAgents),
    listProviders: () => run((api) => api.listProviders),
    listModels: (input: { readonly types?: ReadonlyArray<string> | undefined } = {}) => run((api) => api.listModels(input)),
    defaultModel: () => run((api) => api.defaultModel),
    vcsBase: () => run((api) => api.vcsBase),
    vcsStatus: () => run((api) => api.vcsStatus),
    listJobs: (sessionID: string) => run((api) => api.listJobs(sessionID)),
    subscribeEvents,
    sessionStats: (input: Input<Native["experimental"]["session"]["stats"]> = {}) => run((api) => api.sessionStats(input)),
    listProjects: () => run((api) => api.listProjects),
    listForms: (sessionID: string, signal?: AbortSignal) => run((api) => api.listForms(sessionID), signal),
    replyForm: (sessionID: string, formID: string, answer: Input<Native["session"]["form"]["reply"]>["answer"], signal?: AbortSignal) =>
      run((api) => api.replyForm(sessionID, formID, answer), signal),
    cancelForm: (sessionID: string, formID: string, message?: string, signal?: AbortSignal) =>
      run((api) => api.cancelForm(sessionID, formID, message), signal),
    listPermissions: (sessionID: string, signal?: AbortSignal) => run((api) => api.listPermissions(sessionID), signal),
    replyPermission: (
      sessionID: string, requestID: string, decision: Input<Native["permission"]["reply"]>["decision"], message?: string, signal?: AbortSignal,
    ) => run((api) => api.replyPermission(sessionID, requestID, decision, message), signal),
    readSessionResult: (sessionID: string, startedAt = 0, signal?: AbortSignal) => run((api) => api.readSessionResult(sessionID, startedAt), signal),
    prepareSession: (sessionID: string, options: PrepareOptions = {}) => run((api) => api.prepareSession(sessionID, options)),
    sendPromptAsync: (sessionID: string, text: string, options: PromptOptions = {}) => run((api) => api.sendPromptAsync(sessionID, text, options)),
    waitForSession: waitFor,
    sendPrompt: (sessionID: string, text: string, options: PromptOptions = {}): Promise<SessionMessage> =>
      facades().then((core) => core.runWith(native, directory, (api) => core.sendPrompt(api, sessionID, text, options, subscribeEvents), options.signal)),
  };
}

export type CompanionClient = ReturnType<typeof createClient>;
export type ConnectedClient = CompanionClient & { readonly serverInfo: { readonly url: string } };

export interface ConnectOptions {
  /** false: only use a running service, never start one. */
  readonly start?: boolean | undefined;
  readonly cwd?: string | undefined;
}

export async function connect(opts: ConnectOptions = {}): Promise<ConnectedClient> {
  return (await facades()).connect(opts);
}
