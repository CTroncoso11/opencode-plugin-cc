// Cross-review claims as one Effect program: the jobs that need a review are
// marked as announced in a single locked update of state.json, so hooks that
// run together never announce the same job twice.

import { Clock, Effect } from "effect";
import { getConfig } from "../lib/config.ts";
import { claimIn, type CrossReviewEntry, type PendingOptions } from "../lib/cross-review.ts";
import { attempt, type CompanionFailure } from "./errors.ts";
import { StateStore } from "./services/StateStore.ts";
import { nowIso } from "./time.ts";

/** Take the jobs of a workspace that need a cross-review; nothing when its `crossReview` setting is off. */
export const claimCrossReviews = (workspace: string, options: PendingOptions = {}): Effect.Effect<ReadonlyArray<CrossReviewEntry>, CompanionFailure, StateStore> =>
  Effect.gen(function* () {
    if (!(yield* attempt(() => getConfig(workspace))).crossReview) return [];
    const notifiedAt = yield* nowIso;
    const now = options.now ?? (yield* Clock.currentTimeMillis);
    return yield* (yield* StateStore).modify(workspace, (state) => {
      const next = { ...state };
      const claimed = claimIn(next, workspace, { ...options, now }, notifiedAt);
      return [claimed, claimed.length > 0 ? next : null];
    });
  });
