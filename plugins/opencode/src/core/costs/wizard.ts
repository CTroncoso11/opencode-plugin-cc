// `costs wizard`: choose a model for each profile with the prices side by side.
// Run it once to see the models and suggestions, then again with --apply (or
// --apply-suggested) to store the profiles.

import { Console, Effect, Layer } from "effect";
import { EXIT, type ExitCode } from "../../lib/errors.ts";
import { commandInput } from "../cli.ts";
import { GLOBAL_SCOPE } from "../domain/config.ts";
import { candidatesOf, parseAssignments, suggestionsOf, type Candidate, type Suggestion } from "../domain/model-wizard.ts";
import { priceKey } from "../domain/pricing.ts";
import { UsageError, type CompanionFailure } from "../errors.ts";
import { Pricing, PricingWithServer } from "../services/Pricing.ts";
import { Settings, SettingsLive } from "../services/Settings.ts";
import { Workspace, WorkspaceOnGit } from "../services/Workspace.ts";
import { WizardOptions } from "./options.ts";

const DEFAULT_ROWS = 15;

export interface WizardReport {
  readonly profiles: Readonly<Record<string, string>>;
  readonly models: ReadonlyArray<Candidate>;
  readonly total: number;
  readonly suggestions: ReadonlyArray<Suggestion>;
  readonly applied: ReadonlyArray<readonly [string, string]>;
  readonly priceTable: "ready" | "empty";
}

/** `rows` entries spread evenly over a sorted list, so the cheapest and the dearest both show. */
export function spread<A>(items: ReadonlyArray<A>, rows: number): ReadonlyArray<A> {
  if (items.length <= rows || rows < 2) return items.slice(0, rows);
  return Array.from({ length: rows }, (_, index) => items[Math.round((index * (items.length - 1)) / (rows - 1))]).filter((item): item is A => item !== undefined);
}

const usd = (price: number): string => `$${price.toFixed(2)}`;

export function renderWizard(report: WizardReport): string {
  const lines = ["## Model wizard", ""];
  const current = Object.entries(report.profiles);
  lines.push(`Profiles now: ${current.length > 0 ? current.map(([name, model]) => `${name} = ${model}`).join(", ") : "none"}`, "");
  if (report.priceTable === "empty") {
    lines.push("No prices are available: start OpenCode (the server lists model prices) or set pricing.fallback.");
    return lines.join("\n");
  }
  lines.push(`### Models (USD per 1M tokens, ${report.models.length} of ${report.total} shown, cheapest first)`, "");
  lines.push("| Model | Input | Output | Cache read |", "| --- | --- | --- | --- |");
  lines.push(...report.models.map((m) => `| ${m.model} | ${usd(m.input)} | ${usd(m.output)} | ${usd(m.cacheRead)} |`));
  lines.push("", "### Suggested profiles", "");
  lines.push(...(report.suggestions.length > 0 ? report.suggestions.map((s) => `- **${s.profile}**: ${s.model} (${s.why})`) : ["- none"]));
  if (report.applied.length > 0) lines.push("", "### Stored", "", ...report.applied.map(([name, model]) => `- ${name} = ${model}`));
  else lines.push("", "Store them: costs wizard --apply <profile>=<provider/model> [--apply ...], or --apply-suggested.");
  return lines.join("\n");
}

export const wizardCommand = (argv: ReadonlyArray<string>): Effect.Effect<ExitCode, CompanionFailure, Settings | Pricing | Workspace> =>
  Effect.gen(function* () {
    const { options, workspace } = yield* commandInput(argv, WizardOptions);
    const settings = yield* Settings;
    const scope = options.scope ?? GLOBAL_SCOPE;
    if (scope !== "workspace" && scope !== GLOBAL_SCOPE) return yield* new UsageError({ message: `--scope is global or workspace, not "${scope}".` });
    const rows = options.limit === undefined ? DEFAULT_ROWS : Number(options.limit);
    if (!Number.isInteger(rows) || rows < 1) return yield* new UsageError({ message: `--limit needs a whole number above 0, not "${options.limit}".` });

    const table = yield* (yield* Pricing).table(workspace);
    const all = candidatesOf(table.prices.values());
    const candidates = candidatesOf(table.prices.values(), { provider: options.provider, search: options.search });
    const suggestions = suggestionsOf(candidates.filter(({ blended }) => blended > 0));

    const assignments = options["apply-suggested"] ? suggestions.map((s) => [s.profile, s.model] as const) : parseAssignments(options.apply ?? []);
    if (typeof assignments === "string") return yield* new UsageError({ message: assignments });
    if (options["apply-suggested"] && assignments.length === 0) return yield* new UsageError({ message: "No priced model matches, so there is nothing to suggest." });
    for (const [, model] of assignments) {
      if (table.prices.size > 0 && !table.prices.has(priceKey(model))) {
        return yield* new UsageError({ message: `${model} is not in the price table. Pick one from the list: costs wizard --search <text>.` });
      }
    }
    const target = scope === "workspace" ? workspace : GLOBAL_SCOPE;
    for (const [name, model] of assignments) yield* settings.set(target, ["profiles", name], model);

    const { profiles } = yield* settings.get(workspace);
    const report: WizardReport = {
      profiles, models: spread(candidates, rows), total: candidates.length, suggestions, applied: assignments,
      priceTable: all.length > 0 ? "ready" : "empty",
    };
    yield* Console.log(options.json ? JSON.stringify(report, null, 2) : renderWizard(report));
    return EXIT.OK;
  });

export const program = wizardCommand;
export const layer = Layer.mergeAll(SettingsLive, PricingWithServer, WorkspaceOnGit);
