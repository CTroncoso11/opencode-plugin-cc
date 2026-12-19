// Wakes a session wait loop when the OpenCode event stream reports activity
// on the session. Without a stream the loop polls.

import { Clock, Deferred, Effect, Ref, Scope, Stream } from "effect";
import {
  COALESCE_MS, eventSessionId, EVENT_FALLBACK_POLL_MS, MIN_WAKE_GAP_MS, SETTLE_POLL_MS, SETTLE_RETRIES, SETTLE_TYPES, WAKE_TYPE_SET, WAKE_TYPES,
} from "../../lib/session-events.ts";
import { eventStream, type Subscribe } from "./events.ts";

export interface SessionWake {
  /** Whether the event stream is connected. */
  readonly live: Effect.Effect<boolean>;
  /**
   * Ends on the next relevant event, or after the poll interval: `pollMs`
   * while the stream is down, the longer EVENT_FALLBACK_POLL_MS while it is
   * live. Activity events wake the loop at most once per MIN_WAKE_GAP_MS; an
   * event that usually ends a run wakes it at once, and the loop then
   * re-checks quickly for a few seconds, as the session record can lag the event.
   */
  readonly next: (pollMs: number) => Effect.Effect<void>;
}

interface WakeState {
  readonly live: boolean;
  /** An event waits to be handled; `settle` when one of them usually ends a run. */
  readonly pending: { readonly settle: boolean } | null;
  readonly settleBudget: number;
  readonly lastWake: number | null;
}

/** Watch one session's events for as long as the scope lives. */
export const watchSession = (subscribe: Subscribe | undefined, sessionId: string): Effect.Effect<SessionWake, never, Scope.Scope> =>
  Effect.gen(function* () {
    const state = yield* Ref.make<WakeState>({ live: false, pending: null, settleBudget: 0, lastWake: null });
    const waiter = yield* Ref.make<Deferred.Deferred<void> | null>(null);

    const wake = Effect.flatMap(Ref.get(waiter), (current) => (current ? Deferred.succeed(current, undefined) : Effect.void));
    const notify = (settle: boolean) =>
      Ref.update(state, (s) => ({ ...s, pending: { settle: settle || (s.pending?.settle ?? false) } })).pipe(Effect.andThen(wake));

    yield* eventStream(subscribe, WAKE_TYPES).pipe(
      Stream.runForEach((event) => {
        if (event.type === "server.connected") return Ref.update(state, (s) => ({ ...s, live: true })).pipe(Effect.andThen(notify(false)));
        if (WAKE_TYPE_SET.has(event.type) && eventSessionId(event) === sessionId) return notify(SETTLE_TYPES.has(event.type));
        return Effect.void;
      }),
      Effect.ignore,
      Effect.ensuring(Ref.update(state, (s) => ({ ...s, live: false })).pipe(Effect.andThen(wake))),
      Effect.forkScoped,
    );

    /** Sleep `ms`; an event ends the sleep early. */
    const sleepWakeable = (ms: number) =>
      Effect.gen(function* () {
        const done = yield* Deferred.make<void>();
        yield* Ref.set(waiter, done);
        if ((yield* Ref.get(state)).pending) return;
        yield* Effect.raceFirst(Effect.sleep(ms), Deferred.await(done));
      }).pipe(Effect.ensuring(Ref.set(waiter, null)));

    const gapWait = Effect.gen(function* () {
      for (;;) {
        const { pending, lastWake } = yield* Ref.get(state);
        const gap = lastWake === null ? 0 : lastWake + MIN_WAKE_GAP_MS - (yield* Clock.currentTimeMillis);
        if (!pending || pending.settle || gap <= 0) return;
        const done = yield* Deferred.make<void>();
        yield* Ref.set(waiter, done);
        yield* Effect.raceFirst(Effect.sleep(gap), Deferred.await(done));
      }
    }).pipe(Effect.ensuring(Ref.set(waiter, null)));

    const next = (pollMs: number) =>
      Effect.gen(function* () {
        const before = yield* Ref.get(state);
        if (!before.pending) {
          const interval = before.live ? Math.max(pollMs, EVENT_FALLBACK_POLL_MS) : pollMs;
          const settling = before.settleBudget > 0;
          if (settling) yield* Ref.update(state, (s) => ({ ...s, settleBudget: s.settleBudget - 1 }));
          yield* sleepWakeable(settling ? Math.min(SETTLE_POLL_MS, interval) : interval);
        }
        if (!(yield* Ref.get(state)).pending) return;
        yield* gapWait;
        yield* Effect.sleep(COALESCE_MS);
        const now = yield* Clock.currentTimeMillis;
        yield* Ref.update(state, (s) => ({ ...s, lastWake: now, settleBudget: s.pending?.settle ? SETTLE_RETRIES : s.settleBudget, pending: null }));
      });

    return { live: Effect.map(Ref.get(state), (s) => s.live), next };
  });
