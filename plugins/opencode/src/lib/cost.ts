// Cost helpers: amounts, price lookups, cache savings and audit spend groups.

import { localDate } from "./local-day.ts";
import { parseModel, type ModelReference } from "./opencode-server.ts";
import { sumUsage, usageForSession, type MessagePager, type TokenCounts, type Usage, type UsageMessage } from "./usage.ts";

/** Two decimals from $1, up to four below. A cost under $0.0001 shows as "<$0.0001". */
export function formatUSD(value: number | null | undefined): string {
  const amount = Number(value) || 0;
  if (amount === 0 || Math.abs(amount) >= 1) return `$${amount.toFixed(2)}`;
  if (amount > 0 && amount < 0.00005) return "<$0.0001";
  return `$${amount.toFixed(4).replace(/(\.\d\d\d*?)0+$/, "$1")}`;
}

export function formatCount(value: number | null | undefined): string {
  return (Number(value) || 0).toLocaleString("en-US");
}

/** One price tier of a model, per million tokens. */
export interface PriceTier {
  readonly tier?: { readonly size?: number | undefined } | undefined;
  readonly input: number;
  readonly output: number;
  readonly cache?: { readonly read?: number | undefined; readonly write?: number | undefined } | undefined;
}

/** The fields of the server's model list that prices need. */
export interface PricedModel {
  readonly providerID: string;
  readonly id: string;
  readonly modelID?: string | undefined;
  readonly cost?: ReadonlyArray<PriceTier> | undefined;
}

/** The base price of a model: the tier without a context threshold, or the lowest tier. */
export function modelPrice(models: ReadonlyArray<PricedModel> | null | undefined, ref: string | ModelReference | null | undefined): PriceTier | null {
  const parsed = typeof ref === "string" ? parseModel(ref) : ref;
  if (!parsed?.providerID || !parsed.id) return null;
  const match = (models ?? []).find((m) => m.providerID === parsed.providerID && (m.id === parsed.id || m.modelID === parsed.id));
  const tiers = match?.cost ?? [];
  const base = tiers.find((tier) => !tier.tier) ?? [...tiers].sort((a, b) => (a.tier?.size ?? 0) - (b.tier?.size ?? 0))[0];
  return base && Number.isFinite(base.input) ? base : null;
}

/** What the cache reads saved against paying the full input price, in USD. */
export function cacheSavingsUSD(usage: { readonly tokens: { readonly cacheRead: number } } | null | undefined, price: PriceTier | null): number | null {
  if (!price || !usage) return null;
  const perToken = (price.input - (price.cache?.read ?? 0)) / 1_000_000;
  return Math.max(0, usage.tokens.cacheRead * perToken);
}

export interface UsageClient<M extends UsageMessage> extends MessagePager<M> {
  readonly listModels: () => Promise<{ readonly data: ReadonlyArray<PricedModel> }>;
}

/**
 * The session's usage plus `cacheSavingsUSD` for the model that answered.
 * Null when the server cannot be read. `messages` are the window's messages, already read.
 */
export async function sessionUsage<M extends UsageMessage>(
  client: UsageClient<M>,
  sessionId: string,
  sinceMs: number,
  modelRef: string | ModelReference | null | undefined,
  messages: ReadonlyArray<UsageMessage> | null = null,
): Promise<Usage | null> {
  const usage = messages ? sumUsage(messages) : await usageForSession(client, sessionId, sinceMs).catch(() => null);
  if (!usage) return null;
  let savings: number | null = null;
  if (usage.tokens.cacheRead > 0 && modelRef) {
    try {
      savings = cacheSavingsUSD(usage, modelPrice((await client.listModels()).data, modelRef));
    } catch {
      // Prices are optional.
    }
  }
  return { ...usage, cacheSavingsUSD: savings };
}

/** Every token of a usage record, in either shape the server or the companion stores. */
export function totalTokens(tokens: TokenCounts | null | undefined): number {
  if (!tokens) return 0;
  return (tokens.input ?? 0) + (tokens.output ?? 0) + (tokens.reasoning ?? 0)
    + (tokens.cacheRead ?? tokens.cache?.read ?? 0) + (tokens.cacheWrite ?? tokens.cache?.write ?? 0);
}

/** The fields of an audit entry that spend reports read. */
export interface SpendEntry {
  readonly ts: string;
  readonly model?: string | null | undefined;
  readonly workspace?: string | null | undefined;
  readonly costUSD?: number | null | undefined;
  readonly tokens?: TokenCounts | null | undefined;
}

export interface SpendGroup {
  readonly key: string;
  readonly costUSD: number;
  readonly jobs: number;
  readonly tokens: number;
}

export interface SpendSummary {
  readonly costUSD: number;
  readonly jobs: number;
  readonly tokens: number;
  readonly byDay: ReadonlyArray<SpendGroup>;
  readonly byModel: ReadonlyArray<SpendGroup>;
  readonly byWorkspace: ReadonlyArray<SpendGroup>;
}

const costOf = (entry: SpendEntry): number => Number(entry.costUSD) || 0;

function addGroup(groups: Map<string, SpendGroup>, key: string, entry: SpendEntry): void {
  const group = groups.get(key) ?? { key, costUSD: 0, jobs: 0, tokens: 0 };
  groups.set(key, { key, costUSD: group.costUSD + costOf(entry), jobs: group.jobs + 1, tokens: group.tokens + totalTokens(entry.tokens) });
}

/** Groups by cost, most expensive first, then by key. */
export const byCost = <G extends { readonly key: string; readonly costUSD: number }>(groups: Iterable<G>): G[] =>
  [...groups].sort((a, b) => b.costUSD - a.costUSD || a.key.localeCompare(b.key));

/** Spend of audit entries by day (in date order), model and workspace (most expensive first). */
export function summarizeAudit(entries: ReadonlyArray<SpendEntry>): SpendSummary {
  const byDay = new Map<string, SpendGroup>();
  const byModel = new Map<string, SpendGroup>();
  const byWorkspace = new Map<string, SpendGroup>();
  for (const entry of entries) {
    addGroup(byDay, localDate(Date.parse(entry.ts)), entry);
    addGroup(byModel, entry.model ?? "agent default", entry);
    addGroup(byWorkspace, entry.workspace ?? "unknown", entry);
  }
  return {
    costUSD: entries.reduce((sum, entry) => sum + costOf(entry), 0),
    jobs: entries.length,
    tokens: entries.reduce((sum, entry) => sum + totalTokens(entry.tokens), 0),
    byDay: [...byDay.values()].sort((a, b) => a.key.localeCompare(b.key)),
    byModel: byCost(byModel.values()),
    byWorkspace: byCost(byWorkspace.values()),
  };
}
