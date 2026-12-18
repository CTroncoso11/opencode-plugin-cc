import type { Config } from "../core/domain/config.ts";
import { resolveProfile } from "./config.ts";

/** The models adaptive routing picks among, cheapest first: local (trivial tasks only), cheap, then the escalate list. */
export function routingCandidates(config: Config, trivial: boolean): string[] {
  const { routing, escalate, profiles } = config;
  const refs = [trivial ? routing.localModel : undefined, routing.cheapModel, ...escalate];
  const models = refs.flatMap((ref) => (ref ? [resolveProfile(ref, profiles).model ?? ref] : []));
  return [...new Set(models)];
}
