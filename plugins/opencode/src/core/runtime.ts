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

/**
 * Run a command program with its services and settle on an exit code. A typed
 * failure is printed as one line on stderr. SIGINT and SIGTERM interrupt the
 * program, so its finalizers (locks, sessions, worktrees) run before exit.
 */
export function runCommand<R>(
  name: string,
  program: Effect.Effect<ExitCode, CompanionFailure, R>,
  services: Layer.Layer<R>,
): Promise<ExitCode> {
  const fiber = Effect.runFork(program.pipe(Effect.provide(Layer.mergeAll(services, Logging))));
  const interrupt = () => fiber.interruptUnsafe();
  for (const signal of SIGNALS) process.once(signal, interrupt);
  return new Promise((resolve) => {
    fiber.addObserver((exit) => {
      for (const signal of SIGNALS) process.off(signal, interrupt);
      const outcome = outcomeOf(exit);
      if (outcome.message !== undefined) console.error(`opencode-companion ${name}: ${outcome.message}`);
      resolve(outcome.exitCode);
    });
  });
}
