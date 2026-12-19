// The review cache as Effect programs: the entry is written atomically, then
// the oldest entries are pruned. Best effort: a failure only means the review
// is not cached.

import path from "node:path";
import { Effect } from "effect";
import { CACHE_VERSION, cacheDir, cacheName, pruneReviewCache, readReviewCache } from "../lib/review.ts";
import type { ReviewCacheEntry } from "./domain/review.ts";
import { attempt, defectsAsFailures } from "./errors.ts";
import { writeJsonAtomic } from "./fs.ts";
import { nowIso } from "./time.ts";

/** A cached review; null on a miss. A key that is not hexadecimal fails. */
export const readCache = (workspace: string, key: string) => attempt(() => readReviewCache(workspace, key));

/** Save a finished review and keep only the newest entries; null when saved, else why it was not. Never fails. */
export const writeCache = (workspace: string, key: string, entry: Omit<ReviewCacheEntry, "createdAt">, createdAt?: string): Effect.Effect<string | null> =>
  defectsAsFailures(Effect.gen(function* () {
    const file = yield* attempt(() => path.join(cacheDir(workspace), cacheName(key)));
    yield* writeJsonAtomic(file, { version: CACHE_VERSION, createdAt: createdAt ?? (yield* nowIso), ...entry });
    yield* attempt(() => pruneReviewCache(workspace));
    return null;
  })).pipe(Effect.catch((failure) => Effect.succeed(failure.message)));
