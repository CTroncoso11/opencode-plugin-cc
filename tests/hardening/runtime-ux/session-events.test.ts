import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  COALESCE_MS, EVENT_FALLBACK_POLL_MS, eventSessionId, MIN_WAKE_GAP_MS, SETTLE_POLL_MS, SETTLE_RETRIES, watchSession,
  type SessionWatch,
} from "../../../plugins/opencode/src/lib/session-events.ts";
import { FakeEventStream, flush, ManualClock, track } from "./helpers.ts";

const SESSION = "ses_1";
const forSession = (type: string, sessionID: string = SESSION) => ({ type, data: { sessionID } });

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

const POLL = 40;

/** A watch on a stream the test drives and a clock it moves; the stream is already connected. */
async function connected(options: { readonly signal?: AbortSignal } = {}) {
  const stream = new FakeEventStream();
  const clock = new ManualClock();
  const watch = watchSession(stream, SESSION, { ...options, clock });
  const first = watch.next(POLL);
  stream.push({ type: "server.connected" });
  await clock.advance(COALESCE_MS);
  await first;
  await clock.advance(MIN_WAKE_GAP_MS);
  return { stream, clock, watch };
}

/** Start `next` and report whether it has ended. */
function pendingNext(watch: SessionWatch, pollMs = 10_000, signal?: AbortSignal) {
  const promise = watch.next(pollMs, signal);
  return { promise, ...track(promise) };
}

describe("watchSession without an event stream", () => {
  it("polls: next resolves after the poll interval and the watch is never live", async () => {
    const clock = new ManualClock();
    const watch = watchSession({}, SESSION, { clock });
    const wait = pendingNext(watch, POLL);
    await clock.advance(POLL - 1);
    assert.equal(wait.settled(), false);
    await clock.advance(1);
    assert.equal(wait.settled(), true);
    assert.equal(watch.live, false);
    watch.close();
  });

  it("rejects with the abort reason when the signal is already aborted", async () => {
    const watch = watchSession({}, SESSION, { clock: new ManualClock() });
    const controller = new AbortController();
    controller.abort(new Error("stop"));
    await assert.rejects(watch.next(10_000, controller.signal), /stop/);
    watch.close();
  });

  it("rejects when the signal aborts during the wait, long before the poll ends", async () => {
    const clock = new ManualClock();
    const watch = watchSession({}, SESSION, { clock });
    const controller = new AbortController();
    const wait = watch.next(10_000, controller.signal);
    await clock.advance(20);
    controller.abort(new Error("interrupted"));
    await assert.rejects(wait, /interrupted/);
    watch.close();
  });
});

describe("watchSession with an event stream", () => {
  it("subscribes with the abort signal and the wake types", () => {
    const stream = new FakeEventStream();
    const watch = watchSession(stream, SESSION, { clock: new ManualClock() });
    const [options] = stream.subscriptions;
    assert.ok(options?.signal instanceof AbortSignal);
    assert.ok(options.types?.includes("session.idle"));
    assert.ok(options.types?.includes("experimental.job.updated"));
    watch.close();
    assert.equal(options.signal?.aborted, true);
  });

  it("is live after server.connected and wakes the loop as soon as the events coalesce", async () => {
    const stream = new FakeEventStream();
    const clock = new ManualClock();
    const watch = watchSession(stream, SESSION, { clock });
    assert.equal(watch.live, false);
    const wait = pendingNext(watch);
    stream.push({ type: "server.connected" });
    await flush();
    assert.equal(wait.settled(), false);
    await clock.advance(COALESCE_MS);
    assert.equal(wait.settled(), true);
    assert.equal(watch.live, true);
    watch.close();
  });

  it("a second server.connected wakes the loop again and the watch stays live", async () => {
    const { stream, clock, watch } = await connected();
    const wait = pendingNext(watch);
    stream.push({ type: "server.connected" });
    await clock.advance(COALESCE_MS);
    assert.equal(wait.settled(), true);
    assert.equal(watch.live, true);
    watch.close();
  });

  it("waits the fallback interval, not the short poll, while the stream is live", async () => {
    const { clock, watch } = await connected();
    const wait = pendingNext(watch, 30);
    await clock.advance(EVENT_FALLBACK_POLL_MS - 1);
    assert.equal(wait.settled(), false);
    await clock.advance(1);
    assert.equal(wait.settled(), true);
    watch.close();
  });

  it("ignores events of other sessions and types the loop does not wake on", async () => {
    const { stream, clock, watch } = await connected();
    stream.push(forSession("session.idle", "other"));
    stream.push(forSession("message.part.delta"));
    stream.push({ type: "session.idle" });
    const wait = pendingNext(watch);
    await clock.advance(EVENT_FALLBACK_POLL_MS - 1);
    assert.equal(wait.settled(), false);
    await clock.advance(1);
    assert.equal(wait.settled(), true);
    watch.close();
  });

  it("wakes for an event that ends a run, then re-checks every settle interval", async () => {
    const { stream, clock, watch } = await connected();
    const first = pendingNext(watch);
    stream.push(forSession("session.idle"));
    await clock.advance(COALESCE_MS);
    assert.equal(first.settled(), true);
    const second = pendingNext(watch);
    await clock.advance(SETTLE_POLL_MS - 1);
    assert.equal(second.settled(), false);
    await clock.advance(1);
    assert.equal(second.settled(), true);
    watch.close();
  });

  it("the settle re-checks run out after SETTLE_RETRIES, then the normal interval is back", async () => {
    const { stream, clock, watch } = await connected();
    const first = pendingNext(watch);
    stream.push(forSession("session.execution.succeeded"));
    await clock.advance(COALESCE_MS);
    assert.equal(first.settled(), true);
    for (let i = 0; i < SETTLE_RETRIES; i++) {
      const recheck = pendingNext(watch);
      await clock.advance(SETTLE_POLL_MS);
      assert.equal(recheck.settled(), true, `re-check ${i + 1}`);
    }
    const normal = pendingNext(watch);
    await clock.advance(EVENT_FALLBACK_POLL_MS - 1);
    assert.equal(normal.settled(), false);
    await clock.advance(1);
    assert.equal(normal.settled(), true);
    watch.close();
  });

  it("a settle event renews the settle re-checks", async () => {
    const { stream, clock, watch } = await connected();
    for (let round = 0; round < 2; round++) {
      const wake = pendingNext(watch);
      stream.push(forSession("session.idle"));
      await clock.advance(COALESCE_MS);
      assert.equal(wake.settled(), true);
      const recheck = pendingNext(watch);
      await clock.advance(SETTLE_POLL_MS);
      assert.equal(recheck.settled(), true);
    }
    watch.close();
  });

  it("wakes for a job event that names the session in data.info", async () => {
    const { stream, clock, watch } = await connected();
    const wait = pendingNext(watch);
    stream.push({ type: "experimental.job.updated", data: { info: { sessionID: SESSION } } });
    await clock.advance(COALESCE_MS);
    assert.equal(wait.settled(), true);
    watch.close();
  });

  it("limits activity wakes to one per minimum gap", async () => {
    const { stream, clock, watch } = await connected();
    const first = pendingNext(watch);
    stream.push(forSession("session.tool.called"));
    await clock.advance(COALESCE_MS);
    assert.equal(first.settled(), true);
    const second = pendingNext(watch);
    stream.push(forSession("session.tool.success"));
    await clock.advance(MIN_WAKE_GAP_MS + COALESCE_MS - 1);
    assert.equal(second.settled(), false);
    await clock.advance(1);
    assert.equal(second.settled(), true);
    watch.close();
  });

  it("an event that ends a run skips the minimum gap", async () => {
    const { stream, clock, watch } = await connected();
    const first = pendingNext(watch);
    stream.push(forSession("session.tool.called"));
    await clock.advance(COALESCE_MS);
    assert.equal(first.settled(), true);
    const urgent = pendingNext(watch);
    stream.push(forSession("session.execution.failed"));
    await clock.advance(COALESCE_MS);
    assert.equal(urgent.settled(), true);
    watch.close();
  });

  for (const order of [["session.tool.called", "session.idle"], ["session.idle", "session.tool.called"]] as const) {
    it(`two events that coalesce keep the settle flag of either: ${order.join(" then ")}`, async () => {
      const { stream, clock, watch } = await connected();
      const first = pendingNext(watch);
      stream.push(forSession("session.tool.called"));
      await clock.advance(COALESCE_MS);
      assert.equal(first.settled(), true);
      const wake = pendingNext(watch);
      for (const type of order) stream.push(forSession(type));
      await clock.advance(COALESCE_MS);
      assert.equal(wake.settled(), true, "no minimum gap wait");
      const recheck = pendingNext(watch);
      await clock.advance(SETTLE_POLL_MS);
      assert.equal(recheck.settled(), true, "the settle re-checks are on");
      watch.close();
    });
  }

  it("returns after the coalesce delay, not the poll, when an event arrived between two calls", async () => {
    const { stream, clock, watch } = await connected();
    stream.push(forSession("permission.asked"));
    await flush();
    const wait = pendingNext(watch);
    await clock.advance(COALESCE_MS);
    assert.equal(wait.settled(), true);
    watch.close();
  });

  it("rejects when the signal aborts while the wake waits for the minimum gap", async () => {
    const { stream, clock, watch } = await connected();
    const first = pendingNext(watch);
    stream.push(forSession("session.tool.called"));
    await clock.advance(COALESCE_MS);
    await first.promise;
    const controller = new AbortController();
    const gapped = pendingNext(watch, 10_000, controller.signal);
    const outcome = assert.rejects(gapped.promise, /abort in gap/);
    stream.push(forSession("session.tool.success"));
    await clock.advance(MIN_WAKE_GAP_MS / 2);
    assert.equal(gapped.settled(), false);
    controller.abort(new Error("abort in gap"));
    await outcome;
    watch.close();
  });

  it("rejects when the signal aborts during the coalesce delay", async () => {
    const { stream, clock, watch } = await connected();
    const controller = new AbortController();
    const wait = pendingNext(watch, 10_000, controller.signal);
    const outcome = assert.rejects(wait.promise, /abort in coalesce/);
    stream.push(forSession("session.status"));
    await clock.advance(COALESCE_MS / 2);
    assert.equal(wait.settled(), false);
    controller.abort(new Error("abort in coalesce"));
    await outcome;
    watch.close();
  });

  it("falls back to polling when the stream ends", async () => {
    const { stream, clock, watch } = await connected();
    assert.equal(watch.live, true);
    stream.end();
    await flush();
    assert.equal(watch.live, false);
    const wait = pendingNext(watch, 30);
    await clock.advance(29);
    assert.equal(wait.settled(), false);
    await clock.advance(1);
    assert.equal(wait.settled(), true);
    watch.close();
  });

  it("falls back to polling when the stream throws", async () => {
    const { stream, clock, watch } = await connected();
    const wait = pendingNext(watch);
    stream.fail(new Error("socket closed"));
    await clock.advance(0);
    assert.equal(wait.settled(), true);
    assert.equal(watch.live, false);
    watch.close();
  });

  it("a stream that throws before server.connected never goes live and the loop keeps polling", async () => {
    const stream = new FakeEventStream();
    const clock = new ManualClock();
    const watch = watchSession(stream, SESSION, { clock });
    stream.fail(new Error("refused"));
    await flush();
    assert.equal(watch.live, false);
    const wait = pendingNext(watch, POLL);
    await clock.advance(POLL - 1);
    assert.equal(wait.settled(), false);
    await clock.advance(1);
    assert.equal(wait.settled(), true);
    assert.equal(watch.live, false);
    watch.close();
  });

  it("closes the subscription and honours an outer signal", () => {
    const stream = new FakeEventStream();
    const outer = new AbortController();
    const watch = watchSession(stream, SESSION, { signal: outer.signal, clock: new ManualClock() });
    assert.equal(stream.subscriptions[0]?.signal?.aborted, false);
    outer.abort();
    assert.equal(stream.subscriptions[0]?.signal?.aborted, true);
    watch.close();
  });
});
