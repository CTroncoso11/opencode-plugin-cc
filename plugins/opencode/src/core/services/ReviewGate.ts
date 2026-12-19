import { Context, Effect, Layer } from "effect";
import { messageOf, StateError } from "../errors.ts";

/** The stop review gate's record of what it last reviewed. */
export class ReviewGate extends Context.Service<ReviewGate, {
  /** Start from the current tree: a clean tree becomes the baseline; a dirty one is reviewed at the first stop. */
  readonly resetBaseline: (workspace: string) => Effect.Effect<void, StateError>;
}>()("opencode/ReviewGate") {}

/** The gate state loads when the baseline is reset, not with the service. */
export const ReviewGateLive = Layer.succeed(ReviewGate, {
  resetBaseline: (workspace) =>
    Effect.gen(function* () {
      const { resetGateBaseline, layer } = yield* Effect.promise(() => import("../gate-state.ts"));
      yield* resetGateBaseline(workspace).pipe(Effect.provide(layer));
    }).pipe(Effect.mapError((cause) => new StateError({ message: messageOf(cause), cause }))),
});
