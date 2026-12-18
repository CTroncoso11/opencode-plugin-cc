// OpenCode V2 transport. Service discovery owns startup and authentication;
// the released client owns endpoint names, envelopes and event decoding.
import { OpenCode } from "@opencode/client";
import { Service } from "@opencode/client/service";
import { setTimeout as delay } from "node:timers/promises";
import { usageError } from "./errors.mjs";
import { opencodeServiceCommand } from "./process.mjs";
import { watchSession } from "./session-events.mjs";
import { promptFiles } from "./attachments.mjs";

const REQUEST_TIMEOUT_MS = Number(process.env.OPENCODE_REQUEST_TIMEOUT_MS) || 1_800_000;
const PROMPT_TIMEOUT_MS = Number(process.env.OPENCODE_PROMPT_TIMEOUT_MS) || 14_400_000;
const POLL_MS = Number(process.env.OPENCODE_COMPLETION_POLL_MS) || 5_000;

function explicitEndpoint() {
  const url = process.env.OPENCODE_SERVER_URL;
  if (!url) return undefined;
  const password = process.env.OPENCODE_SERVER_PASSWORD;
  return {
    url,
    auth: password ? { type: "basic", username: process.env.OPENCODE_SERVER_USERNAME || "opencode", password } : undefined,
  };
}

const isV2 = (version) => version.startsWith("2.");

export async function discoverServer() {
  return explicitEndpoint() ?? await Service.discover({ version: isV2 });
}

/**
 * The version of the OpenCode server, whatever its major release, so a
 * server the plugin cannot use can still be reported.
 * @param {{ anyVersion?: boolean }} [options] - false finds only V2 servers
 * @returns {Promise<string|null>} null when no server answers
 */
export async function serverVersion({ anyVersion = true } = {}) {
  try {
    const endpoint = explicitEndpoint() ?? await Service.discover({ version: anyVersion ? () => true : isV2 });
    if (!endpoint) return null;
    return (await createClient(endpoint.url, { headers: Service.headers(endpoint) }).health()).version ?? null;
  } catch {
    return null;
  }
}

export async function isServerRunning() {
  const version = await serverVersion({ anyVersion: false });
  return !!version && isV2(version);
}

export async function ensureServer() {
  const endpoint = explicitEndpoint() ?? await Service.ensure({
    version: isV2,
    command: opencodeServiceCommand(),
  });
  const info = await createClient(endpoint.url, { headers: Service.headers(endpoint) }).health();
  if (!isV2(info.version)) {
    throw new Error(`OpenCode V2 is required (server reports ${info.version}).`);
  }
  return endpoint;
}

/**
 * Parse "provider/model" or "provider/model#variant".
 * @param {string|object|undefined} model
 */
export function parseModel(model) {
  if (typeof model !== "string") return model;
  const slash = model.indexOf("/");
  const [id, variant] = model.slice(slash + 1).split("#");
  if (slash < 1 || !id) {
    throw usageError(`Invalid model "${model}". Use provider/model or provider/model#variant.`);
  }
  return { providerID: model.slice(0, slash), id, ...(variant ? { variant } : {}) };
}

/**
 * Format a V2 model reference as "provider/model#variant". The server's
 * implicit "default" variant is left out: it cannot be passed back as --model.
 * @param {{ providerID?: string, id?: string, variant?: string }|undefined|null} ref
 * @returns {string|null}
 */
export function formatModel(ref) {
  if (!ref?.providerID || !ref?.id) return null;
  const variant = ref.variant && ref.variant !== "default" ? `#${ref.variant}` : "";
  return `${ref.providerID}/${ref.id}${variant}`;
}

/** Every model type the server can list; without `types` it lists chat models only. */
export const MODEL_TYPES = ["chat", "decision", "image", "video", "realtime", "embedding", "transcription", "speech"];

const LIST_TRIES = 12;
const LIST_INTERVAL_MS = 250;

const listData = (listed) => (Array.isArray(listed) ? listed : listed?.data) ?? [];

/**
 * Read a server list (models, agents) until it stops changing. In a
 * workspace the server has not loaded yet, the first answers are empty or
 * partial.
 * @param {() => Promise<{ data?: object[] }|object[]>} read
 * @param {object[]|null} [first] - a list already read
 * @returns {Promise<{ data: object[], settled: boolean }>} `settled` is false when the list never became stable
 */
async function listSettled(read, first = null) {
  let previous = first;
  for (let i = 0; i < LIST_TRIES; i++) {
    if (previous) await delay(LIST_INTERVAL_MS);
    const data = listData(await read());
    if (previous && data.length > 0 && data.length === previous.length) return { data, settled: true };
    previous = data;
  }
  return { data: previous ?? [], settled: false };
}

/**
 * The server's model list once it stops changing. In a workspace the server
 * has not loaded yet, the first answers list no models or only some providers.
 * @param {{ listModels: (input?: { types?: string[] }) => Promise<{ data?: object[] }> }} client
 * @param {{ types?: string[], first?: object[] }} [options] - `first`: a list already read
 * @returns {Promise<{ data: object[], settled: boolean }>} `settled` is false when the list never became stable
 */
export function listModelsSettled(client, { types, first } = {}) {
  return listSettled(() => client.listModels({ types }), first);
}

/**
 * Check a model reference against the server's model list. A model that is
 * missing from the first answer is checked again once the list is complete.
 * Skipped when the list cannot be read, so validation never blocks a working setup.
 * @param {{ listModels: (input?: { types?: string[] }) => Promise<{ data?: object[] }> }} client
 * @param {string} model
 * @returns {Promise<boolean>} false when the list could not be read and the model was not checked
 */
export async function validateModel(client, model) {
  const ref = parseModel(model);
  const find = (models) => models.find((m) => m.providerID === ref.providerID && (m.id === ref.id || m.modelID === ref.id));
  let models;
  try {
    models = (await client.listModels()).data ?? [];
    if (!find(models)) models = (await listModelsSettled(client, { first: models })).data;
  } catch {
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
 * @param {{ listAgents: () => Promise<{ data?: object[] }|object[]> }} client
 * @param {string} agent
 */
export async function validateAgent(client, agent) {
  const known = (list) => list.some((a) => a.id === agent);
  let agents;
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

export function extractResponseText(message) {
  if (typeof message === "string") return message;
  return (message?.content ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

/** Actions a read-only session denies on every resource. */
export const READ_ONLY_ACTIONS = Object.freeze(["edit", "shell", "subagent"]);

function headlessPermissions(readOnly, allow = []) {
  const rules = [{ action: "question", resource: "*", effect: allow.includes("question") ? "allow" : "deny" }];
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

function allowedActions(options) {
  return [
    ...(options.allowShell ? ["shell"] : []),
    ...(options.allowSubagent ? ["subagent"] : []),
    ...(options.allowQuestion ? ["question"] : []),
  ];
}

export function createClient(baseUrl, opts = {}) {
  const headers = { ...opts.headers };
  if (opts.directory) headers["x-opencode-directory"] = opts.directory;
  const native = OpenCode.make({ baseUrl, headers });
  const requestOptions = () => ({ signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  const location = opts.directory ? { directory: opts.directory } : undefined;

  const agentModel = async (agent) => {
    if (!agent) return undefined;
    try {
      return listData(await client.listAgents()).find((a) => a.id === agent)?.model;
    } catch {
      return undefined; // fall back to the server default
    }
  };

  const client = {
    baseUrl,
    health: () => native.server.info({ signal: AbortSignal.timeout(3_000) }),
    createSession: ({ readOnly = false, allowShell = false, allowSubagent = false, model, ...input } = {}) => native.session.create({
      ...input, location, model: parseModel(model),
      permissions: headlessPermissions(readOnly, allowedActions({ allowShell, allowSubagent })),
    }, requestOptions()),
    getSession: (sessionID) => native.session.get({ sessionID }, requestOptions()),
    setSessionPermissions: (sessionID, permissions) => native.session.update({ sessionID, permissions }, requestOptions()),
    abortSession: (sessionID) => native.session.interrupt({ sessionID, resume: false }, { signal: AbortSignal.timeout(10_000) }),
    getSessionDiff: (sessionID, range = {}) => native.session.diff({ sessionID, ...range }, requestOptions()),
    // A cursor carries its page order; the server rejects a cursor with an order.
    getMessagePage: (sessionID, options = {}) => native.message.list({
      sessionID, ...(options.cursor ? {} : { order: "desc" }), ...options,
    }, requestOptions()),
    getMessages: async (sessionID, options = {}) => (await client.getMessagePage(sessionID, options)).data,
    // Closes the server's handles on a folder, so Windows lets it be deleted.
    releaseDirectory: (directory) => native.debug.location.evict({ location: { directory } }, { signal: AbortSignal.timeout(10_000) }),
    listAgents: () => native.agent.list({ location }, requestOptions()),
    listProviders: () => native.provider.list({ location }, requestOptions()),
    listModels: ({ types } = {}) => native.model.list({ location, ...(types ? { types } : {}) }, { signal: AbortSignal.timeout(10_000) }),
    defaultModel: async () => (await native.model.default({ location }, { signal: AbortSignal.timeout(10_000) })).data,
    vcsBase: async () => (await native.vcs.base({ location }, requestOptions())).data,
    vcsStatus: async () => (await native.vcs.status({ location }, requestOptions())).data ?? [],
    listJobs: (sessionID) => native.experimental.job.list({ sessionID, descendants: true }, { signal: AbortSignal.timeout(10_000) }),
    subscribeEvents: (options = {}) => native.event.subscribe(options),
    sessionStats: (input = {}) => native.experimental.session.stats(input, requestOptions()),
    listProjects: () => native.project.list({}, requestOptions()),
    listForms: (sessionID) => native.session.form.list({ sessionID }, requestOptions()),
    replyForm: (sessionID, formID, answer) => native.session.form.reply({ sessionID, formID, answer }, requestOptions()),
    cancelForm: (sessionID, formID, message) => native.session.form.cancel({ sessionID, formID, message }, requestOptions()),
    listPermissions: (sessionID) => native.permission.list({ sessionID }, requestOptions()),
    replyPermission: (sessionID, requestID, decision, message) => native.permission.reply({ sessionID, requestID, decision, message }, requestOptions()),

    // Only an idle SESSION completes a job. A completed assistant tool-call
    // message is an intermediate step, not a terminal result in V2.
    readSessionResult: async (sessionID, startedAt = 0, signal) => {
      const timeout = AbortSignal.timeout(10_000);
      const request = { signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
      const [session, active, messages, inbox] = await Promise.all([
        native.session.get({ sessionID }, request), native.session.active(request),
        native.session.context({ sessionID }, request),
        native.session.inbox.list({ sessionID }, request),
      ]);
      const last = messages.findLast((m) => m.type === "assistant");
      const idle = session.time?.idle || 0;
      const terminal = !active[sessionID] && inbox.length === 0 && idle > 0 && idle >= startedAt;
      const error = messages.findLast((m) => m.type === "idle")?.error ?? last?.error;
      return {
        terminal, outcome: session.outcome, completed: idle, message: last,
        text: extractResponseText(last), finish: last?.finish,
        error: error?.message,
        lastUpdatedAt: session.time?.updated || 0,
      };
    },

    prepareSession: async (sessionID, options = {}) => {
      if (options.agent) await native.session.switchAgent({ sessionID, agent: options.agent }, requestOptions());
      // Without an explicit --model, use the model configured for the agent
      // instead of letting the server fall back to its own default.
      const model = options.model ? parseModel(options.model) : await agentModel(options.agent);
      if (model) await native.session.switchModel({ sessionID, model }, requestOptions());
      const session = await client.getSession(sessionID);
      const headless = headlessPermissions(options.readOnly || options.agent === "plan", allowedActions(options));
      await native.session.update({
        sessionID,
        permissions: [
          ...(session.permissions ?? []).filter((rule) =>
            !headless.some((restriction) => restriction.action === rule.action && restriction.resource === rule.resource)),
          ...headless,
        ],
      }, requestOptions());
      return session;
    },

    sendPromptAsync: async (sessionID, text, options = {}) => {
      await client.prepareSession(sessionID, options);
      // Keep default steering delivery so the task is consumed alongside any
      // pending Plan reminder, rather than leaving only the reminder runnable.
      const files = options.files?.length ? { files: promptFiles(options.files) } : {};
      return native.session.prompt({ sessionID, text, ...files }, requestOptions());
    },

    // session.command returns 204. The built-in command admits its own prompt
    // before that response, so completion is the next idle timestamp after the
    // session's pre-command clock.
    sendCommand: async (sessionID, name, text = "", options = {}) => {
      const before = await client.prepareSession(sessionID, options);
      const startedAt = Math.max(before.time?.idle || 0, before.time?.updated || 0) + 1;
      await native.session.command({ sessionID, name, text }, requestOptions());
      return client.waitForSession(sessionID, startedAt);
    },

    // `signal` stops the wait early; `onProgress` sees every non-terminal poll;
    // `timeoutMs` replaces the default completion timeout. Session events wake
    // the loop at once; polling stays as the fallback. With `relayInput` a
    // pending permission request waits for an answer instead of failing the run.
    waitForSession: async (sessionID, startedAt, { signal: stop, onProgress, timeoutMs, relayInput = false } = {}) => {
      const timeout = AbortSignal.timeout(timeoutMs || PROMPT_TIMEOUT_MS);
      const signal = stop ? AbortSignal.any([timeout, stop]) : timeout;
      const events = watchSession(client, sessionID, { signal });
      try {
        while (true) {
          signal.throwIfAborted();
          const result = await client.readSessionResult(sessionID, startedAt, signal);
          if (result.terminal) {
            if (result.outcome !== "succeeded" || !result.message) {
              throw new Error(result.error || `OpenCode session ${result.outcome || "ended without a response"}.`);
            }
            return result.message;
          }
          if (onProgress) await onProgress(result);
          const pending = relayInput ? [] : await native.permission.list({ sessionID }, { signal });
          if (pending.length) {
            throw new Error(`OpenCode needs permission for ${pending[0].action}: ${pending[0].resources.join(", ")}. Configure a narrow allow rule and retry, or run the task with --background (without --unattended) to answer it with the answer subcommand; no global permissions were changed.`);
          }
          await events.next(POLL_MS, signal);
        }
      } catch (error) {
        await client.abortSession(sessionID).catch(() => {});
        throw stop?.aborted ? stop.reason : error;
      } finally {
        events.close();
      }
    },

    sendPrompt: async (sessionID, text, options = {}) => {
      const admitted = await client.sendPromptAsync(sessionID, text, options);
      return client.waitForSession(sessionID, admitted.time.created, options);
    },
  };
  return client;
}

export async function connect(opts = {}) {
  const endpoint = opts.start === false ? await discoverServer() : await ensureServer();
  if (!endpoint) throw new Error("OpenCode V2 service is not running. Start OpenCode or run opencode service start.");
  const client = createClient(endpoint.url, { directory: opts.cwd, headers: Service.headers(endpoint) });
  return { ...client, serverInfo: { url: endpoint.url } };
}
