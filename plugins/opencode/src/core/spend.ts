// Spend from the OpenCode server's session statistics: per day, model and project.

import path from "node:path";
import { Effect, Option, Schema } from "effect";
import { byCost, totalTokens } from "../lib/cost.ts";
import { messageOf } from "../lib/errors.ts";
import type { DayRange } from "../lib/local-day.ts";
import { formatModel } from "../lib/opencode-server.ts";
import { lenientDecoder } from "./domain/decode.ts";
import { TokenCounts } from "./domain/usage.ts";
import { OpenCodeError } from "./errors.ts";

/** Statistics requests in flight at once. */
export const STATS_CONCURRENCY = 6;

export interface StatsQuery {
  readonly from: number;
  readonly to: number;
  readonly tools: "none";
  readonly project?: string;
  readonly timezone?: string;
}

/** What spend reports need of the promise client. */
export interface SpendClient {
  readonly sessionStats: (input: StatsQuery) => Promise<unknown>;
  readonly listProjects: () => Promise<unknown>;
}

const Count = Schema.optional(Schema.NullOr(Schema.Number));
const Text = Schema.optional(Schema.NullOr(Schema.String));
const Tokens = Schema.optional(Schema.NullOr(TokenCounts));
const List = Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown)));
const ModelUsage = Schema.Struct({
  model: Schema.optional(Schema.NullOr(Schema.Struct({ providerID: Text, id: Text, variant: Text }))),
  steps: Count,
  cost: Count,
  tokens: Tokens,
});
const SessionStats = Schema.Struct({ sessions: Count, steps: Count, cost: Count, tokens: Tokens, models: List });
type SessionStats = typeof SessionStats.Type;
const Project = Schema.Struct({ id: Text, canonical: Text });

/** Spend of one day or one project. */
export interface ServerGroup {
  readonly key: string;
  readonly costUSD: number;
  readonly sessions: number;
  readonly steps: number;
  readonly tokens: number;
}

export interface ServerModelGroup {
  readonly key: string;
  readonly costUSD: number;
  readonly steps: number;
  readonly tokens: number;
}

export interface ServerSpend {
  readonly costUSD: number;
  readonly sessions: number;
  readonly steps: number;
  readonly tokens: number;
  readonly byDay: ReadonlyArray<ServerGroup>;
  readonly byModel: ReadonlyArray<ServerModelGroup>;
  readonly byWorkspace?: ReadonlyArray<ServerGroup>;
}

export const NO_SERVER_SPEND: ServerSpend = { costUSD: 0, sessions: 0, steps: 0, tokens: 0, byDay: [], byModel: [] };

const toOpenCodeError = (cause: unknown) => new OpenCodeError({ message: messageOf(cause), cause });

const decodeModelUsage = lenientDecoder(ModelUsage.fields);
const decodeStats = lenientDecoder(SessionStats.fields);
const decodeProject = lenientDecoder(Project.fields);
const decodeList = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown));

/** A response decoded leniently: fields of the wrong type are left out; a response of the wrong shape fails. */
const fetched = <A>(what: string, run: () => Promise<unknown>, decode: (raw: unknown) => Option.Option<A>): Effect.Effect<A, OpenCodeError> =>
  Effect.tryPromise({ try: run, catch: toOpenCodeError }).pipe(Effect.flatMap((raw) => Option.match(decode(raw), {
    onNone: () => Effect.fail(new OpenCodeError({ message: `the OpenCode server sent ${what} of an unexpected shape` })),
    onSome: Effect.succeed,
  })));

const decodeAll = <A>(decode: (raw: unknown) => Option.Option<A>) => (list: ReadonlyArray<unknown> | null | undefined): A[] =>
  (list ?? []).flatMap((item) => Option.toArray(decode(item)));

const projectsOf = (client: SpendClient) =>
  fetched("projects", () => client.listProjects(), (raw) => Option.map(decodeList(raw), decodeAll(decodeProject)));

const statsOf = (client: SpendClient, from: number, to: number, project: string | undefined, timezone: string | undefined) =>
  fetched("session statistics", () => client.sessionStats({ from, to, tools: "none", ...(project ? { project } : {}), ...(timezone ? { timezone } : {}) }), decodeStats);

function groupOf(key: string, info: SessionStats): ServerGroup {
  return { key, costUSD: info.cost ?? 0, sessions: info.sessions ?? 0, steps: info.steps ?? 0, tokens: totalTokens(info.tokens) };
}

function samePathKey(dir: string): string {
  const resolved = path.resolve(dir).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** The OpenCode project IDs whose folder is `workspace`. */
export const workspaceProjects = (client: SpendClient, workspace: string): Effect.Effect<string[], OpenCodeError> =>
  Effect.map(projectsOf(client), (projects) => {
    const key = samePathKey(workspace);
    return projects.flatMap((p) => (p.id && p.canonical && samePathKey(p.canonical) === key ? [p.id] : []));
  });

export interface ProjectRange {
  readonly from: number;
  readonly to: number;
  readonly timezone?: string | undefined;
}

/** Spend of every OpenCode project over one range, per project folder, most expensive first; projects without spend are left out. */
export const serverSpendByProject = (client: SpendClient, { from, to, timezone }: ProjectRange): Effect.Effect<ServerGroup[], OpenCodeError> =>
  Effect.gen(function* () {
    const projects = (yield* projectsOf(client)).flatMap((project) => (project.id ? [{ id: project.id, key: project.canonical ?? project.id }] : []));
    const groups = yield* Effect.forEach(
      projects,
      (project) => Effect.map(statsOf(client, from, to, project.id, timezone), (info) => groupOf(project.key, info)),
      { concurrency: STATS_CONCURRENCY },
    );
    return byCost(groups.filter((group) => group.costUSD > 0 || group.steps > 0));
  });

export interface DaysRange {
  readonly days: ReadonlyArray<DayRange>;
  /** Only these projects; null counts every session. */
  readonly projects?: ReadonlyArray<string> | null | undefined;
  readonly timezone?: string | undefined;
}

/** Spend of every OpenCode session in a date range, per day and per model. */
export const serverSpend = (client: SpendClient, { days, projects = null, timezone }: DaysRange): Effect.Effect<ServerSpend, OpenCodeError> =>
  Effect.gen(function* () {
    const scopes: ReadonlyArray<string | undefined> = projects ?? [undefined];
    const queries = days.flatMap((day) => scopes.map((project) => ({ day, project })));
    const stats = yield* Effect.forEach(queries, ({ day, project }) => statsOf(client, day.from, day.to, project, timezone), { concurrency: STATS_CONCURRENCY });
    const models = new Map<string, ServerModelGroup>();
    const byDay = days.map((day, index) => {
      const dayStats = stats.slice(index * scopes.length, (index + 1) * scopes.length);
      let total = groupOf(day.date, {});
      for (const info of dayStats) {
        const add = groupOf(day.date, info);
        total = { key: day.date, costUSD: total.costUSD + add.costUSD, sessions: total.sessions + add.sessions, steps: total.steps + add.steps, tokens: total.tokens + add.tokens };
        for (const usage of decodeAll(decodeModelUsage)(info.models)) {
          const key = formatModel(usage.model) ?? "unknown";
          const group = models.get(key) ?? { key, costUSD: 0, steps: 0, tokens: 0 };
          models.set(key, { key, costUSD: group.costUSD + (usage.cost ?? 0), steps: group.steps + (usage.steps ?? 0), tokens: group.tokens + totalTokens(usage.tokens) });
        }
      }
      return total;
    });
    const sum = (pick: (group: ServerGroup) => number): number => byDay.reduce((total, group) => total + pick(group), 0);
    return {
      costUSD: sum((g) => g.costUSD),
      sessions: sum((g) => g.sessions),
      steps: sum((g) => g.steps),
      tokens: sum((g) => g.tokens),
      byDay,
      byModel: byCost(models.values()),
    };
  });
