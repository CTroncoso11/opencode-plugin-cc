// `costs report`: the costs the plugin recorded, grouped by model, command,
// repo and week, with CSV export.

import fs from "node:fs";
import path from "node:path";
import { Clock, Console, Effect, Layer } from "effect";
import { formatCount, formatUSD } from "../../lib/cost.ts";
import { EXIT, type ExitCode } from "../../lib/errors.ts";
import { commandInput } from "../cli.ts";
import { reportRange } from "../commands/cost.ts";
import { groupRecords, groupsToCsv, parseDimensions, type GroupDimension, type GroupRow } from "../domain/cost-report.ts";
import { attempt, UsageError, type CompanionFailure } from "../errors.ts";
import { startOfDay } from "../time.ts";
import { CostLedger, CostLedgerLive } from "../services/CostLedger.ts";
import { Workspace, WorkspaceOnGit } from "../services/Workspace.ts";
import { ReportOptions } from "./options.ts";

export interface CostsReport {
  readonly range: { readonly from: string; readonly to: string; readonly days: number };
  readonly scope: "all" | "workspace";
  readonly by: ReadonlyArray<GroupDimension>;
  readonly totalUSD: number;
  readonly jobs: number;
  readonly groups: ReadonlyArray<GroupRow>;
}

export function renderReport(report: CostsReport): string {
  const lines = [
    `## Cost report: last ${report.range.days} day(s), ${report.scope === "all" ? "all repos" : "this repo"}, by ${report.by.join(" and ")}`, "",
    `Total: ${formatUSD(report.totalUSD)} · ${report.jobs} job(s)`, "",
  ];
  lines.push(...(report.groups.length > 0
    ? report.groups.map((group) => `- ${group.keys.join(" / ")}: ${formatUSD(group.costUSD)} (${group.jobs} jobs, ${formatCount(group.tokens)} tokens)`)
    : ["- (none)"]));
  return lines.join("\n");
}

export const reportCommand = (argv: ReadonlyArray<string>): Effect.Effect<ExitCode, CompanionFailure, CostLedger | Workspace> =>
  Effect.gen(function* () {
    const { options, workspace } = yield* commandInput(argv, ReportOptions);
    const by = parseDimensions(options.by);
    if (typeof by === "string") return yield* new UsageError({ message: by });
    const { fromMs, days } = yield* reportRange(options, yield* startOfDay);
    const toMs = yield* Clock.currentTimeMillis;
    const all = Boolean(options.all);
    const records = yield* (yield* CostLedger).read({ sinceMs: fromMs, untilMs: toMs + 1, ...(all ? {} : { workspace }) });
    const report: CostsReport = {
      range: { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString(), days },
      scope: all ? "all" : "workspace",
      by,
      totalUSD: records.reduce((sum, record) => sum + record.costUSD, 0),
      jobs: records.length,
      groups: groupRecords(records, by),
    };
    const csv = groupsToCsv(report.groups, by);
    if (options.out) {
      const file = path.resolve(workspace, options.out);
      yield* attempt(() => fs.writeFileSync(file, `${csv}\n`, "utf8"));
      if (!options.json) yield* Console.error(`Wrote ${report.groups.length} row(s) to ${file}`);
    }
    yield* Console.log(options.csv ? csv : options.json ? JSON.stringify(report, null, 2) : renderReport(report));
    return EXIT.OK;
  });

export const program = reportCommand;
export const layer = Layer.mergeAll(CostLedgerLive, WorkspaceOnGit);
