// Shared helpers of the runtime-ux hardening tests.

import fs from "node:fs";
import type { TestContext } from "node:test";
import { cleanupTmpDir, createTmpDir } from "../../helpers.mjs";
import type { SubscribeInput } from "../../../plugins/opencode/src/lib/opencode-server.ts";

/** A temporary directory, resolved to its real path and removed after the test. */
export function tmp(t: TestContext, prefix: string): string {
  const dir = createTmpDir(prefix);
  t.after(() => cleanupTmpDir(dir));
  return fs.realpathSync.native(dir);
}

/** Set environment variables for one test; the previous values come back afterwards. */
export function withEnv(t: TestContext, vars: Readonly<Record<string, string | undefined>>): void {
  const saved = Object.entries(vars).map(([key]) => [key, process.env[key]] as const);
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface FakeEvent {
  readonly type: string;
  readonly data?: unknown;
}

/**
 * An OpenCode event stream the test drives: `push` delivers an event, `end`
 * closes the stream, `fail` makes it throw. `options` holds what the
 * subscriber passed.
 */
export class FakeEventStream {
  readonly subscriptions: SubscribeInput[] = [];
  private readonly queue: FakeEvent[] = [];
  private waiting: ((result: IteratorResult<FakeEvent>) => void) | null = null;
  private rejecting: ((error: Error) => void) | null = null;
  private closed = false;
  private failure: Error | null = null;

  readonly subscribeEvents = (options: SubscribeInput): AsyncIterable<FakeEvent> => {
    this.subscriptions.push(options);
    const iterator: AsyncIterator<FakeEvent> = {
      next: () => {
        const queued = this.queue.shift();
        if (queued) return Promise.resolve({ value: queued, done: false });
        if (this.failure) return Promise.reject(this.failure);
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve, reject) => {
          this.waiting = resolve;
          this.rejecting = reject;
        });
      },
      return: () => Promise.resolve({ value: undefined, done: true }),
    };
    return { [Symbol.asyncIterator]: () => iterator };
  };

  push(event: FakeEvent): void {
    const waiting = this.waiting;
    if (waiting) {
      this.waiting = null;
      this.rejecting = null;
      waiting({ value: event, done: false });
    } else this.queue.push(event);
  }

  end(): void {
    this.closed = true;
    const waiting = this.waiting;
    this.waiting = null;
    this.rejecting = null;
    waiting?.({ value: undefined, done: true });
  }

  fail(error: Error): void {
    this.failure = error;
    const rejecting = this.rejecting;
    this.waiting = null;
    this.rejecting = null;
    rejecting?.(error);
  }
}

/** Let promise continuations and queued I/O callbacks run; no timer moves. */
export const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** A clock the test moves by hand: timers fire in order of their time as `advance` passes it. */
export class ManualClock {
  private time = 1_000_000;
  private nextId = 0;
  private readonly timers = new Map<number, { readonly due: number; readonly fn: () => void }>();

  readonly now = (): number => this.time;

  readonly setTimeout = (fn: () => void, ms: number): (() => void) => {
    const id = this.nextId++;
    this.timers.set(id, { due: this.time + ms, fn });
    return () => void this.timers.delete(id);
  };

  /** Move time forward by `ms`, running each timer that comes due, with the promise work it starts. */
  async advance(ms: number): Promise<void> {
    const target = this.time + ms;
    await flush();
    for (;;) {
      let nextId: number | null = null;
      for (const [id, timer] of this.timers) {
        if (timer.due <= target && (nextId === null || timer.due < (this.timers.get(nextId)?.due ?? Infinity))) nextId = id;
      }
      const timer = nextId === null ? undefined : this.timers.get(nextId);
      if (nextId === null || !timer) break;
      this.timers.delete(nextId);
      this.time = Math.max(this.time, timer.due);
      timer.fn();
      await flush();
    }
    this.time = target;
  }
}

/** Whether a promise has settled, without waiting for it. */
export function track(promise: Promise<unknown>): { readonly settled: () => boolean } {
  let done = false;
  promise.then(() => void (done = true), () => void (done = true));
  return { settled: () => done };
}
