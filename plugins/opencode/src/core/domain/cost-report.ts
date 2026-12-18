// Cost records of the audit log, grouped by model, command, repo and week.

import { Schema } from "effect";
import { localDate } from "../../lib/local-day.ts";
import { TokenCounts } from "./usage.ts";

export const GROUP_DIMENSIONS = ["model", "command", "repo", "week"] as const;
export type GroupDimension = (typeof GROUP_DIMENSIONS)[number];

const Text = Schema.optional(Schema.NullOr(Schema.String));

/** The fields of an audit line the cost reports read. */
export const LedgerLine = Schema.Struct({
  ts: Schema.String,
  jobId: Text,
  type: Text,
  model: Text,
  workspace: Text,
  costUSD: Schema.optional(Schema.Unknown),
  tokens: Schema.optional(Schema.NullOr(TokenCounts)),
});
export type LedgerLine = typeof LedgerLine.Type;

export interface LedgerRecord {
  readonly atMs: number;
  readonly jobId: string | null;
  readonly command: string;
  readonly model: string;
  readonly repo: string;
  readonly costUSD: number;
  readonly tokens: number;
}

export const UNKNOWN_KEY = "(unknown)";

const sumTokens = (tokens: LedgerLine["tokens"]): number =>
  tokens ? [tokens.input, tokens.output, tokens.reasoning, tokens.cacheRead, tokens.cacheWrite].reduce<number>((sum, n) => sum + (n ?? 0), 0) : 0;

/** One cost record; a line without a readable time is none. */
export function recordOf(line: LedgerLine): LedgerRecord | null {
  const atMs = Date.parse(line.ts);
  if (!Number.isFinite(atMs)) return null;
  const cost = typeof line.costUSD === "number" && Number.isFinite(line.costUSD) ? line.costUSD : 0;
  return {
    atMs,
    jobId: line.jobId ?? null,
    command: line.type || UNKNOWN_KEY,
    model: line.model || UNKNOWN_KEY,
    repo: line.workspace || UNKNOWN_KEY,
    costUSD: cost,
    tokens: sumTokens(line.tokens),
  };
}

/** Local midnight of the Monday of the week that holds `ms`. */
export function weekStart(ms: number): number {
  const date = new Date(ms);
  const sinceMonday = (date.getDay() + 6) % 7;
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() - sinceMonday).getTime();
}

/** A week is named by its Monday, as YYYY-MM-DD. */
export const weekKey = (ms: number): string => localDate(weekStart(ms));

const keyOf = (record: LedgerRecord, dimension: GroupDimension): string =>
  dimension === "week" ? weekKey(record.atMs) : record[dimension];

export interface GroupRow {
  readonly keys: ReadonlyArray<string>;
  readonly costUSD: number;
  readonly jobs: number;
  readonly tokens: number;
}

/** Records grouped by one or more dimensions: by week from the oldest week, otherwise by cost, highest first. */
export function groupRecords(records: ReadonlyArray<LedgerRecord>, dimensions: ReadonlyArray<GroupDimension>): ReadonlyArray<GroupRow> {
  const groups = new Map<string, { keys: ReadonlyArray<string>; costUSD: number; jobs: number; tokens: number }>();
  for (const record of records) {
    const keys = dimensions.map((dimension) => keyOf(record, dimension));
    const id = JSON.stringify(keys);
    const group = groups.get(id) ?? { keys, costUSD: 0, jobs: 0, tokens: 0 };
    group.costUSD += record.costUSD;
    group.jobs += 1;
    group.tokens += record.tokens;
    groups.set(id, group);
  }
  const byTime = dimensions[0] === "week";
  return [...groups.values()].sort((a, b) =>
    byTime ? (a.keys.join("\u0000") < b.keys.join("\u0000") ? -1 : 1) : b.costUSD - a.costUSD);
}

const FORMULA_START = /^[=+\-@\t\r]/;

/** A cell that a spreadsheet cannot read as a formula: text that starts like one gets a leading quote. */
const csvCell = (value: string | number): string => {
  const text = typeof value === "string" && FORMULA_START.test(value) ? `'${value}` : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

const USD_DIGITS = 6;

/** The groups as CSV: one column per dimension, then cost, jobs and tokens. */
export function groupsToCsv(rows: ReadonlyArray<GroupRow>, dimensions: ReadonlyArray<GroupDimension>): string {
  const header = [...dimensions, "cost_usd", "jobs", "tokens"];
  const lines = rows.map((row) => [...row.keys, row.costUSD.toFixed(USD_DIGITS), row.jobs, row.tokens].map(csvCell).join(","));
  return [header.join(","), ...lines].join("\n");
}

/** `--by model,week`: the named dimensions in order, each once; none given is by model. */
export function parseDimensions(text: string | undefined): ReadonlyArray<GroupDimension> | string {
  if (text === undefined) return ["model"];
  const names = text.split(",").map((name) => name.trim()).filter(Boolean);
  const dimensions: GroupDimension[] = [];
  for (const name of names) {
    const found = GROUP_DIMENSIONS.find((dimension) => dimension === name);
    if (!found) return `--by names model, command, repo or week, not "${name}".`;
    if (!dimensions.includes(found)) dimensions.push(found);
  }
  return dimensions.length > 0 ? dimensions : "--by needs at least one of model, command, repo, week.";
}
