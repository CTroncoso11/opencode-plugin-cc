// Runs a command that waits forever, then sends itself SIGINT through the
// listener runCommand installs. The finalizer must run before the process ends.
import { Console, Effect, Layer } from "effect";
import { runCommand } from "../../../plugins/opencode/src/core/runtime.ts";

const program = Effect.never.pipe(
  Effect.ensuring(Console.log("released")),
  Effect.andThen(() => Effect.succeed(0 as const)),
);

void runCommand("fixture", program, Layer.empty);
setTimeout(() => process.emit("SIGINT", "SIGINT"), 50);
