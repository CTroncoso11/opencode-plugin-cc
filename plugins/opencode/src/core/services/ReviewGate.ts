import { Context, Effect, Layer } from "effect";
import { resetGateBaseline } from "../../../scripts/lib/review-gate.mjs";
import { messageOf, StateError } from "../errors.ts";

/** The stop review gate's record of what it last reviewed. */
export class ReviewGate extends Context.Service<ReviewGate, {
  /** Start from the current tree: a clean tree becomes the baseline; a dirty one is reviewed at the first stop. */
  readonly resetBaseline: (workspace: string) => Effect.Effect<void, StateError>;
}>()("opencode/ReviewGate") {}

export const ReviewGateLive = Layer.succeed(ReviewGate, {
  resetBaseline: (workspace) =>
    Effect.tryPromise({ try: () => resetGateBaseline(workspace), catch: (cause) => new StateError({ message: messageOf(cause), cause }) }),
});
