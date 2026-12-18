// `costs billing`: compare the costs the plugin recorded with the provider's
// own billing (OpenAI and Anthropic cost reports). Needs an admin key in the
// environment; without one the comparison is "not available".

import { Clock, Console, Effect, Layer } from "effect";
import { formatUSD } from "../../lib/cost.ts";
import { EXIT, type ExitCode } from "../../lib/errors.ts";
import { commandInput } from "../cli.ts";
import { reportRange } from "../commands/cost.ts";
import { BILLING_PROVIDERS, compare, costCall, keyEnvOf, notAvailable, parseCostPage, type BillingComparison, type BillingProvider, type BillingRange } from "../domain/billing.ts";
import type { LedgerRecord } from "../domain/cost-report.ts";
import { isOk } from "../domain/http.ts";
import { splitModel, type Env } from "../domain/provider.ts";
import { type CompanionFailure } from "../errors.ts";
import { startOfDay } from "../time.ts";
import { CostLedger, CostLedgerLive } from "../services/CostLedger.ts";
import { Http, HttpLive } from "../services/Http.ts";
import { Settings, SettingsLive } from "../services/Settings.ts";
import { Workspace, WorkspaceOnGit } from "../services/Workspace.ts";
import { BillingOptions } from "./options.ts";

const MAX_PAGES = 20;
const SNIPPET_CHARS = 200;

/** What a provider billed for the range; the first problem as `Error` text when it cannot be read. */
const billedUSD = (provider: BillingProvider, range: BillingRange, adminKey: string, env: Env) =>
  Effect.gen(function* () {
    const http = yield* Http;
    let total = 0;
    let page: string | null = null;
    for (let pages = 0; pages < MAX_PAGES; pages++) {
      const response = yield* http.send(costCall(provider, range, adminKey, page, env));
      if (!isOk(response)) return yield* Effect.fail(`${provider} answered ${response.status}: ${response.text.slice(0, SNIPPET_CHARS).replace(/\s+/g, " ")}${response.status === 401 || response.status === 403 ? " (the key needs organization admin rights)" : ""}`);
      const parsed = parseCostPage(provider, response.text);
      if (parsed._tag === "None") return yield* Effect.fail(`${provider} sent an answer that is not a cost report`);
      total += parsed.value.costUSD;
      if (!parsed.value.next) return total;
      page = parsed.value.next;
    }
    return total;
  }).pipe(Effect.mapError((error) => (typeof error === "string" ? error : error.message)));

const recordedBy = (records: ReadonlyArray<LedgerRecord>, provider: string): number =>
  records.filter((record) => splitModel(record.model).provider === provider).reduce((sum, record) => sum + record.costUSD, 0);

/** The comparison of each billing provider with what the plugin recorded for it. */
export const compareBilling = (range: BillingRange, records: ReadonlyArray<LedgerRecord>, keys: Readonly<Record<string, string>>, env: Env) =>
  Effect.forEach(BILLING_PROVIDERS, (provider): Effect.Effect<BillingComparison, never, Http> => {
    const keyName = keyEnvOf(provider, keys);
    const adminKey = env[keyName];
    if (!adminKey) return Effect.succeed(notAvailable(provider, `${keyName} is not set; billing needs an admin key from ${provider} in that environment variable.`));
    return billedUSD(provider, range, adminKey, env).pipe(
      Effect.map((billed) => compare(provider, recordedBy(records, provider), billed)),
      Effect.catch((reason) => Effect.succeed(notAvailable(provider, reason))),
    );
  });

export function renderBilling(comparisons: ReadonlyArray<BillingComparison>, days: number): string {
  const lines = [`## Billing check: last ${days} day(s)`, ""];
  for (const entry of comparisons) {
    if (entry.status === "not available") {
      lines.push(`- **${entry.provider}**: not available (${entry.reason})`);
      continue;
    }
    const percent = entry.differencePercent === null ? "" : ` (${entry.differencePercent >= 0 ? "+" : ""}${entry.differencePercent.toFixed(1)}%)`;
    lines.push(`- **${entry.provider}**: recorded ${formatUSD(entry.recordedUSD)}, billed ${formatUSD(entry.billedUSD)}, difference ${formatUSD(entry.differenceUSD)}${percent}`);
  }
  lines.push("", "Recorded is what the plugin's jobs cost in every workspace. Billed is the whole organization, so it also holds use outside the plugin.");
  return lines.join("\n");
}

export const billingCommand = (argv: ReadonlyArray<string>): Effect.Effect<ExitCode, CompanionFailure, Settings | CostLedger | Http | Workspace> =>
  Effect.gen(function* () {
    const { options, workspace } = yield* commandInput(argv, BillingOptions);
    const { fromMs, days } = yield* reportRange(options, yield* startOfDay);
    const toMs = yield* Clock.currentTimeMillis;
    const records = yield* (yield* CostLedger).read({ sinceMs: fromMs, untilMs: toMs + 1 });
    const { billing } = yield* (yield* Settings).get(workspace);
    const comparisons = yield* compareBilling({ fromMs, toMs }, records, billing.keys ?? {}, process.env);
    yield* Console.log(options.json ? JSON.stringify({ days, comparisons }, null, 2) : renderBilling(comparisons, days));
    return EXIT.OK;
  });

export const program = billingCommand;
export const layer = Layer.mergeAll(SettingsLive, CostLedgerLive, HttpLive, WorkspaceOnGit);
