import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EVENT_FALLBACK_POLL_MS, eventSessionId, watchSession } from "../../../plugins/opencode/src/lib/session-events.ts";
import { FakeEventStream, sleep } from "./helpers.ts";

const SESSION = "ses_1";
const forSession = (type: string, sessionID: string = SESSION) => ({ type, data: { sessionID } });

/** How long `next` takes to resolve, in ms. */
async function waited(promise: Promise<void>): Promise<number> {
  const start = Date.now();
  await promise;
  return Date.now() - start;
}

describe("eventSessionId", () => {
  it("reads data.sessionID", () => {
    assert.equal(eventSessionId({ type: "x", data: { sessionID: "a" } }), "a");
  });

  it("reads data.info.sessionID for job events", () => {
    assert.equal(eventSessionId({ type: "experimental.job.updated", data: { info: { sessionID: "b" } } }), "b");
  });

  it("prefers data.sessionID over the job info", () => {
    assert.equal(eventSessionId({ data: { sessionID: "a", info: { sessionID: "b" } } }), "a");
  });

  for (const [name, value] of [
    ["null", null],
    ["a string", "event"],
    ["no data", { type: "x" }],
    ["data that is not an object", { data: 3 }],
    ["info that is not an object", { data: { info: "x" } }],
    ["a session ID that is not a string", { data: { sessionID: 7 } }],
  ] as const) {
    it(`is undefined for ${name}`, () => {
      assert.equal(eventSessionId(value), undefined);
    });
  }
});

describe("watchSession without an event stream", () => {
  it("polls: next resolves after the poll interval and the watch is never live", async () => {
    const watch = watchSession({}, SESSION);
    const ms = await waited(watch.next(40));
    assert.ok(ms >= 35 && ms < 500, `waited ${ms} ms`);
    assert.equal(watch.live, false);
    watch.close();
  });

  it("rejects with the abort reason when the signal is already aborted", async () => {
    const watch = watchSession({}, SESSION);
    const controller = new AbortController();
    controller.abort(new Error("stop"));
    await assert.rejects(watch.next(10_000, controller.signal), /stop/);
    watch.close();
  });

  it("rejects when the signal aborts during the wait, long before the poll ends", async () => {
    const watch = watchSession({}, SESSION);
    const controller = new AbortController();
    const wait = watch.next(10_000, controller.signal);
    setTimeout(() => controller.abort(new Error("interrupted")), 20);
    const start = Date.now();
    await assert.rejects(wait, /interrupted/);
    assert.ok(Date.now() - start < 1_000);
    watch.close();
  });
});

describe("watchSession with an event stream", () => {
  it("subscribes with the abort signal and the wake types", () => {
    const stream = new FakeEventStream();
    const watch = watchSession(stream, SESSION);
    const [options] = stream.subscriptions;
    assert.ok(options?.signal instanceof AbortSignal);
    assert.ok(options.types?.includes("session.idle"));
    assert.ok(options.types?.includes("experimental.job.updated"));
    watch.close();
    assert.equal(options.signal?.aborted, true);
  });

  it("is live after server.connected and wakes the loop at once", async () => {
    const stream = new FakeEventStream();
    const watch = watchSession(stream, SESSION);
    assert.equal(watch.live, false);
    const wait = waited(watch.next(10_000));
    stream.push({ type: "server.connected" });
    const ms = await wait;
    assert.ok(ms < 1_000, `waited ${ms} ms`);
    assert.equal(watch.live, true);
    watch.close();
  });

  it("waits the fallback interval, not the short poll, while the stream is live", async () => {
    const stream = new FakeEventStream();
    const watch = watchSession(stream, SESSION);
    stream.push({ type: "server.connected" });
    await watch.next(10_000);
    assert.equal(watch.live, true);
    const controller = new AbortController();
    const wait = watch.next(30, controller.signal);
    const outcome = await Promise.race([wait.then(() => "woke"), sleep(150).then(() => "still waiting")]);
    assert.equal(outcome, "still waiting");
    assert.ok(EVENT_FALLBACK_POLL_MS > 30);
    controller.abort(new Error("done"));
    await assert.rejects(wait, /done/);
    watch.close();
  });

  it("ignores events of other sessions and types the loop does not wake on", async () => {
    const stream = new FakeEventStream();
    const watch = watchSession(stream, SESSION);
    stream.push({ type: "server.connected" });
    await watch.next(10_000);
    stream.push(forSession("session.idle", "other"));
    stream.push(forSession("message.part.delta"));
    stream.push({ type: "session.idle" });
    const controller = new AbortController();
    const wait = watch.next(10_000, controller.signal);
    const outcome = await Promise.race([wait.then(() => "woke"), sleep(200).then(() => "still waiting")]);
    assert.equal(outcome, "still waiting");
    controller.abort(new Error("done"));
    await assert.rejects(wait, /done/);
    watch.close();
  });

  it("wakes at once for an event that ends a run, then re-checks quickly", async () => {
    const stream = new FakeEventStream();
    const watch = watchSession(stream, SESSION);
    stream.push({ type: "server.connected" });
    await watch.next(10_000);
    const first = waited(watch.next(10_000));
    stream.push(forSession("session.idle"));
    assert.ok(await first < 1_000);
    const second = await waited(watch.next(10_000));
    assert.ok(second >= 200 && second < 1_000, `settle re-check took ${second} ms`);
    watch.close();
  });

  it("wakes for a job event that names the session in data.info", async () => {
    const stream = new FakeEventStream();
    const watch = watchSession(stream, SESSION);
    stream.push({ type: "server.connected" });
    await watch.next(10_000);
    const wait = waited(watch.next(10_000));
    stream.push({ type: "experimental.job.updated", data: { info: { sessionID: SESSION } } });
    assert.ok(await wait < 2_500);
    watch.close();
  });

  it("limits activity wakes to one per minimum gap, and a run end skips the gap", async () => {
    const stream = new FakeEventStream();
    const watch = watchSession(stream, SESSION);
    stream.push({ type: "server.connected" });
    await watch.next(10_000);
    stream.push(forSession("session.tool.called"));
    await watch.next(10_000);
    const wait = waited(watch.next(10_000));
    stream.push(forSession("session.tool.success"));
    const gapped = await wait;
    assert.ok(gapped >= 800 && gapped < 3_000, `second activity wake took ${gapped} ms`);
    const urgent = waited(watch.next(10_000));
    stream.push(forSession("session.execution.succeeded"));
    assert.ok(await urgent < 800);
    watch.close();
  });

  it("returns without waiting when an event arrived between two calls", async () => {
    const stream = new FakeEventStream();
    const watch = watchSession(stream, SESSION);
    stream.push({ type: "server.connected" });
    await watch.next(10_000);
    stream.push(forSession("permission.asked"));
    await sleep(30);
    assert.ok(await waited(watch.next(10_000)) < 500);
    watch.close();
  });

  it("falls back to polling when the stream ends", async () => {
    const stream = new FakeEventStream();
    const watch = watchSession(stream, SESSION);
    stream.push({ type: "server.connected" });
    await watch.next(10_000);
    assert.equal(watch.live, true);
    stream.end();
    await sleep(20);
    assert.equal(watch.live, false);
    assert.ok(await waited(watch.next(30)) < 500);
    watch.close();
  });

  it("falls back to polling when the stream throws", async () => {
    const stream = new FakeEventStream();
    const watch = watchSession(stream, SESSION);
    stream.push({ type: "server.connected" });
    await watch.next(10_000);
    const wait = waited(watch.next(10_000));
    stream.fail(new Error("socket closed"));
    assert.ok(await wait < 500);
    assert.equal(watch.live, false);
    watch.close();
  });

  it("closes the subscription and honours an outer signal", async () => {
    const stream = new FakeEventStream();
    const outer = new AbortController();
    const watch = watchSession(stream, SESSION, { signal: outer.signal });
    assert.equal(stream.subscriptions[0]?.signal?.aborted, false);
    outer.abort();
    assert.equal(stream.subscriptions[0]?.signal?.aborted, true);
    watch.close();
  });
});
