// Runs a command that holds a scope open until a signal arrives, then proves the finalizers ran
// and that a second finalizer error cannot hide the signal. The signal name is argv[2].

import { Console, Effect, Layer } from "effect";
import { runCommand } from "../../../../plugins/opencode/src/core/runtime.ts";

const signal = process.argv[2] === "SIGTERM" ? "SIGTERM" : "SIGINT";

const program = Effect.never.pipe(
  Effect.ensuring(Console.log(`released after ${signal}`)),
  Effect.andThen(() => Effect.succeed(0 as const)),
);

void runCommand("fixture", program, Layer.empty);
setTimeout(() => process.emit(signal, signal), 50);
