// The code mode API calls in flight in this process. The script runner and the
// API module are separate bundles, so the count lives on globalThis.

interface ApiActivity {
  pending: number;
  readonly idle: Array<() => void>;
}

declare global {
  var opencodeApiActivity: ApiActivity | undefined;
}

function activity(): ApiActivity {
  globalThis.opencodeApiActivity ??= { pending: 0, idle: [] };
  return globalThis.opencodeApiActivity;
}

/** Count `call` as in flight until it settles. */
export function trackCall<A>(call: Promise<A>): Promise<A> {
  const state = activity();
  state.pending += 1;
  return call.finally(() => {
    state.pending -= 1;
    if (state.pending === 0) for (const resolve of state.idle.splice(0)) resolve();
  });
}

const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * Resolves once no API call is in flight, also after the callbacks of the last
 * one ran (they may start another call).
 */
export async function apiIdle(): Promise<void> {
  const state = activity();
  for (;;) {
    if (state.pending > 0) await new Promise<void>((resolve) => state.idle.push(resolve));
    await nextTurn();
    if (state.pending === 0) return;
  }
}
