// Plugin settings: global values in the plugin data dir, merged with
// per-workspace overrides kept in the workspace state. No Effect import: the
// hooks and the extension packs read settings too. The Effect core
// reads them through the Settings service (src/core/services/Settings.ts).

import {
  APPROVAL_ACTIONS, CONFIG_DEFAULTS, GLOBAL_SCOPE, NOTIFICATION_EVENTS, type Config, type ConfigKey, type ModelChoice,
} from "../core/domain/config.ts";
import { usageError } from "./errors.ts";
import { isRecord, type JsonRecord } from "./json.ts";
import { parseModel } from "./opencode-server.ts";
import { enforceTeam, readTeamLayer, type TeamLayer } from "./team-config.ts";
import { loadPluginConfig, loadState, updatePluginConfig, updateState } from "./state.ts";

export { CONFIG_DEFAULTS, GLOBAL_SCOPE };

export const MODEL_ENV = "OPENCODE_PLUGIN_MODEL";
/** Node timers cannot wait longer than 2^31-1 ms (about 24.8 days). */
export const MAX_TIMEOUT_MS = 24 * 86_400_000;

const NAME = /^[A-Za-z0-9][\w.-]*$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type SettingSpec =
  | { readonly type: "object"; readonly keys: Readonly<Record<string, SettingSpec>>; readonly required?: ReadonlyArray<string> }
  | { readonly type: "map" | "array"; readonly of: SettingSpec }
  | { readonly type: "count"; readonly max?: number }
  | { readonly type: "enum"; readonly values: ReadonlyArray<string> }
  | { readonly type: "model" | "modelId" | "usd" | "boolean" | "string" | "name" | "url" | "envName" };

type ObjectSpec = Extract<SettingSpec, { type: "object" }>;

const model = { type: "model" } as const;
const count = { type: "count" } as const;
const usd = { type: "usd" } as const;
const bool = { type: "boolean" } as const;
const text = { type: "string" } as const;
const name = { type: "name" } as const;
const url = { type: "url" } as const;
const percent = { type: "count", max: 100 } as const;

/** The shape of every setting. Nested objects are listed by key; maps take any name. */
export const CONFIG_SCHEMA = {
  type: "object",
  keys: {
    defaultModel: model,
    profiles: { type: "map", of: { type: "modelId" } },
    commandModels: { type: "object", keys: { task: model, review: model, gate: model, verify: model } },
    escalate: { type: "array", of: name },
    budgets: { type: "object", keys: { dailyUSD: usd, perJobUSD: usd, weeklyUSD: usd, monthlyUSD: usd, alertPercents: { type: "array", of: percent } } },
    limits: { type: "object", keys: { maxFiles: count, maxLines: count, maxSteps: count, timeoutMs: { type: "count", max: MAX_TIMEOUT_MS } } },
    protectedPaths: { type: "array", of: text },
    gate: { type: "object", keys: { model, skipUnchanged: bool } },
    reportMode: { type: "enum", values: ["full", "summary"] },
    notify: bool,
    retention: { type: "object", keys: { days: count, maxJobs: count } },
    crossReview: bool,
    recipes: {
      type: "map",
      of: { type: "object", required: ["prompt"], keys: { prompt: text, model, agent: name } },
    },
    estimate: { type: "object", keys: { warnUSD: usd, warnTokens: count, outputTokens: count } },
    pricing: {
      type: "object",
      keys: {
        ttlMs: count,
        fallback: {
          type: "array",
          of: { type: "object", required: ["model", "input", "output"], keys: { model: { type: "modelId" }, input: usd, output: usd, cacheRead: usd, cacheWrite: usd } },
        },
      },
    },
    routing: {
      type: "object",
      keys: {
        cheapFirst: bool, cheapModel: model, reviewSmallModel: model, reviewLargeModel: model, reviewLargeLines: count,
        planModel: model, buildModel: model, fallback: { type: "array", of: model }, adaptive: bool, localModel: model, warnDisagreement: bool,
      },
    },
    sessions: { type: "object", keys: { sticky: bool, stickyTtlMs: count } },
    cache: { type: "object", keys: { resultTtlMs: count } },
    prompt: { type: "object", keys: { maxChars: count, maxFileBytes: count, maxFiles: count, inputTokenBudget: count } },
    codegraph: { type: "object", keys: { enabled: bool } },
    verify: { type: "object", keys: { relatedTests: bool, maxRetries: count } },
    stall: { type: "object", keys: { idleMs: count, repeatLimit: count, action: { type: "enum", values: ["warn", "abort"] } } },
    checkpoints: { type: "object", keys: { intervalSteps: count } },
    worktreePool: { type: "object", keys: { size: count } },
    notifications: { type: "object", keys: { ntfy: url, discord: url, slack: url, events: { type: "array", of: { type: "enum", values: NOTIFICATION_EVENTS } }, minSeconds: count } },
    approvalRules: { type: "array", of: { type: "object", required: ["path", "action"], keys: { path: text, action: { type: "enum", values: APPROVAL_ACTIONS } } } },
    team: { type: "object", keys: { configFile: text } },
    batch: { type: "object", keys: { enabled: bool, maxTasks: count } },
    billing: { type: "object", keys: { compare: bool, keys: { type: "map", of: { type: "envName" } } } },
  },
} as const satisfies ObjectSpec & { readonly keys: Readonly<Record<ConfigKey, SettingSpec>> };

const SETTING_KEYS: ReadonlyArray<string> = Object.keys(CONFIG_SCHEMA.keys);

/** Merge `override` into `base`: objects merge key by key, anything else replaces. */
function deepMerge(base: Readonly<JsonRecord>, override: Readonly<JsonRecord> | undefined): JsonRecord {
  const out: JsonRecord = { ...base };
  for (const [key, value] of Object.entries(override ?? {})) {
    const current = out[key];
    out[key] = isRecord(value) && isRecord(current) ? deepMerge(current, value) : value;
  }
  return out;
}

function pickKnown(settings: Readonly<JsonRecord>): JsonRecord {
  return Object.fromEntries(Object.entries(settings).filter(([key]) => SETTING_KEYS.includes(key)));
}

/** The settings stored in the plugin data dir. The 2.x `model` key is read as `defaultModel`. */
function globalSettings(): JsonRecord {
  const { model: legacy, ...stored } = loadPluginConfig();
  return pickKnown(legacy && !stored["defaultModel"] ? { ...stored, defaultModel: legacy } : stored);
}

function workspaceSettings(workspace: string): JsonRecord {
  const settings = loadState(workspace).settings;
  return pickKnown(isRecord(settings) ? settings : {});
}

type ModelCheck = (ref: string, at: string) => void;

/** Check one value against its schema entry; throws a usage error that names `at`. */
function validateValue(spec: SettingSpec, value: unknown, at: string, checkModel: ModelCheck): void {
  const fail = (expected: string): never => {
    throw usageError(`Invalid value for ${at}: expected ${expected}, got ${JSON.stringify(value)}.`);
  };
  switch (spec.type) {
    case "object": {
      if (!isRecord(value)) return fail("an object");
      for (const key of Object.keys(value)) {
        const keySpec = Object.hasOwn(spec.keys, key) ? spec.keys[key] : undefined;
        if (!keySpec) return fail(`only ${Object.keys(spec.keys).join(", ")}`);
        validateValue(keySpec, value[key], `${at}.${key}`, checkModel);
      }
      for (const key of spec.required ?? []) {
        if (value[key] === undefined) fail(`a "${key}" field`);
      }
      return;
    }
    case "map":
      if (!isRecord(value)) return fail("an object of named entries");
      for (const [key, entry] of Object.entries(value)) {
        if (!NAME.test(key)) fail("names made of letters, digits, '.', '_' or '-'");
        validateValue(spec.of, entry, `${at}.${key}`, checkModel);
      }
      return;
    case "array":
      if (!Array.isArray(value)) return fail("a list");
      value.forEach((entry: unknown, i) => validateValue(spec.of, entry, `${at}[${i}]`, checkModel));
      return;
    case "boolean":
      if (typeof value !== "boolean") fail("true or false");
      return;
    case "count":
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > (spec.max ?? Infinity)) {
        fail(spec.max === undefined ? "a whole number of 0 or more" : `a whole number from 0 to ${spec.max}`);
      }
      return;
    case "usd":
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) fail("an amount in USD of 0 or more");
      return;
    case "enum":
      if (typeof value !== "string" || !spec.values.includes(value)) fail(`one of ${spec.values.join(", ")}`);
      return;
    case "string":
      if (typeof value !== "string" || !value) fail("text");
      return;
    case "name":
      if (typeof value !== "string" || !NAME.test(value)) fail("a name");
      return;
    case "url":
      if (typeof value !== "string" || !isWebUrl(value)) fail("an http:// or https:// URL");
      return;
    case "envName":
      if (typeof value !== "string" || !ENV_NAME.test(value)) fail("the name of an environment variable (the value is read from it, never stored)");
      return;
    case "modelId":
      if (typeof value !== "string") return fail("provider/model[#variant]");
      parseModel(value);
      return;
    case "model":
      if (value === null) return;
      if (typeof value !== "string" || !value) return fail("provider/model[#variant] or a profile name");
      checkModel(value, at);
      return;
  }
}

function isWebUrl(value: string): boolean {
  const parsed = URL.canParse(value) ? new URL(value) : null;
  return parsed?.protocol === "https:" || parsed?.protocol === "http:";
}

const anyModel: ModelCheck = () => {};

/** Whether a stored value has the type of its setting (profile names are not checked). */
function isConfigValue<K extends ConfigKey>(key: K, value: unknown): value is Config[K] {
  try {
    validateValue(CONFIG_SCHEMA.keys[key], value, key, anyModel);
    return true;
  } catch {
    return false;
  }
}

function typed(merged: Readonly<JsonRecord>): Config {
  const pick = <K extends ConfigKey>(key: K): Config[K] => {
    const value = merged[key];
    return isConfigValue(key, value) ? value : CONFIG_DEFAULTS[key];
  };
  return {
    defaultModel: pick("defaultModel"),
    profiles: pick("profiles"),
    commandModels: pick("commandModels"),
    escalate: pick("escalate"),
    budgets: pick("budgets"),
    limits: pick("limits"),
    protectedPaths: pick("protectedPaths"),
    gate: pick("gate"),
    reportMode: pick("reportMode"),
    notify: pick("notify"),
    retention: pick("retention"),
    crossReview: pick("crossReview"),
    recipes: pick("recipes"),
    estimate: pick("estimate"),
    pricing: pick("pricing"),
    routing: pick("routing"),
    sessions: pick("sessions"),
    cache: pick("cache"),
    prompt: pick("prompt"),
    codegraph: pick("codegraph"),
    verify: pick("verify"),
    stall: pick("stall"),
    checkpoints: pick("checkpoints"),
    worktreePool: pick("worktreePool"),
    notifications: pick("notifications"),
    approvalRules: pick("approvalRules"),
    team: pick("team"),
    batch: pick("batch"),
    billing: pick("billing"),
  };
}

/**
 * The settings for a workspace: defaults, then global values, then the
 * workspace's overrides. A stored value of the wrong type (a hand edit)
 * reads as the default.
 */
export function getConfig(workspace?: string): Config {
  const global = globalSettings();
  const own = workspace ? workspaceSettings(workspace) : undefined;
  const team = workspace ? readTeamLayer(workspace, teamConfigFile(deepMerge(global, own))) : null;
  if (team) warnTeamProblems(team);
  const merged = deepMerge(deepMerge(deepMerge({ ...CONFIG_DEFAULTS }, team?.settings), global), own);
  return typed(team ? enforceTeam(merged, team) : merged);
}

const warnedProblems = new Set<string>();

function warnTeamProblems(team: TeamLayer): void {
  for (const problem of team.problems) {
    if (warnedProblems.has(problem)) continue;
    warnedProblems.add(problem);
    process.stderr.write(`opencode: team file ignored in part: ${problem}\n`);
  }
}

export function teamConfigFile(settings: Readonly<JsonRecord>): string | undefined {
  const file = isRecord(settings["team"]) ? settings["team"]["configFile"] : undefined;
  return typeof file === "string" ? file : undefined;
}

const isConfigKey = (key: string): key is ConfigKey => Object.hasOwn(CONFIG_SCHEMA.keys, key);

/** The settings of a record whose value has the wrong type; they read as the default. */
export const invalidSettings = (settings: Readonly<JsonRecord>): string[] =>
  Object.entries(settings).filter(([key, value]) => isConfigKey(key) && !isConfigValue(key, value)).map(([key]) => key);

/** The values stored in one scope ("global" or a workspace path), without defaults. */
export function getScopeConfig(scope: string): JsonRecord {
  return scope === GLOBAL_SCOPE ? globalSettings() : workspaceSettings(scope);
}

export type KeyPath = string | ReadonlyArray<string>;

function splitKeyPath(keyPath: KeyPath): string[] {
  const parts = typeof keyPath === "string" ? keyPath.split(".") : [...keyPath];
  if (parts.length === 0 || parts.some((part) => !part)) throw usageError(`Invalid setting name "${String(keyPath)}".`);
  return parts;
}

/** The schema entry for a setting. */
export function settingSchema(keyPath: KeyPath): SettingSpec {
  const parts = splitKeyPath(keyPath);
  let spec: SettingSpec = CONFIG_SCHEMA;
  for (const [i, part] of parts.entries()) {
    if (spec.type === "object" && Object.hasOwn(spec.keys, part)) {
      spec = spec.keys[part] ?? spec;
    } else if (spec.type === "map" && NAME.test(part)) {
      spec = spec.of;
    } else {
      throw usageError(`Unknown setting "${parts.slice(0, i + 1).join(".")}". Settings: ${SETTING_KEYS.join(", ")}.`);
    }
  }
  return spec;
}

const TEXTUAL = new Set(["model", "modelId", "string", "name", "enum", "url", "envName"]);

/**
 * Turn the text given on the command line into a value of the setting's type.
 * Numbers, booleans, lists and objects are read as JSON; a list also accepts
 * comma-separated words.
 */
export function parseConfigValue(keyPath: KeyPath, raw: string): unknown {
  const spec = settingSchema(keyPath);
  if (TEXTUAL.has(spec.type)) return raw;
  try {
    return JSON.parse(raw);
  } catch {
    if (spec.type === "array") return raw.split(",").map((item) => item.trim()).filter(Boolean);
    throw usageError(`Setting ${splitKeyPath(keyPath).join(".")} needs a ${spec.type} value written as JSON, not "${raw}".`);
  }
}

const profilesOf = (settings: Readonly<JsonRecord>): Readonly<Record<string, unknown>> => {
  const profiles = settings["profiles"];
  return isRecord(profiles) ? profiles : {};
};

/** Validate stored settings. A bare model name must name a profile. */
export function validateConfig(settings: Readonly<JsonRecord>, profiles: Readonly<Record<string, unknown>> = profilesOf(settings)): void {
  const checkModel: ModelCheck = (ref, at) => {
    if (ref.includes("/")) {
      parseModel(ref);
    } else if (!Object.hasOwn(profiles, ref)) {
      throw usageError(`Invalid model "${ref}" for ${at}. Use provider/model, provider/model#variant or a profile name (no profile "${ref}").`);
    }
  };
  validateValue(CONFIG_SCHEMA, settings, "config", checkModel);
  const escalate = settings["escalate"];
  for (const profile of Array.isArray(escalate) ? escalate : []) {
    if (typeof profile !== "string" || !Object.hasOwn(profiles, profile)) throw usageError(`escalate names "${String(profile)}", which is not a profile.`);
  }
}

/**
 * Set one setting in a scope ("global", or a workspace path for an
 * override), or remove it when `value` is undefined. The whole scope is
 * validated before it is written. Returns the scope's stored values.
 */
export function setConfigValue(scope: string, keyPath: KeyPath, value: unknown): JsonRecord {
  const parts = splitKeyPath(keyPath);
  settingSchema(parts);
  const apply = (stored: Readonly<JsonRecord>): JsonRecord => {
    const next = structuredClone(stored);
    let node: JsonRecord = next;
    for (const part of parts.slice(0, -1)) {
      const child = node[part];
      if (isRecord(child)) {
        node = child;
        continue;
      }
      if (value === undefined) return next;
      const created: JsonRecord = {};
      node[part] = created;
      node = created;
    }
    const last = parts.at(-1) ?? "";
    if (value === undefined) delete node[last];
    else node[last] = value;
    return next;
  };
  const visibleProfiles = (next: Readonly<JsonRecord>) => scope === GLOBAL_SCOPE
    ? profilesOf(next)
    : { ...profilesOf(globalSettings()), ...profilesOf(next) };

  let result: JsonRecord = {};
  if (scope === GLOBAL_SCOPE) {
    updatePluginConfig((config) => {
      const { model: legacy, ...rest } = config;
      const next = apply(legacy && !rest["defaultModel"] ? { ...rest, defaultModel: legacy } : rest);
      validateConfig(pickKnown(next), visibleProfiles(next));
      for (const key of Object.keys(config)) delete config[key];
      Object.assign(config, next);
      result = pickKnown(next);
    });
    return result;
  }
  updateState(scope, (state) => {
    const next = apply(isRecord(state.settings) ? state.settings : {});
    validateConfig(pickKnown(next), visibleProfiles(next));
    state.settings = next;
    result = pickKnown(next);
  });
  return result;
}

/** Turn a profile name into its model; any other value is returned as given. */
export function resolveProfile(ref: string | null | undefined, profiles: Readonly<Record<string, string>> | null | undefined): { model: string | undefined; profile: string | null } {
  const found = ref && !ref.includes("/") && profiles && Object.hasOwn(profiles, ref) ? profiles[ref] : undefined;
  if (ref && found !== undefined) return { model: found, profile: ref };
  return { model: ref ?? undefined, profile: null };
}

export interface ModelScope {
  readonly workspace?: string | undefined;
  readonly command?: string | undefined;
}

const AGENT_DEFAULT: ModelChoice = { model: undefined, source: "agent default", profile: null };

/**
 * The model to use: --model, then OPENCODE_PLUGIN_MODEL, then the command's
 * entry in commandModels, then defaultModel. Each may be a profile name.
 * The stop review gate uses only `gate.model`, then `commandModels.gate`.
 * Undefined means OpenCode uses the agent's configured model.
 */
export function configuredModel(explicit: unknown, { workspace, command }: ModelScope = {}): ModelChoice {
  const config = getConfig(workspace);
  const pick = (ref: string, source: string): ModelChoice => ({ ...resolveProfile(ref, config.profiles), source });
  if (typeof explicit === "string" && explicit) return pick(explicit, "--model");
  const models: Readonly<Record<string, string | null | undefined>> = config.commandModels;
  const commandModel = (name: string): string | null | undefined => (Object.hasOwn(models, name) ? models[name] : undefined);
  if (command === "gate") {
    if (config.gate.model) return pick(config.gate.model, "config gate.model");
    const gateModel = commandModel("gate");
    if (gateModel) return pick(gateModel, "config commandModels.gate");
    return AGENT_DEFAULT;
  }
  const fromEnv = process.env[MODEL_ENV];
  if (fromEnv) return pick(fromEnv, MODEL_ENV);
  const forCommand = command ? commandModel(command) : undefined;
  if (command && forCommand) return pick(forCommand, `config commandModels.${command}`);
  if (config.defaultModel) return pick(config.defaultModel, "config");
  return AGENT_DEFAULT;
}
