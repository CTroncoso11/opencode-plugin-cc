import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { discoverServer, ensureServer, isServerRunning, serverVersion } from "../../../plugins/opencode/src/lib/opencode-server.ts";
import { refreshBackgroundJobs, type SessionJob } from "../../../plugins/opencode/src/lib/progress.ts";
import { serveV2 } from "../../v2-fixture.mjs";
import { tmp, withEnv } from "./helpers.ts";

const CREDENTIALS = { OPENCODE_SERVER_PASSWORD: "fixture", OPENCODE_SERVER_USERNAME: "opencode" };

/** No explicit server and an empty service registry: nothing answers. */
function noServer(t: TestContext): void {
  withEnv(t, { OPENCODE_SERVER_URL: undefined, XDG_STATE_HOME: tmp(t, "no-service-state") });
}

describe("server version", () => {
  it("is null when no server is registered", async (t) => {
    noServer(t);
    assert.equal(await serverVersion(), null);
    assert.equal(await serverVersion({ anyVersion: false }), null);
    assert.equal(await isServerRunning(), false);
    assert.equal(await discoverServer(), undefined);
  });

  it("is null when the server does not answer its health check", (t) => {
    withEnv(t, { OPENCODE_SERVER_URL: "http://127.0.0.1:9", ...CREDENTIALS });
    return assert.doesNotReject(async () => assert.equal(await serverVersion(), null));
  });

  it("reads the version of a V2 server", async (t) => {
    const server = await serveV2(t, { version: "2.6.3" });
    withEnv(t, { OPENCODE_SERVER_URL: server.baseUrl, ...CREDENTIALS });
    assert.equal(await serverVersion(), "2.6.3");
    assert.equal(await isServerRunning(), true);
  });

  it("an old server is reported, but is not a running V2 server", async (t) => {
    const server = await serveV2(t, { version: "1.4.0" });
    withEnv(t, { OPENCODE_SERVER_URL: server.baseUrl, ...CREDENTIALS });
    assert.equal(await serverVersion(), "1.4.0");
    assert.equal(await isServerRunning(), false);
  });

  it("ensureServer rejects a server that is not V2 and says which version it reports", async (t) => {
    const server = await serveV2(t, { version: "1.4.0" });
    withEnv(t, { OPENCODE_SERVER_URL: server.baseUrl, ...CREDENTIALS });
    await assert.rejects(ensureServer(), /OpenCode V2 is required \(server reports 1\.4\.0\)/);
  });

  it("ensureServer returns the endpoint of a V2 server", async (t) => {
    const server = await serveV2(t);
    withEnv(t, { OPENCODE_SERVER_URL: server.baseUrl, ...CREDENTIALS });
    assert.equal((await ensureServer()).url, server.baseUrl);
  });
});

describe("agent model", () => {
  it("falls back to the server default when the agent list cannot be read", async (t) => {
    const { client, calls, sessionID } = await serveV2(t, { agents: null });
    await client.sendPromptAsync(sessionID, "Review", { agent: "plan" });
    assert.ok(calls.some((call) => call.path.endsWith("/agent")));
    assert.ok(!calls.some((call) => call.path.endsWith(`/session/${sessionID}/model`)));
  });
});

describe("refreshBackgroundJobs without a server", () => {
  it("returns without persisting and without throwing when no server is registered", async (t) => {
    noServer(t);
    withEnv(t, { OPENCODE_COMPANION_DATA: tmp(t, "refresh-none-data") });
    const jobs: SessionJob[] = [{ id: "a", opencodeSessionId: "ses", backgroundJobs: [] }];
    await refreshBackgroundJobs(tmp(t, "refresh-none-ws"), jobs, { persist: true });
    assert.deepEqual(jobs[0]?.backgroundJobs, []);
  });
});
