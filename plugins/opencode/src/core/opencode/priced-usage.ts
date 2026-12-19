// A session's usage with the cache savings of the model that answered.

import { Effect, Option } from "effect";
import { formatModel, type ModelReference } from "../../lib/opencode-server.ts";
import { sumUsage, type Usage, type UsageMessage } from "../../lib/usage.ts";
import { cacheSavings } from "../domain/pricing.ts";
import type { OpenCodeError } from "../errors.ts";
import { decodeModels } from "../services/OpenCode.ts";
import { priceOf, type PriceCache } from "../services/Pricing.ts";
import type { Settings } from "../services/Settings.ts";
import { usageForSession, type MessageSource } from "./usage.ts";

/** Where a priced usage reads: the session's messages and the server's model list. */
export interface UsageSource<M extends UsageMessage> {
  readonly messages: MessageSource<M>;
  readonly listModels: Effect.Effect<{ readonly data: ReadonlyArray<unknown> }, OpenCodeError>;
}

/**
 * The session's usage plus `cacheSavingsUSD` for the model that answered,
 * priced by the shared price table (core/services/Pricing.ts). None when the
 * server cannot be read. `messages` are the window's messages, already read.
 */
export const pricedUsage = <M extends UsageMessage>(
  source: UsageSource<M>,
  sessionId: string,
  sinceMs: number,
  modelRef: string | ModelReference | null | undefined,
  messages: ReadonlyArray<UsageMessage> | null,
  directory: string,
): Effect.Effect<Option.Option<Usage>, never, Settings | PriceCache> =>
  Effect.gen(function* () {
    const usage = messages
      ? sumUsage(messages)
      : yield* usageForSession(source.messages, sessionId, sinceMs).pipe(Effect.catch(() => Effect.succeed(null)));
    if (!usage) return Option.none();
    const model = typeof modelRef === "string" ? modelRef : formatModel(modelRef);
    let savings: number | null = null;
    if (usage.tokens.cacheRead > 0 && model) {
      const price = yield* priceOf(() => Effect.map(source.listModels, (listed) => decodeModels(listed.data)), model, directory);
      savings = Option.isSome(price) ? cacheSavings(price.value, usage.tokens.cacheRead) : null;
    }
    return Option.some({ ...usage, cacheSavingsUSD: savings });
  });
