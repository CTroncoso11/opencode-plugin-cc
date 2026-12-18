import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { Effect, Exit } from "effect";
import { cleanupTmpDir, createTmpDir } from "./helpers.mjs";
import { waitFor } from "./support.ts";

interface Received {
  readonly method: string | undefined;
  readonly title: string | undefined;
  readonly body: string;
}

let server: http.Server;
let base: string;
let dataDir: string;
let workspace: string;
let failing = false;
const received: Received[] = [];
const savedData = process.env["OPENCODE_COMPANION_DATA"];

before(async () => {
  dataDir = createTmpDir("opencode-ux-notify");
  workspace = createTmpDir("ux-notify-workspace");
  process.env["OPENCODE_COMPANION_DATA"] = dataDir;
  server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const title = request.headers["title"];
      received.push({ method: request.method, title: typeof title === "string" ? title : undefined, body: Buffer.concat(chunks).toString("utf8") });
      response.statusCode = failing ? 500 : 200;
      response.end(request.method === "GET" ? "{\"version\":\"9.9.9\"}" : "ok");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  if (savedData === undefined) delete process.env["OPENCODE_COMPANION_DATA"];
  else process.env["OPENCODE_COMPANION_DATA"] = savedData;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  cleanupTmpDir(dataDir);
  cleanupTmpDir(workspace);
});

describe("Http", () => {
  it("posts a request and reads a text answer", async () => {
    const { getText, HttpLive, post } = await import("../plugins/opencode/src/core/services/Http.ts");
    received.length = 0;
    const text = await Effect.runPromise(Effect.gen(function* () {
      yield* post({ url: `${base}/topic`, headers: { title: "T" }, body: "hello" });
      return yield* getText(`${base}/manifest`);
    }).pipe(Effect.provide(HttpLive)));
    assert.equal(text, "{\"version\":\"9.9.9\"}");
    assert.deepEqual(received.map((entry) => [entry.method, entry.title, entry.body]), [["POST", "T", "hello"], ["GET", undefined, ""]]);
  });

  it("fails without naming the URL when the server answers an error or cannot be reached", async () => {
    const Http = await import("../plugins/opencode/src/core/services/Http.ts");
    const post = (url: string) => Effect.runPromiseExit(Http.post({ url, headers: {}, body: "x" }).pipe(Effect.provide(Http.HttpLive)));
    failing = true;
    const rejected = await post(`${base}/secret-token`);
    failing = false;
    const unreachable = await post("http://127.0.0.1:1/secret-token");
    for (const exit of [rejected, unreachable]) {
      assert.ok(Exit.isFailure(exit));
      assert.ok(!JSON.stringify(exit).includes("secret-token"));
    }
    assert.match(JSON.stringify(rejected), /answered 500/);
  });
});

describe("remote notification of a finished job", () => {
  it("sends the ending of a job to the configured service, and skips events not asked for", async () => {
    await import("../plugins/opencode/src/lib/job-hooks/remote-notify.ts");
    const { setConfigValue } = await import("../plugins/opencode/src/lib/config.ts");
    const { upsertJob } = await import("../plugins/opencode/src/lib/state.ts");
    const { announceFinished } = await import("../plugins/opencode/src/lib/tracked-jobs.ts");
    setConfigValue("global", "notifications", { ntfy: `${base}/topic`, events: ["completed", "failed"] });
    received.length = 0;
    upsertJob(workspace, { id: "task-notify1", type: "task", status: "completed", title: "Ship it" });
    upsertJob(workspace, { id: "task-notify2", type: "task", status: "cancelled" });
    upsertJob(workspace, { id: "task-notify3", type: "task", status: "failed", errorMessage: "exploded", stopReason: "timeout: 5s" });
    for (const id of ["task-notify1", "task-notify2", "task-notify3"]) await announceFinished(workspace, id);
    await waitFor("the notification", () => received.length >= 1);
    assert.deepEqual(received.map((entry) => [entry.method, entry.title, entry.body]), [["POST", "OpenCode job completed", "Ship it (task-notify1)"]]);
  });

  it("sends a waiting notification when a job starts to wait, and honours minSeconds", async () => {
    await import("../plugins/opencode/src/lib/job-hooks/remote-notify.ts");
    const { setConfigValue } = await import("../plugins/opencode/src/lib/config.ts");
    const { upsertJob } = await import("../plugins/opencode/src/lib/state.ts");
    const { announceWaiting } = await import("../plugins/opencode/src/lib/tracked-jobs.ts");
    setConfigValue("global", "notifications", { ntfy: `${base}/topic`, events: ["waiting"], minSeconds: 60 });
    received.length = 0;
    const waiting = { type: "task", status: "waiting-input", title: "Ask me" };
    upsertJob(workspace, { id: "task-wait-long", ...waiting });
    upsertJob(workspace, { id: "task-wait-long", createdAt: new Date(Date.now() - 120_000).toISOString() });
    upsertJob(workspace, { id: "task-wait-short", ...waiting });
    await announceWaiting(workspace, "task-wait-short");
    await announceWaiting(workspace, "task-wait-long");
    await waitFor("the waiting notification", () => received.length >= 1);
    assert.deepEqual(received.map((entry) => [entry.title, entry.body]), [["OpenCode job waits for input", "Ask me (task-wait-long): waits for input: an answer"]]);
  });
});
