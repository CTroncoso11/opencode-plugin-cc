// Choosing a model per profile: candidates with their prices, and a suggestion
// for each profile.

import type { ModelPrice } from "./pricing.ts";

/** The weight of input tokens against output tokens when two models are compared by price. */
const blended = (price: ModelPrice): number => (price.input * 3 + price.output) / 4;

export interface Candidate {
  readonly model: string;
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly blended: number;
}

export interface Suggestion {
  readonly profile: string;
  readonly model: string;
  readonly why: string;
}

export const SUGGESTED_PROFILES = ["cheap", "balanced", "strong"] as const;

export interface CandidateFilter {
  readonly provider?: string | undefined;
  readonly search?: string | undefined;
}

/** Priced models, cheapest first; free models show only when `--provider` or `--search` asks for them. */
export function candidatesOf(prices: Iterable<ModelPrice>, { provider, search }: CandidateFilter = {}): ReadonlyArray<Candidate> {
  const needle = search?.toLowerCase();
  return [...prices]
    .filter((price) => blended(price) > 0 || Boolean(provider || needle))
    .filter((price) => !provider || price.model.startsWith(`${provider}/`))
    .filter((price) => !needle || price.model.toLowerCase().includes(needle))
    .map((price) => ({ model: price.model, input: price.input, output: price.output, cacheRead: price.cacheRead, blended: blended(price) }))
    .sort((a, b) => a.blended - b.blended || a.model.localeCompare(b.model));
}

/** The cheapest, the middle and the dearest candidate for `cheap`, `balanced` and `strong`. */
export function suggestionsOf(candidates: ReadonlyArray<Candidate>): ReadonlyArray<Suggestion> {
  const cheapest = candidates[0];
  const dearest = candidates.at(-1);
  const middle = candidates[Math.floor((candidates.length - 1) / 2)];
  if (!cheapest || !dearest || !middle) return [];
  return [
    { profile: "cheap", model: cheapest.model, why: "lowest price" },
    ...(candidates.length > 2 ? [{ profile: "balanced", model: middle.model, why: "middle of the price range" }] : []),
    ...(candidates.length > 1 ? [{ profile: "strong", model: dearest.model, why: "highest price" }] : []),
  ];
}

/** `name=provider/model` pairs of `--apply`; the first problem as a string. */
export function parseAssignments(pairs: ReadonlyArray<string>): ReadonlyArray<readonly [string, string]> | string {
  const result: Array<readonly [string, string]> = [];
  for (const pair of pairs) {
    const at = pair.indexOf("=");
    const name = pair.slice(0, at).trim();
    const model = pair.slice(at + 1).trim();
    if (at < 1 || !/^[A-Za-z0-9._-]+$/.test(name) || !model.includes("/")) return `--apply needs <profile>=<provider/model>, not "${pair}".`;
    result.push([name, model]);
  }
  return result;
}
