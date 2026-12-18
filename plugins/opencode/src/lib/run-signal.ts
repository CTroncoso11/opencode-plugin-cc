// The interruption of the command that runs JavaScript code, as an
// AbortSignal that follows that code across awaits: a task run started deep
// inside JavaScript (model routing, flows) is interrupted with its command.

import { AsyncLocalStorage } from "node:async_hooks";

const storage = new AsyncLocalStorage<AbortSignal>();

/** Run `run` with `signal` as the run signal of everything it starts. */
export function withRunSignal<A>(signal: AbortSignal, run: () => Promise<A>): Promise<A> {
  return storage.run(signal, run);
}

/** The run signal of the current call, if a command set one. */
export function runSignal(): AbortSignal | undefined {
  return storage.getStore();
}
