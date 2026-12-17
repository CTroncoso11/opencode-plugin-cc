// Cost helpers: price lookups, cache savings, spend reports from the audit
// log and from the OpenCode server's session statistics.

import path from "node:path";
import { sumUsage, usageForSession } from "./usage.mjs";
import { formatModel, parseModel } from "./opencode-server.mjs";

/**
 * Two decimals from $1, up to four below. A cost under $0.0001 shows as "<$0.0001".
 * @param {number|null|undefined} value
 * @returns {string}
 */
export function formatUSD(value) {
  const amount = Number(value) || 0;
  if (amount === 0 || Math.abs(amount) >= 1) return `$${amount.toFixed(2)}`;
  if (amount > 0 && amount < 0.00005) return "<$0.0001";
  return `$${amount.toFixed(4).replace(/(\.\d\d\d*?)0+$/, "$1")}`;
}

/**
 * @param {number|null|undefined} value
 * @returns {string}
 */
export function formatCount(value) {
  return (Number(value) || 0).toLocaleString("en-US");
}

/**
 * The base price of a model (the tier without a context threshold, or the
 * lowest tier), per million tokens.
 * @param {object[]} models - the server's model list
 * @param {string|{ providerID?: string, id?: string }|null|undefined} ref
 * @returns {{ input: number, output: number, cache: { read: number, write: number } }|null}
 */
export function modelPrice(models, ref) {
  const parsed = typeof ref === "string" ? parseModel(ref) : ref;
  if (!parsed?.providerID || !parsed?.id) return null;
  const match = (models ?? []).find((m) => m.providerID === parsed.providerID && (m.id === parsed.id || m.modelID === parsed.id));
  const tiers = Array.isArray(match?.cost) ? match.cost : [];
  const base = tiers.find((tier) => !tier.tier) ?? [...tiers].sort((a, b) => (a.tier?.size ?? 0) - (b.tier?.size ?? 0))[0];
  return base && Number.isFinite(base.input) ? base : null;
}

/**
 * What the cache reads saved against paying the full input price.
 * @param {import("./usage.mjs").SessionUsage} usage
 * @param {ReturnType<typeof modelPrice>} price
 * @returns {number|null} USD
 */
export function cacheSavingsUSD(usage, price) {
  if (!price || !usage) return null;
  const perToken = (price.input - (price.cache?.read ?? 0)) / 1_000_000;
  return Math.max(0, usage.tokens.cacheRead * perToken);
}

/**
 * The session's usage (lib/usage.mjs) plus `cacheSavingsUSD` for the model
 * that answered. Null when the server cannot be read.
 * @param {object} client
 * @param {string} sessionId
 * @param {number} sinceMs
 * @param {string|object|null|undefined} modelRef
 * @param {object[]|null} [messages] - the window's messages, already read
 */
export async function sessionUsage(client, sessionId, sinceMs, modelRef, messages = null) {
  const usage = messages ? sumUsage(messages) : await usageForSession(client, sessionId, sinceMs).catch(() => null);
  if (!usage) return null;
  usage.cacheSavingsUSD = null;
  if (usage.tokens.cacheRead > 0 && modelRef) {
    try {
      usage.cacheSavingsUSD = cacheSavingsUSD(usage, modelPrice((await client.listModels()).data, modelRef));
    } catch {
      // Prices are optional.
    }
  }
  return usage;
}

/**
 * @param {number} ms
 * @returns {string} YYYY-MM-DD in local time
 */
export function localDate(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * Local calendar days from `fromMs` up to `toMs`.
 * @param {number} fromMs - local midnight
 * @param {number} toMs
 * @returns {{ date: string, from: number, to: number }[]}
 */
export function dayRanges(fromMs, toMs) {
  const days = [];
  for (let start = fromMs; start < toMs;) {
    const d = new Date(start);
    const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
    days.push({ date: localDate(start), from: start, to: Math.min(next, toMs) });
    start = next;
  }
  return days;
}

function addGroup(groups, key, entry) {
  const group = groups.get(key) ?? { key, costUSD: 0, jobs: 0, tokens: 0 };
  group.costUSD += Number(entry.costUSD) || 0;
  group.jobs += 1;
  group.tokens += totalTokens(entry.tokens);
  groups.set(key, group);
}

/**
 * @param {{ input?: number, output?: number, reasoning?: number, cacheRead?: number, cacheWrite?: number, cache?: { read?: number, write?: number } }|null|undefined} tokens
 * @returns {number}
 */
export function totalTokens(tokens) {
  if (!tokens) return 0;
  return (tokens.input ?? 0) + (tokens.output ?? 0) + (tokens.reasoning ?? 0)
    + (tokens.cacheRead ?? tokens.cache?.read ?? 0) + (tokens.cacheWrite ?? tokens.cache?.write ?? 0);
}

/**
 * Spend of audit entries by day, model and workspace, most expensive first
 * (days in date order).
 * @param {object[]} entries
 */
export function summarizeAudit(entries) {
  const byDay = new Map();
  const byModel = new Map();
  const byWorkspace = new Map();
  for (const entry of entries) {
    addGroup(byDay, localDate(Date.parse(entry.ts)), entry);
    addGroup(byModel, entry.model ?? "agent default", entry);
    addGroup(byWorkspace, entry.workspace ?? "unknown", entry);
  }
  const ranked = (groups) => [...groups.values()].sort((a, b) => b.costUSD - a.costUSD || a.key.localeCompare(b.key));
  return {
    costUSD: entries.reduce((sum, entry) => sum + (Number(entry.costUSD) || 0), 0),
    jobs: entries.length,
    tokens: entries.reduce((sum, entry) => sum + totalTokens(entry.tokens), 0),
    byDay: [...byDay.values()].sort((a, b) => a.key.localeCompare(b.key)),
    byModel: ranked(byModel),
    byWorkspace: ranked(byWorkspace),
  };
}

/**
 * @param {string} dir
 * @returns {string}
 */
function samePathKey(dir) {
  const resolved = path.resolve(dir).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * The OpenCode project IDs whose folder is `workspace`.
 * @param {{ listProjects: () => Promise<object[]> }} client
 * @param {string} workspace
 * @returns {Promise<string[]>}
 */
export async function workspaceProjects(client, workspace) {
  const key = samePathKey(workspace);
  return (await client.listProjects()).filter((p) => p.canonical && samePathKey(p.canonical) === key).map((p) => p.id);
}

/**
 * Spend of every OpenCode project over one range, per project folder, most
 * expensive first. Projects without spend are left out.
 * @param {{ sessionStats: (input: object) => Promise<object>, listProjects: () => Promise<object[]> }} client
 * @param {{ from: number, to: number, timezone?: string }} range
 * @returns {Promise<{ key: string, costUSD: number, sessions: number, steps: number, tokens: number }[]>}
 */
export async function serverSpendByProject(client, { from, to, timezone }) {
  const projects = (await client.listProjects()).filter((project) => project.id);
  const groups = await Promise.all(projects.map(async (project) => {
    const info = await client.sessionStats({ from, to, tools: "none", project: project.id, ...(timezone ? { timezone } : {}) });
    return {
      key: project.canonical ?? project.id,
      costUSD: info.cost ?? 0,
      sessions: info.sessions ?? 0,
      steps: info.steps ?? 0,
      tokens: totalTokens(info.tokens),
    };
  }));
  return groups.filter((group) => group.costUSD > 0 || group.steps > 0)
    .sort((a, b) => b.costUSD - a.costUSD || a.key.localeCompare(b.key));
}

/**
 * Spend of every OpenCode session in a date range, per day and per model,
 * from the server's session statistics. With `projects`, only those projects
 * are counted.
 * @param {{ sessionStats: (input: object) => Promise<object> }} client
 * @param {{ days: { date: string, from: number, to: number }[], projects?: string[]|null, timezone?: string }} range
 */
export async function serverSpend(client, { days, projects = null, timezone }) {
  const scopes = projects ?? [undefined];
  const perDay = await Promise.all(days.map(async (day) => {
    const stats = await Promise.all(scopes.map((project) =>
      client.sessionStats({ from: day.from, to: day.to, tools: "none", ...(project ? { project } : {}), ...(timezone ? { timezone } : {}) })));
    return { day, stats };
  }));
  const models = new Map();
  const result = { costUSD: 0, sessions: 0, steps: 0, tokens: 0, byDay: [], byModel: [] };
  for (const { day, stats } of perDay) {
    const dayTotal = { key: day.date, costUSD: 0, sessions: 0, steps: 0, tokens: 0 };
    for (const info of stats) {
      dayTotal.costUSD += info.cost ?? 0;
      dayTotal.sessions += info.sessions ?? 0;
      dayTotal.steps += info.steps ?? 0;
      dayTotal.tokens += totalTokens(info.tokens);
      for (const usage of info.models ?? []) {
        const key = formatModel(usage.model) ?? "unknown";
        const group = models.get(key) ?? { key, costUSD: 0, steps: 0, tokens: 0 };
        group.costUSD += usage.cost ?? 0;
        group.steps += usage.steps ?? 0;
        group.tokens += totalTokens(usage.tokens);
        models.set(key, group);
      }
    }
    result.costUSD += dayTotal.costUSD;
    result.sessions += dayTotal.sessions;
    result.steps += dayTotal.steps;
    result.tokens += dayTotal.tokens;
    result.byDay.push(dayTotal);
  }
  result.byModel = [...models.values()].sort((a, b) => b.costUSD - a.costUSD || a.key.localeCompare(b.key));
  return result;
}
