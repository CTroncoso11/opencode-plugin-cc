import { Effect, Layer } from "effect";
import { TestConsole } from "effect/testing";

export interface CapturedRun<A> {
  readonly value: A;
  readonly stdout: string[];
  readonly stderr: string[];
}

/** Run a program with live Layers and a TestConsole; its value and console lines. */
export function capture<A, E, R>(program: Effect.Effect<A, E, R>, layer: Layer.Layer<R>): Promise<CapturedRun<A>> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const value = yield* program;
      return { value, stdout: (yield* TestConsole.logLines).map(String), stderr: (yield* TestConsole.errorLines).map(String) };
    }).pipe(Effect.provide(Layer.mergeAll(layer, TestConsole.layer))),
  );
}
