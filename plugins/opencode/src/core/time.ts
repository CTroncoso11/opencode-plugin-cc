// Time through Clock, so TestClock drives it in tests.

import { Clock, Effect } from "effect";

/** The current time as an ISO string, the format of job record timestamps. */
export const nowIso: Effect.Effect<string> = Effect.map(Clock.currentTimeMillis, (ms) => new Date(ms).toISOString());

/** Local midnight of today, in epoch ms (daily budgets). */
export const startOfDay: Effect.Effect<number> = Effect.map(Clock.currentTimeMillis, (ms) => {
  const day = new Date(ms);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
});

/** Milliseconds since an ISO timestamp; none when it does not parse. */
export const millisSince = (iso: string | null | undefined): Effect.Effect<number | null> =>
  Effect.map(Clock.currentTimeMillis, (now) => {
    const start = iso ? Date.parse(iso) : Number.NaN;
    return Number.isFinite(start) ? now - start : null;
  });
