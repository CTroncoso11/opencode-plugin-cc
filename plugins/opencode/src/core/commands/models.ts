import { Console, Effect, Layer } from "effect";
import { EXIT } from "../../lib/errors.ts";
import { ROUTED_COMMANDS, routingLines, routingRow } from "../../lib/model-routing.ts";
import { commandInput } from "../cli.ts";
import { ModelsOptions } from "../domain/flags.ts";
import type { ModelEntry } from "../domain/models.ts";
import { OpenCode, OpenCodeLive } from "../services/OpenCode.ts";
import { Settings, SettingsLive } from "../services/Settings.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";

/** Base prices of a model, USD per 1M tokens. */
export interface ModelPrice {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number | null;
  readonly tiered: boolean;
}

/** One row of `models`, in the key order of `models --json`. */
export interface CatalogRow {
  readonly model: string;
  readonly name: string;
  readonly type: string;
  readonly status: string | null;
  readonly enabled: boolean;
  readonly context: number | null;
  readonly output: number | null;
  readonly price: ModelPrice | null;
  readonly variants: ReadonlyArray<string>;
  readonly usedAs: ReadonlyArray<string>;
}

export interface CatalogFilter {
  readonly provider?: string | undefined;
  readonly search?: string | undefined;
  readonly all?: boolean | undefined;
  readonly profiles?: Readonly<Record<string, string>> | undefined;
  readonly serverDefault?: string | null | undefined;
}

const isListed = (model: ModelEntry, all: boolean): boolean =>
  all || (model.enabled !== false && (model.type ?? "chat") === "chat" && model.status !== "deprecated");

function catalogRow(m: ModelEntry, profiles: Readonly<Record<string, string>>, serverDefault: string | null): CatalogRow {
  const model = `${m.providerID}/${m.id}`;
  const costs = m.cost ?? [];
  const base = costs.find((c) => !c.tier) ?? costs[0];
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
    price: base ? { input: base.input, output: base.output, cacheRead: base.cache?.read ?? null, tiered: costs.length > 1 } : null,
    variants: (m.variants ?? []).map((v) => v.id),
    usedAs,
  };
}

/**
 * The models to list, sorted by provider and id, with base prices and the
 * profiles that point at each one.
 */
export function catalog(models: ReadonlyArray<ModelEntry>, { provider, search, all = false, profiles = {}, serverDefault = null }: CatalogFilter = {}): CatalogRow[] {
  const needle = typeof search === "string" ? search.toLowerCase() : null;
  return models
    .filter((m) => isListed(m, all))
    .filter((m) => !provider || m.providerID === provider)
    .map((m) => catalogRow(m, profiles, serverDefault))
    .filter((m) => !needle || m.model.toLowerCase().includes(needle) || m.name.toLowerCase().includes(needle))
    .sort((a, b) => a.model.localeCompare(b.model));
}

export function formatTokens(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return "?";
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
  return String(n);
}

const usd = (value: number | null): string => (value !== null && Number.isFinite(value) ? `$${+value.toFixed(4)}` : "?");

export function formatPrice(price: ModelPrice | null): string {
  if (!price) return "?";
  if (!price.input && !price.output) return "free";
  return `${usd(price.input)} / ${usd(price.output)} / ${usd(price.cacheRead)}${price.tiered ? " (tiered)" : ""}`;
}

function catalogTable(rows: ReadonlyArray<CatalogRow>, typed: boolean): string[] {
  if (rows.length === 0) return ["No models match."];
  const lines = [
    `| Model | Name |${typed ? " Type |" : ""} Context | Max output | Price | Variants | Used as |`,
    `| --- | --- |${typed ? " --- |" : ""} --- | --- | --- | --- | --- |`,
  ];
  for (const m of rows) {
    const type = typed ? ` ${m.type}${m.enabled ? "" : ", disabled"}${m.status === "deprecated" ? ", deprecated" : ""} |` : "";
    lines.push(`| ${m.model} | ${m.name} |${type} ${formatTokens(m.context)} | ${formatTokens(m.output)} | ${formatPrice(m.price)} | ${m.variants.join(", ") || "-"} | ${m.usedAs.join(", ") || "-"} |`);
  }
  return lines;
}

/** The model of every routed command in a workspace. */
export const routingTable = (workspace: string) =>
  Effect.gen(function* () {
    const settings = yield* Settings;
    return yield* Effect.forEach(ROUTED_COMMANDS, (command) =>
      settings.model(undefined, { workspace, command }).pipe(Effect.map((choice) => routingRow(command, choice))));
  });

export const models = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { options, workspace } = yield* commandInput(argv, ModelsOptions);
    const all = options.all === true;
    const listed = yield* (yield* OpenCode).models(workspace, { all });
    const config = yield* (yield* Settings).get(workspace);
    const rows = catalog(listed.models, { ...options, all, profiles: config.profiles, serverDefault: listed.serverDefault });
    const routing = yield* routingTable(workspace);
    const exitCode = listed.models.length === 0 ? EXIT.FAILED : EXIT.OK;
    const warning = listed.models.length === 0
      ? "OpenCode listed no models. Check the providers with /opencode:setup, or run the command again if OpenCode is still loading this folder."
      : listed.complete ? null : "The model list was still changing; it may be incomplete. Run the command again.";
    if (warning) yield* Console.error(`opencode-companion models: ${warning}`);

    if (options.json) {
      yield* Console.log(JSON.stringify({
        workspace,
        serverDefault: listed.serverDefault,
        profiles: config.profiles,
        routing,
        complete: listed.complete,
        models: rows,
      }, null, 2));
      return exitCode;
    }

    yield* Console.log([
      "## OpenCode Models\n",
      `- Server default: ${listed.serverDefault ?? "(unknown)"}`,
      `- Shown: ${rows.length}${all ? " models of every type" : " enabled chat models (--all for every model)"}`,
      "- Prices: USD per 1M tokens (input / output / cache read)\n",
      ...catalogTable(rows, all),
      "",
      ...routingLines(config, routing),
    ].join("\n"));
    return exitCode;
  });

export const layer = Layer.mergeAll(OpenCodeLive, SettingsLive, WorkspaceOnGit);
