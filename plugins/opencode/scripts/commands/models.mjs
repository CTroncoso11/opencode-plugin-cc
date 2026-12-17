import { EXIT } from "../lib/errors.mjs";
import { commandContext } from "../lib/cli.mjs";
import { getConfig } from "../lib/config.mjs";
import { connect, formatModel, listModelsSettled, MODEL_TYPES } from "../lib/opencode-server.mjs";
import { renderRouting, routingTable } from "../lib/model-routing.mjs";

export const schema = {
  valueOptions: ["provider", "search"],
  booleanOptions: ["json", "all"],
};

export async function run(argv) {
  const { options, workspace } = await commandContext(argv, schema);
  const client = await connect({ cwd: workspace });
  const listed = await listModelsSettled(client, { types: options.all ? MODEL_TYPES : undefined });
  const serverDefault = await client.defaultModel().catch(() => null);
  const config = getConfig(workspace);
  const defaultRef = formatModel(serverDefault);
  const models = catalog(listed.data, { ...options, profiles: config.profiles, serverDefault: defaultRef });
  const warning = listed.data.length === 0
    ? "OpenCode listed no models. Check the providers with /opencode:setup, or run the command again if OpenCode is still loading this folder."
    : listed.settled ? null : "The model list was still changing; it may be incomplete. Run the command again.";
  if (warning) console.error(`opencode-companion models: ${warning}`);

  if (options.json) {
    console.log(JSON.stringify({
      workspace,
      serverDefault: defaultRef,
      profiles: config.profiles,
      routing: routingTable(workspace),
      complete: listed.settled,
      models,
    }, null, 2));
    return listed.data.length === 0 ? EXIT.FAILED : EXIT.OK;
  }

  console.log("## OpenCode Models\n");
  console.log(`- Server default: ${defaultRef ?? "(unknown)"}`);
  console.log(`- Shown: ${models.length}${options.all ? " models of every type" : " enabled chat models (--all for every model)"}`);
  console.log("- Prices: USD per 1M tokens (input / output / cache read)\n");
  if (models.length > 0) {
    const typed = Boolean(options.all);
    console.log(`| Model | Name |${typed ? " Type |" : ""} Context | Max output | Price | Variants | Used as |`);
    console.log(`| --- | --- |${typed ? " --- |" : ""} --- | --- | --- | --- | --- |`);
    for (const m of models) {
      const type = typed ? ` ${m.type}${m.enabled ? "" : ", disabled"}${m.status === "deprecated" ? ", deprecated" : ""} |` : "";
      console.log(`| ${m.model} | ${m.name} |${type} ${formatTokens(m.context)} | ${formatTokens(m.output)} | ${formatPrice(m.price)} | ${m.variants.join(", ") || "-"} | ${m.usedAs.join(", ") || "-"} |`);
    }
  } else {
    console.log("No models match.");
  }
  console.log("");
  console.log(renderRouting(workspace).join("\n"));
  return listed.data.length === 0 ? EXIT.FAILED : EXIT.OK;
}

/**
 * The models to list, sorted by provider and id, with base prices and the
 * profiles that point at each one.
 * @param {object[]} models - ModelInfo list from the server
 * @param {{ provider?: string, search?: string, all?: boolean, profiles?: Record<string, string>, serverDefault?: string|null }} filter
 */
export function catalog(models, { provider, search, all, profiles = {}, serverDefault = null } = {}) {
  const needle = typeof search === "string" ? search.toLowerCase() : null;
  return models
    .filter((m) => all || (m.enabled !== false && (m.type ?? "chat") === "chat" && m.status !== "deprecated"))
    .filter((m) => !provider || m.providerID === provider)
    .map((m) => {
      const model = `${m.providerID}/${m.id}`;
      const base = (m.cost ?? []).find((c) => !c.tier) ?? m.cost?.[0];
      const usedAs = Object.entries(profiles)
        .filter(([, ref]) => ref.split("#")[0] === model)
        .map(([name]) => `profile ${name}`);
      if (serverDefault === model) usedAs.unshift("server default");
      return {
        model,
        name: m.name ?? m.id,
        type: m.type ?? "chat",
        status: m.status ?? null,
        enabled: m.enabled !== false,
        context: m.limit?.context ?? null,
        output: m.limit?.output ?? null,
        price: base ? { input: base.input, output: base.output, cacheRead: base.cache?.read ?? null, tiered: (m.cost ?? []).length > 1 } : null,
        variants: (m.variants ?? []).map((v) => v.id),
        usedAs,
      };
    })
    .filter((m) => !needle || m.model.toLowerCase().includes(needle) || m.name.toLowerCase().includes(needle))
    .sort((a, b) => a.model.localeCompare(b.model));
}

/**
 * @param {number|null} n
 * @returns {string}
 */
export function formatTokens(n) {
  if (!Number.isFinite(n)) return "?";
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
  return String(n);
}

/**
 * @param {{ input: number, output: number, cacheRead: number|null, tiered: boolean }|null} price
 * @returns {string}
 */
export function formatPrice(price) {
  if (!price) return "?";
  if (!price.input && !price.output) return "free";
  const usd = (value) => (Number.isFinite(value) ? `$${+value.toFixed(4)}` : "?");
  return `${usd(price.input)} / ${usd(price.output)} / ${usd(price.cacheRead)}${price.tiered ? " (tiered)" : ""}`;
}
