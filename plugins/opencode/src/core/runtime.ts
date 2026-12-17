import { Effect, Layer, LogLevel, References } from "effect";
import type { ExitCode } from "../lib/errors.ts";
import { outcomeOf, type CompanionFailure } from "./errors.ts";

const LOG_LEVEL_ENV = "OPENCODE_COMPANION_LOG_LEVEL";

function logLevelFromEnv(): LogLevel.LogLevel {
  const wanted = process.env[LOG_LEVEL_ENV]?.toLowerCase();
  return LogLevel.values.find((level) => level.toLowerCase() === wanted) ?? "Warn";
}

/** Logs go to stderr, so stdout carries only the command's output. */
const Logging = Layer.mergeAll(
  Layer.succeed(References.LogToStderr, true),
  Layer.succeed(References.MinimumLogLevel, logLevelFromEnv()),
);

const SIGNALS = ["SIGINT", "SIGTERM"] as const;
type Signal = (typeof SIGNALS)[number];

/**
 * Run a command program with its services and settle on an exit code. A typed
 * failure is printed as one line on stderr. SIGINT and SIGTERM interrupt the
 * program, so its finalizers (locks, sessions, worktrees) run; then the signal
 * is raised again and ends the process the way it ends a JavaScript subcommand
 * (exit status 130 or 143 in a POSIX shell), so the promise does not settle.
 */
export function runCommand<R>(
  name: string,
  program: Effect.Effect<ExitCode, CompanionFailure, R>,
  services: Layer.Layer<R>,
): Promise<ExitCode> {
  const fiber = Effect.runFork(program.pipe(Effect.provide(Layer.mergeAll(services, Logging))));
  let received: Signal | undefined;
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
      const outcome = outcomeOf(exit);
      if (outcome.message !== undefined) console.error(`opencode-companion ${name}: ${outcome.message}`);
      resolve(outcome.exitCode);
    });
  });
}
