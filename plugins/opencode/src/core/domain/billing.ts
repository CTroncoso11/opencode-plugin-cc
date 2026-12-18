// Provider billing, to compare with the costs the plugin recorded.

import { Option, Schema } from "effect";
import type { Env } from "./batch.ts";
import type { HttpRequest } from "./http.ts";

export const BILLING_PROVIDERS = ["anthropic", "openai"] as const;
export type BillingProvider = (typeof BILLING_PROVIDERS)[number];

const DEFAULT_KEY_ENV: Readonly<Record<BillingProvider, string>> = { anthropic: "ANTHROPIC_ADMIN_KEY", openai: "OPENAI_ADMIN_KEY" };
const BASE: Readonly<Record<BillingProvider, string>> = { anthropic: "https://api.anthropic.com", openai: "https://api.openai.com" };
const BASE_ENV: Readonly<Record<BillingProvider, string>> = { anthropic: "ANTHROPIC_BASE_URL", openai: "OPENAI_BASE_URL" };
const ANTHROPIC_VERSION = "2023-06-01";
const PAGE_DAYS = 31;

/** The name of the environment variable that holds a provider's admin key: `billing.keys`, else the default. */
export const keyEnvOf = (provider: BillingProvider, keys: Readonly<Record<string, string>>): string => keys[provider] ?? DEFAULT_KEY_ENV[provider];

export interface BillingRange {
  readonly fromMs: number;
  readonly toMs: number;
}

const base = (provider: BillingProvider, env: Env): string => (env[BASE_ENV[provider]] ?? BASE[provider]).replace(/\/+$/, "");

/** The request for one page of the provider's cost report. */
export function costCall(provider: BillingProvider, range: BillingRange, adminKey: string, page: string | null, env: Env): HttpRequest {
  const url = new URL(provider === "anthropic" ? "/v1/organizations/cost_report" : "/v1/organization/costs", base(provider, env));
  if (provider === "anthropic") {
    url.searchParams.set("starting_at", new Date(range.fromMs).toISOString());
    url.searchParams.set("ending_at", new Date(range.toMs).toISOString());
  } else {
    url.searchParams.set("start_time", String(Math.floor(range.fromMs / 1000)));
    url.searchParams.set("end_time", String(Math.floor(range.toMs / 1000)));
  }
  url.searchParams.set("bucket_width", "1d");
  url.searchParams.set("limit", String(PAGE_DAYS));
  if (page) url.searchParams.set("page", page);
  const headers = provider === "anthropic" ? { "x-api-key": adminKey, "anthropic-version": ANTHROPIC_VERSION } : { authorization: `Bearer ${adminKey}` };
  return { url: url.toString(), method: "GET", headers };
}

const Bucket = Schema.Struct({ results: Schema.optional(Schema.Array(Schema.Record(Schema.String, Schema.Unknown))) });
const Page = Schema.Struct({
  data: Schema.Array(Bucket),
  has_more: Schema.optional(Schema.Boolean),
  next_page: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodePage = Schema.decodeUnknownOption(Page);

export interface CostPage {
  readonly costUSD: number;
  readonly next: string | null;
}

const finite = (value: unknown): number => {
  const number = typeof value === "string" ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) ? number : 0;
};

const amountUSD = (provider: BillingProvider, result: Readonly<Record<string, unknown>>): number => {
  const amount = result["amount"];
  if (provider === "anthropic") return finite(amount) / 100;
  return typeof amount === "object" && amount !== null && "value" in amount ? finite(amount.value) : 0;
};

/** The USD of one page; Anthropic reports cents, OpenAI dollars. None when the page is not a cost report. */
export function parseCostPage(provider: BillingProvider, text: string): Option.Option<CostPage> {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return Option.none();
  }
  return Option.map(decodePage(body), (page) => ({
    costUSD: page.data.reduce((sum, bucket) => sum + (bucket.results ?? []).reduce((inner, result) => inner + amountUSD(provider, result), 0), 0),
    next: page.has_more && page.next_page ? page.next_page : null,
  }));
}

export type BillingComparison =
  | { readonly provider: BillingProvider; readonly status: "compared"; readonly recordedUSD: number; readonly billedUSD: number; readonly differenceUSD: number; readonly differencePercent: number | null }
  | { readonly provider: BillingProvider; readonly status: "not available"; readonly reason: string };

export function compare(provider: BillingProvider, recordedUSD: number, billedUSD: number): BillingComparison {
  const differenceUSD = billedUSD - recordedUSD;
  return { provider, status: "compared", recordedUSD, billedUSD, differenceUSD, differencePercent: recordedUSD > 0 ? (differenceUSD / recordedUSD) * 100 : null };
}

export const notAvailable = (provider: BillingProvider, reason: string): BillingComparison => ({ provider, status: "not available", reason });
