// What the batch and billing calls share: provider names, base URLs, versions.

export type Env = Readonly<Record<string, string | undefined>>;

export const PROVIDERS = ["anthropic", "openai"] as const;
export type Provider = (typeof PROVIDERS)[number];

export interface Model {
  readonly provider: string;
  readonly id: string;
}

export const ANTHROPIC_VERSION = "2023-06-01";

const OFFICIAL_BASE: Readonly<Record<Provider, string>> = { anthropic: "https://api.anthropic.com", openai: "https://api.openai.com" };
const BASE_ENV: Readonly<Record<Provider, string>> = { anthropic: "ANTHROPIC_BASE_URL", openai: "OPENAI_BASE_URL" };
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

const isTrusted = (provider: Provider, base: string): boolean => {
  if (!URL.canParse(base)) return false;
  const url = new URL(base);
  return url.host === new URL(OFFICIAL_BASE[provider]).host ? url.protocol === "https:" : LOOPBACK_HOSTS.has(url.hostname);
};

/**
 * The API base of a provider. `<PROVIDER>_BASE_URL` counts only when it names
 * the official host or a loopback address, so a proxy in that variable never
 * receives the API key.
 */
export const baseOf = (provider: Provider, env: Env): string => {
  const override = env[BASE_ENV[provider]]?.replace(/\/+$/, "");
  return override && isTrusted(provider, override) ? override : OFFICIAL_BASE[provider];
};

/** "provider/model#variant" as the provider's own model id. */
export function splitModel(ref: string): Model {
  const [name = ""] = ref.split("#");
  const slash = name.indexOf("/");
  return slash < 0 ? { provider: "", id: name } : { provider: name.slice(0, slash), id: name.slice(slash + 1) };
}
