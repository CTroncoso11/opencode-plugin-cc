import assert from "node:assert/strict";
import { test } from "node:test";
import {
  connect, createClient, discoverServer, ensureServer, extractResponseText, formatModel, isServerRunning, listModelsSettled, parseModel,
  serverVersion, validateAgent, validateModel, type AgentInfo, type ListedModel,
} from "../../../plugins/opencode/src/lib/opencode-server.ts";
import { CompanionError, EXIT } from "../../../plugins/opencode/src/lib/errors.ts";
import { callWhere } from "../../support.ts";
import { serveV2 } from "../../v2-fixture.mjs";
import { withEnv } from "./harness.ts";

const isUsage = (pattern: RegExp) => (error: unknown): boolean =>
  error instanceof CompanionError && error.exitCode === EXIT.USAGE && pattern.test(error.message);

const useEndpoint = (t: Parameters<typeof withEnv>[0], url: string): void =>
  withEnv(t, { OPENCODE_SERVER_URL: url, OPENCODE_SERVER_PASSWORD: "fixture", OPENCODE_SERVER_USERNAME: undefined });

test("model references parse with an optional variant and reject malformed text", () => {
  assert.deepEqual(parseModel("vendor/model"), { providerID: "vendor", id: "model" });
  assert.deepEqual(parseModel("vendor/model/name#high"), { providerID: "vendor", id: "model/name", variant: "high" });
  assert.deepEqual(parseModel("vendor/model#"), { providerID: "vendor", id: "model" });
  for (const bad of ["model", "/model", "vendor/", "vendor/#v"]) assert.throws(() => parseModel(bad), isUsage(/Invalid model/));
  const passthrough = { providerID: "a", id: "b" };
  assert.equal(parseModel(passthrough), passthrough);
  assert.equal(parseModel(undefined), undefined);
});

test("formatModel writes provider/model#variant and drops the default variant", () => {
  assert.equal(formatModel({ providerID: "a", id: "b" }), "a/b");
  assert.equal(formatModel({ providerID: "a", id: "b", variant: "high" }), "a/b#high");
  assert.equal(formatModel({ providerID: "a", id: "b", variant: "default" }), "a/b");
  assert.equal(formatModel({ providerID: "a" }), null);
  assert.equal(formatModel({ id: "b" }), null);
  assert.equal(formatModel(null), null);
  assert.equal(formatModel(undefined), null);
});

test("response text joins text parts and ignores the rest", () => {
  assert.equal(extractResponseText("plain"), "plain");
  assert.equal(extractResponseText({ content: [{ type: "text", text: "a" }, { type: "tool" }, { type: "text", text: "b" }] }), "a\nb");
  assert.equal(extractResponseText({}), "");
  assert.equal(extractResponseText(null), "");
  assert.equal(extractResponseText(undefined), "");
});

test("the explicit endpoint decides discovery, version and running state", async (t) => {
  const { baseUrl } = await serveV2(t, { version: "2.6.3" });
  useEndpoint(t, baseUrl);
  const endpoint = await discoverServer();
  assert.equal(endpoint?.url, baseUrl);
  assert.deepEqual(endpoint?.auth, { type: "basic", username: "opencode", password: "fixture" });
  assert.equal(await serverVersion(), "2.6.3");
  assert.equal(await serverVersion({ anyVersion: false }), "2.6.3");
  assert.equal(await isServerRunning(), true);
  assert.deepEqual(await ensureServer(), endpoint);
  withEnv(t, { OPENCODE_SERVER_USERNAME: "custom" });
  assert.equal((await discoverServer())?.auth?.username, "custom");
});

test("a V1 server is reported but not accepted", async (t) => {
  const { baseUrl } = await serveV2(t, { version: "1.4.0" });
  useEndpoint(t, baseUrl);
  assert.equal(await serverVersion(), "1.4.0");
  assert.equal(await isServerRunning(), false);
  await assert.rejects(ensureServer(), /OpenCode V2 is required \(server reports 1\.4\.0\)/);
  await assert.rejects(connect(), /OpenCode V2 is required/);
});

test("an endpoint that answers health without a version has none, and is not accepted", async (t) => {
  const { baseUrl } = await serveV2(t, { version: null });
  useEndpoint(t, baseUrl);
  assert.equal(await serverVersion(), null);
  assert.equal(await isServerRunning(), false);
  await assert.rejects(ensureServer(), /OpenCode V2 is required/);
});

test("an endpoint that does not answer has no version", async (t) => {
  withEnv(t, { OPENCODE_SERVER_URL: "http://127.0.0.1:1", OPENCODE_SERVER_PASSWORD: undefined });
  assert.equal(await serverVersion(), null);
  assert.equal(await isServerRunning(), false);
  assert.equal((await discoverServer())?.auth, undefined);
});

test("connect reaches the fixture and records the folder for later requests", async (t) => {
  const { baseUrl, calls } = await serveV2(t);
  useEndpoint(t, baseUrl);
  const client = await connect({ cwd: "/workspace" });
  assert.equal(client.serverInfo.url, baseUrl);
  await client.listAgents();
  assert.equal(callWhere(calls, (c) => c.path === "/api/agent").headers["x-opencode-directory"], "/workspace");
  const found = await connect({ start: false });
  assert.equal(found.serverInfo.url, baseUrl);
});

test("model validation accepts known models and explains each rejection", async () => {
  const models: ListedModel[] = [
    { providerID: "vendor", id: "alpha", variants: [{ id: "low" }, { id: "high" }] },
    { providerID: "vendor", id: "beta", modelID: "beta-id" },
    { providerID: "other", id: "gamma" },
  ];
  const lister = { listModels: () => Promise.resolve(models) };
  assert.equal(await validateModel(lister, "vendor/alpha#high"), true);
  assert.equal(await validateModel(lister, "vendor/beta-id"), true);
  assert.equal(await validateModel(lister, "other/gamma#anything"), true);
  await assert.rejects(validateModel(lister, "vendor/alpha#mid"), isUsage(/no variant "mid". Variants: low, high/));
  await assert.rejects(validateModel(lister, "nobody/x"), isUsage(/Unknown provider "nobody". Configured providers: other, vendor/));
  await assert.rejects(validateModel({ listModels: () => Promise.resolve({ data: models }) }, "vendor/missing"), isUsage(/Provider "vendor" has no model "missing"/));
});

test("model validation is skipped when the list cannot be read or stays empty", async () => {
  assert.equal(await validateModel({ listModels: () => Promise.reject(new Error("down")) }, "a/b"), false);
  assert.equal(await validateModel({ listModels: () => Promise.resolve(undefined) }, "a/b"), false);
  const controller = new AbortController();
  controller.abort(new Error("stop now"));
  await assert.rejects(validateModel({ listModels: () => Promise.reject(new Error("down")) }, "a/b", controller.signal), /down/);
});

test("a model that appears once the list settles is found", async () => {
  let reads = 0;
  const lister = {
    listModels: () => Promise.resolve(++reads === 1 ? [] : [{ providerID: "a", id: "b" }, { providerID: "a", id: "c" }]),
  };
  assert.equal(await validateModel(lister, "a/b"), true);
  assert.ok(reads >= 3);
});

test("listing models settles on a stable answer and gives up on an unstable one", async () => {
  let reads = 0;
  const growing = await listModelsSettled({ listModels: () => Promise.resolve(Array.from({ length: ++reads }, (_, i) => ({ providerID: "p", id: `m${i}` }))) }, { first: [] });
  assert.equal(growing.settled, false);
  assert.equal(growing.data.length, 12);
  const stable = await listModelsSettled({ listModels: () => Promise.resolve([{ providerID: "p", id: "m" }]) }, { first: [{ providerID: "p", id: "m" }] });
  assert.deepEqual(stable.settled, true);
  const controller = new AbortController();
  controller.abort(new Error("aborted early"));
  await assert.rejects(listModelsSettled({ listModels: () => Promise.resolve([]) }, { signal: controller.signal }), /aborted early/);
  let types: ReadonlyArray<string> | undefined;
  await listModelsSettled({ listModels: (input) => { types = input?.types; return Promise.resolve([{ providerID: "p", id: "m" }, { providerID: "p", id: "n" }]); } }, { types: ["chat"] });
  assert.deepEqual(types, ["chat"]);
});

const agent = (id: string, extra: Partial<AgentInfo> = {}): AgentInfo => ({ id, ...extra }) as AgentInfo;

test("agent validation lists the usable agents of a wrong name", async () => {
  const agents = [agent("build"), agent("plan"), agent("explore", { mode: "subagent" }), agent("hidden-one", { hidden: true })];
  const lister = { listAgents: () => Promise.resolve(agents) };
  await validateAgent(lister, "plan");
  await assert.rejects(validateAgent(lister, "nope"), isUsage(/Unknown agent "nope". Agents: build, plan\./));
  await validateAgent({ listAgents: () => Promise.reject(new Error("down")) }, "x");
  await validateAgent({ listAgents: () => Promise.resolve({ data: [] }) }, "x");
});

test("the client serves models, vcs, forms, permissions and prompts with files", async (t) => {
  const { client, calls, sessionID } = await serveV2(t, { waiting: { forms: [], permissions: [{ id: "per_1", action: "shell", resources: ["ls"] }] } });
  assert.ok((await client.listModels({ types: ["chat"] })).data.length > 0);
  assert.equal(callWhere(calls, (c) => c.path === "/api/model").query.get("types"), "chat");
  assert.ok(Array.isArray(await client.vcsStatus()));
  assert.equal((await client.vcsBase())?.name, "main");
  assert.equal((await client.listPermissions(sessionID)).length, 1);
  await client.replyPermission(sessionID, "per_1", "once", "go");
  assert.equal((await client.listPermissions(sessionID)).length, 0);
  await client.sendPromptAsync(sessionID, "hello", { files: [] });
  assert.equal(callWhere(calls, (c) => c.path.endsWith("/prompt")).body !== undefined, true);
});

test("sendCommand waits for the idle timestamp after the command", async (t) => {
  const { client, sessionID, calls } = await serveV2(t);
  const message = await client.sendCommand(sessionID, "review", "args");
  assert.equal(message.id, "msg_final");
  assert.equal(callWhere(calls, (c) => c.path.endsWith("/command")).body !== undefined, true);
});

test("a prompt that falls back to the server default when the agent list is unavailable", async (t) => {
  const { client, calls, sessionID } = await serveV2(t, { agents: null });
  await client.sendPrompt(sessionID, "go", { agent: "build" });
  assert.equal(calls.some((c) => c.path.endsWith(`/session/${sessionID}/model`)), false);
});

test("waiting reports progress, honours the timeout and stops on abort", async (t) => {
  const progress: boolean[] = [];
  const { client, sessionID, calls } = await serveV2(t);
  const done = await client.sendPrompt(sessionID, "go", { onProgress: (result) => void progress.push(result.terminal) });
  assert.equal(done.id, "msg_final");
  assert.ok(progress.length > 0 && progress.every((terminal) => !terminal));

  const stalled = await serveV2(t, { stall: true });
  await assert.rejects(stalled.client.waitForSession(stalled.sessionID, 0, { timeoutMs: 150 }), /abort|timeout|timed out/i);
  assert.equal(stalled.calls.filter((c) => c.path.endsWith("/interrupt")).length, 1);

  const stop = new AbortController();
  const waiting = client.waitForSession(sessionID, Number.MAX_SAFE_INTEGER, {
    signal: stop.signal,
    onProgress: () => stop.abort(new Error("caller stopped")),
  });
  await assert.rejects(waiting, /caller stopped/);
  assert.ok(calls.some((c) => c.path.endsWith("/interrupt")));
});

test("relayed input keeps waiting instead of failing on a permission request", async (t) => {
  const { client, sessionID, calls } = await serveV2(t, { permission: true });
  const stop = new AbortController();
  const waiting = client.waitForSession(sessionID, Number.MAX_SAFE_INTEGER, {
    relayInput: true,
    signal: stop.signal,
    onProgress: () => stop.abort(new Error("enough")),
  });
  await assert.rejects(waiting, /enough/);
  assert.equal(calls.some((c) => c.path.endsWith("/permission") && c.method === "GET"), false);
});

test("creating a session applies the access flags as permission rules", async (t) => {
  const { client } = await serveV2(t);
  const open = await client.createSession({ allowShell: true, allowSubagent: true, allowQuestion: true, model: "vendor/m" });
  assert.equal(open.permissions?.some((rule) => rule.action === "question" && rule.effect === "allow"), true);
  const closed = await client.createSession({ readOnly: true });
  assert.equal(closed.permissions?.some((rule) => rule.action === "shell" && rule.effect === "deny"), true);
});

test("a client without a folder sends no folder header and surfaces server errors", async (t) => {
  const { baseUrl, headers } = await serveV2(t);
  const client = createClient(baseUrl, { headers });
  assert.equal((await client.health()).version, "2.0.26");
  await assert.rejects(client.getSession("ses_unknown"));
  const unauthorized = createClient(baseUrl);
  await assert.rejects(unauthorized.health());
});
