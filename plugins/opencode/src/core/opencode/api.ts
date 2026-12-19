// The OpenCode V2 calls as Effects. A request carries an AbortSignal that
// aborts when the effect is interrupted, and a time limit.

import { Effect } from "effect";
import { promptFiles } from "../../lib/attachments.ts";
import {
  allowedActions, extractResponseText, headlessPermissions, listData,
  type AgentInfo, type CreateSessionOptions, type Input, type MessageListInput, type ModelRef, type NativeClient, type PermissionRule,
  type PrepareOptions, type SessionInfo, type SessionMessage, type SessionResult,
} from "../../lib/opencode-server.ts";
import { isRecord } from "../../lib/json.ts";
import type { OpenCodeError, UsageError } from "../errors.ts";
import { parseModelRef } from "./models.ts";
import { request, within } from "./request.ts";
import { HEALTH_TIMEOUT_MS, INTERRUPT_TIMEOUT_MS, REQUEST_TIMEOUT_MS, RESULT_TIMEOUT_MS } from "./timing.ts";

export interface ApiOptions {
  /** The folder the requests are about; it is also the `location` of the calls. */
  readonly directory?: string | undefined;
}

/** What a prompt needs besides its session and text. */
export interface SendOptions extends PrepareOptions {
  readonly files?: ReadonlyArray<string> | undefined;
}

const field = (value: unknown, key: string): unknown => (isRecord(value) ? value[key] : undefined);

type RequestInit = { readonly signal: AbortSignal };

/** The calls of one OpenCode client as Effects; build it with `makeApi`. */
export const makeApi = (native: NativeClient, { directory }: ApiOptions = {}) => {
  const location = directory ? { directory } : undefined;
  const call = <A>(ms: number, run: (init: RequestInit) => Promise<A>): Effect.Effect<A, OpenCodeError> =>
    request((signal) => run({ signal })).pipe(within(ms));
  const plain = <A>(run: (init: RequestInit) => Promise<A>) => request((signal) => run({ signal }));
  const standard = <A>(run: (init: RequestInit) => Promise<A>) => call(REQUEST_TIMEOUT_MS, run);
  const short = <A>(ms: number, run: (init: RequestInit) => Promise<A>) => call(ms, run);

  const listAgents = standard((init) => native.agent.list({ location }, init));

  /** The model configured for an agent; none when the agent list cannot be read, so the server default applies. */
  const agentModel = (agent: string | null | undefined): Effect.Effect<ModelRef | undefined> =>
    agent
      ? listAgents.pipe(
        Effect.map((listed) => listData<AgentInfo>(listed).find((a) => a.id === agent)?.model ?? undefined),
        Effect.catch(() => Effect.succeed(undefined)),
      )
      : Effect.succeed(undefined);

  const getSession = (sessionID: string) => standard((init) => native.session.get({ sessionID }, init));
  const abortSession = (sessionID: string) =>
    short(INTERRUPT_TIMEOUT_MS, (init) => native.session.interrupt({ sessionID, resume: false }, init));
  // A cursor carries its page order; the server rejects a cursor with an order.
  const getMessagePage = (sessionID: string, options: Omit<MessageListInput, "sessionID"> = {}) =>
    standard((init) => native.message.list({ sessionID, ...(options.cursor ? {} : { order: "desc" as const }), ...options }, init));

  // Only an idle SESSION completes a job. A completed assistant tool-call
  // message is an intermediate step, not a terminal result in V2.
  const readSessionResult = (sessionID: string, startedAt = 0): Effect.Effect<SessionResult, OpenCodeError> =>
    Effect.all([
      plain((init) => native.session.get({ sessionID }, init)),
      plain((init) => native.session.active(init)),
      plain((init) => native.session.context({ sessionID }, init)),
      plain((init) => native.session.inbox.list({ sessionID }, init)),
    ], { concurrency: "unbounded" }).pipe(
      within(RESULT_TIMEOUT_MS),
      Effect.map(([session, active, messages, inbox]) => {
        const last = messages.findLast((m) => m.type === "assistant");
        const idle = session.time.idle || 0;
        const running = Boolean(field(active, sessionID)) || inbox.length > 0;
        const terminal = !running && idle > 0 && idle >= startedAt;
        const error = field(messages.findLast((m) => m.type === "idle"), "error") ?? field(last, "error");
        const message = field(error, "message");
        return {
          terminal, running, outcome: session.outcome, completed: idle, message: last,
          text: extractResponseText(last && "content" in last ? last : null), finish: field(last, "finish"),
          error: typeof message === "string" ? message : undefined,
          lastUpdatedAt: session.time.updated || 0,
        } satisfies SessionResult;
      }),
    );

  const prepareSession = (sessionID: string, options: PrepareOptions = {}): Effect.Effect<SessionInfo, OpenCodeError | UsageError> =>
    Effect.gen(function* () {
      const agent = options.agent;
      if (agent) yield* standard((init) => native.session.switchAgent({ sessionID, agent }, init));
      // Without an explicit --model, use the model configured for the agent
      // instead of letting the server fall back to its own default.
      const model = options.model ? yield* parseModelRef(options.model) : yield* agentModel(agent);
      if (model) yield* standard((init) => native.session.switchModel({ sessionID, model }, init));
      const session = yield* getSession(sessionID);
      const headless = headlessPermissions(!!options.readOnly || options.agent === "plan", allowedActions(options));
      yield* standard((init) => native.session.update({
        sessionID,
        permissions: [
          ...(session.permissions ?? []).filter((rule) =>
            !headless.some((restriction) => restriction.action === rule.action && restriction.resource === rule.resource)),
          ...headless,
        ],
      }, init));
      return session;
    });

  const sendPromptAsync = (sessionID: string, text: string, options: SendOptions = {}) =>
    Effect.gen(function* () {
      yield* prepareSession(sessionID, options);
      // Keep default steering delivery so the task is consumed alongside any
      // pending Plan reminder, rather than leaving only the reminder runnable.
      const files = options.files?.length ? { files: promptFiles([...options.files]) } : {};
      return yield* standard((init) => native.session.prompt({ sessionID, text, ...files }, init));
    });

  const createSession = ({ readOnly = false, allowShell = false, allowSubagent = false, allowQuestion = false, model, ...input }: CreateSessionOptions = {}) =>
    Effect.gen(function* () {
      const ref = model ? { model: yield* parseModelRef(model) } : {};
      return yield* standard((init) => native.session.create({
        ...input, location, ...ref,
        permissions: headlessPermissions(readOnly, allowedActions({ allowShell, allowSubagent, allowQuestion })),
      }, init));
    });

  return {
    health: short(HEALTH_TIMEOUT_MS, (init) => native.server.info(init)),
    createSession,
    getSession,
    setSessionPermissions: (sessionID: string, permissions: PermissionRule[]) =>
      standard((init) => native.session.update({ sessionID, permissions }, init)),
    abortSession,
    getSessionDiff: (sessionID: string, range: Omit<Input<NativeClient["session"]["diff"]>, "sessionID"> = {}) =>
      standard((init) => native.session.diff({ sessionID, ...range }, init)),
    getMessagePage,
    getMessages: (sessionID: string, options: Omit<MessageListInput, "sessionID"> = {}) =>
      Effect.map(getMessagePage(sessionID, options), (page) => page.data),
    // Closes the server's handles on a folder, so Windows lets it be deleted.
    releaseDirectory: (folder: string) =>
      short(INTERRUPT_TIMEOUT_MS, (init) => native.debug.location.evict({ location: { directory: folder } }, init)),
    listAgents,
    listProviders: standard((init) => native.provider.list({ location }, init)),
    listModels: ({ types }: { readonly types?: ReadonlyArray<string> | undefined } = {}) =>
      short(INTERRUPT_TIMEOUT_MS, (init) => native.model.list({ location, ...(types ? { types: [...types] } : {}) }, init)),
    defaultModel: short(INTERRUPT_TIMEOUT_MS, (init) => native.model.default({ location }, init)).pipe(Effect.map((answer) => answer.data)),
    vcsBase: standard((init) => native.vcs.base({ location }, init)).pipe(Effect.map((answer) => answer.data)),
    vcsStatus: standard((init) => native.vcs.status({ location }, init)).pipe(Effect.map((answer) => answer.data ?? [])),
    listJobs: (sessionID: string) =>
      short(INTERRUPT_TIMEOUT_MS, (init) => native.experimental.job.list({ sessionID, descendants: true }, init)),
    sessionStats: (input: Input<NativeClient["experimental"]["session"]["stats"]> = {}) =>
      standard((init) => native.experimental.session.stats(input, init)),
    listProjects: standard((init) => native.project.list({}, init)),
    listForms: (sessionID: string) => standard((init) => native.session.form.list({ sessionID }, init)),
    replyForm: (sessionID: string, formID: string, answer: Input<NativeClient["session"]["form"]["reply"]>["answer"]) =>
      standard((init) => native.session.form.reply({ sessionID, formID, answer }, init)),
    cancelForm: (sessionID: string, formID: string, message?: string) =>
      standard((init) => native.session.form.cancel({ sessionID, formID, message }, init)),
    listPermissions: (sessionID: string) => standard((init) => native.permission.list({ sessionID }, init)),
    replyPermission: (sessionID: string, requestID: string, decision: Input<NativeClient["permission"]["reply"]>["decision"], message?: string) =>
      standard((init) => native.permission.reply({ sessionID, requestID, decision, message }, init)),
    readSessionResult,
    prepareSession,
    sendPromptAsync,
  };
};

export type OpenCodeApi = ReturnType<typeof makeApi>;
export type { SessionMessage };
