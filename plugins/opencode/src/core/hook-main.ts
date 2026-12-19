// The one boundary of a Claude Code hook. A hook must never break the user's
// session: whatever the program does, the process ends the way the hook says.
// SIGINT and SIGTERM interrupt the program so its finalizers run, then the
// signal is raised again, as for a command (core/runtime.ts).

import { Effect } from "effect";
import { defectsAsFailures, failureInfo, type CompanionFailure } from "./errors.ts";

const SIGNALS = ["SIGINT", "SIGTERM"] as const;

/**
 * Run a hook program to its end. A failure, a defect or an interruption calls
 * `onFailure` with a one-line message; the returned promise always resolves,
 * unless a signal ended the process.
 */
export function runHook(program: Effect.Effect<void, CompanionFailure>, onFailure: (message: string) => void): Promise<void> {
  const fiber = Effect.runFork(defectsAsFailures(program));
  let received: (typeof SIGNALS)[number] | undefined;
  const listeners = SIGNALS.map((signal) => [signal, () => {
    received = signal;
    fiber.interruptUnsafe();
  }] as const);
  for (const [signal, listener] of listeners) process.once(signal, listener);
  return new Promise((resolve) => {
    fiber.addObserver((exit) => {
      for (const [signal, listener] of listeners) process.off(signal, listener);
      if (received !== undefined) {
        process.kill(process.pid, received);
        return;
      }
      if (exit._tag === "Failure") onFailure(failureInfo(exit.cause).message);
      resolve();
    });
  });
}
