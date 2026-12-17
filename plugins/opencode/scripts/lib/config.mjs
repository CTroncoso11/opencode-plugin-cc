// Plugin settings: global values in the plugin data dir, merged with
// per-workspace overrides kept in the workspace state.

import { usageError } from "./errors.mjs";
import { parseModel } from "./opencode-server.mjs";
import { loadPluginConfig, updatePluginConfig, loadState, updateState } from "./state.mjs";

export const MODEL_ENV = "OPENCODE_PLUGIN_MODEL";
export const GLOBAL_SCOPE = "global";
/** Node timers cannot wait longer than 2^31-1 ms (about 24.8 days). */
export const MAX_TIMEOUT_MS = 24 * 86_400_000;

const NAME = /^[A-Za-z0-9][\w.-]*$/;

const model = { type: "model" };
const count = { type: "count" };
const usd = { type: "usd" };
const bool = { type: "boolean" };
const text = { type: "string" };
const name = { type: "name" };

/** The shape of every setting. Nested objects are listed by key; maps take any name. */
export const CONFIG_SCHEMA = {
  type: "object",
  keys: {
    defaultModel: model,
    profiles: { type: "map", of: { type: "modelId" } },
    commandModels: { type: "object", keys: { task: model, review: model, gate: model, verify: model } },
    escalate: { type: "array", of: name },
    budgets: { type: "object", keys: { dailyUSD: usd, perJobUSD: usd } },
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
  },
};

export const CONFIG_DEFAULTS = Object.freeze({
  defaultModel: null,
  profiles: {},
  commandModels: {},
  escalate: [],
  budgets: {},
  limits: {},
  protectedPaths: [],
  gate: { skipUnchanged: true },
  reportMode: "full",
  notify: false,
  retention: { maxJobs: 50 },
  crossReview: false,
  recipes: {},
});

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Merge `override` into `base`: objects merge key by key, anything else replaces.
 * @param {object} base
 * @param {object} override
 * @returns {object}
 */
function deepMerge(base, override) {
  const out = { ...base };
  for (const [key, value] of Object.entries(override ?? {})) {
    out[key] = isPlainObject(value) && isPlainObject(out[key]) ? deepMerge(out[key], value) : value;
  }
  return out;
}

/**
 * The settings stored in the plugin data dir. The 2.x `model` key is read
 * as `defaultModel`.
 * @returns {object}
 */
function globalSettings() {
  const { model: legacy, ...stored } = loadPluginConfig();
  return pickKnown(legacy && !stored.defaultModel ? { ...stored, defaultModel: legacy } : stored);
}

/**
 * @param {string} workspace
 * @returns {object}
 */
function workspaceSettings(workspace) {
  return pickKnown(loadState(workspace).settings ?? {});
}

function pickKnown(settings) {
  return Object.fromEntries(Object.entries(settings).filter(([key]) => key in CONFIG_SCHEMA.keys));
}

/**
 * The settings for a workspace: defaults, then global values, then the
 * workspace's overrides.
 * @param {string} [workspace]
 * @returns {typeof CONFIG_DEFAULTS}
 */
export function getConfig(workspace) {
  const merged = deepMerge(CONFIG_DEFAULTS, globalSettings());
  return /** @type {typeof CONFIG_DEFAULTS} */ (workspace ? deepMerge(merged, workspaceSettings(workspace)) : merged);
}

/**
 * The values stored in one scope, without defaults.
 * @param {string} scope - "global" or a workspace path
 * @returns {object}
 */
export function getScopeConfig(scope) {
  return scope === GLOBAL_SCOPE ? globalSettings() : workspaceSettings(scope);
}

/**
 * @param {string|string[]} keyPath - "budgets.dailyUSD" or ["budgets", "dailyUSD"]
 * @returns {string[]}
 */
function splitKeyPath(keyPath) {
  const parts = Array.isArray(keyPath) ? keyPath : String(keyPath).split(".");
  if (parts.length === 0 || parts.some((part) => !part)) throw usageError(`Invalid setting name "${keyPath}".`);
  return parts;
}

/**
 * The schema entry for a setting.
 * @param {string|string[]} keyPath
 * @returns {object}
 */
export function settingSchema(keyPath) {
  const parts = splitKeyPath(keyPath);
  let spec = CONFIG_SCHEMA;
  for (const [i, part] of parts.entries()) {
    if (spec.type === "object" && Object.hasOwn(spec.keys, part)) {
      spec = spec.keys[part];
    } else if (spec.type === "map" && NAME.test(part)) {
      spec = spec.of;
    } else {
      throw usageError(`Unknown setting "${parts.slice(0, i + 1).join(".")}". Settings: ${Object.keys(CONFIG_SCHEMA.keys).join(", ")}.`);
    }
  }
  return spec;
}

/**
 * Turn the text given on the command line into a value of the setting's type.
 * Numbers, booleans, lists and objects are read as JSON; a list also accepts
 * comma-separated words.
 * @param {string|string[]} keyPath
 * @param {string} raw
 * @returns {unknown}
 */
export function parseConfigValue(keyPath, raw) {
  const spec = settingSchema(keyPath);
  const textual = ["model", "modelId", "string", "name", "enum"];
  if (textual.includes(spec.type)) return raw;
  try {
    return JSON.parse(raw);
  } catch {
    if (spec.type === "array") return raw.split(",").map((item) => item.trim()).filter(Boolean);
    throw usageError(`Setting ${splitKeyPath(keyPath).join(".")} needs a ${spec.type} value written as JSON, not "${raw}".`);
  }
}

/**
 * Check one value against its schema entry.
 * @param {object} spec
 * @param {unknown} value
 * @param {string} at
 * @param {(ref: string, at: string) => void} checkModel
 */
function validateValue(spec, value, at, checkModel) {
  const fail = (expected) => {
    throw usageError(`Invalid value for ${at}: expected ${expected}, got ${JSON.stringify(value)}.`);
  };
  switch (spec.type) {
    case "object":
      if (!isPlainObject(value)) fail("an object");
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(spec.keys, key)) fail(`only ${Object.keys(spec.keys).join(", ")}`);
        validateValue(spec.keys[key], value[key], `${at}.${key}`, checkModel);
      }
      for (const key of spec.required ?? []) {
        if (value[key] === undefined) fail(`a "${key}" field`);
      }
      return;
    case "map":
      if (!isPlainObject(value)) fail("an object of named entries");
      for (const [key, entry] of Object.entries(value)) {
        if (!NAME.test(key)) fail("names made of letters, digits, '.', '_' or '-'");
        validateValue(spec.of, entry, `${at}.${key}`, checkModel);
      }
      return;
    case "array":
      if (!Array.isArray(value)) fail("a list");
      value.forEach((entry, i) => validateValue(spec.of, entry, `${at}[${i}]`, checkModel));
      return;
    case "boolean":
      if (typeof value !== "boolean") fail("true or false");
      return;
    case "count":
      if (!Number.isInteger(value) || value < 0 || value > (spec.max ?? Infinity)) {
        fail(spec.max === undefined ? "a whole number of 0 or more" : `a whole number from 0 to ${spec.max}`);
      }
      return;
    case "usd":
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) fail("an amount in USD of 0 or more");
      return;
    case "enum":
      if (!spec.values.includes(value)) fail(`one of ${spec.values.join(", ")}`);
      return;
    case "string":
      if (typeof value !== "string" || !value) fail("text");
      return;
    case "name":
      if (typeof value !== "string" || !NAME.test(value)) fail("a name");
      return;
    case "modelId":
      if (typeof value !== "string") fail("provider/model[#variant]");
      parseModel(value);
      return;
    case "model":
      if (value === null) return;
      if (typeof value !== "string" || !value) fail("provider/model[#variant] or a profile name");
      checkModel(value, at);
      return;
  }
}

/**
 * Validate stored settings. A bare model name must name a profile.
 * @param {object} settings - one scope's values
 * @param {Record<string, string>} profiles - every profile the scope can see
 */
export function validateConfig(settings, profiles = settings.profiles ?? {}) {
  const checkModel = (ref, at) => {
    if (ref.includes("/")) {
      parseModel(ref);
    } else if (!Object.hasOwn(profiles, ref)) {
      throw usageError(`Invalid model "${ref}" for ${at}. Use provider/model, provider/model#variant or a profile name (no profile "${ref}").`);
    }
  };
  validateValue(CONFIG_SCHEMA, settings, "config", checkModel);
  for (const profile of settings.escalate ?? []) {
    if (!Object.hasOwn(profiles, profile)) throw usageError(`escalate names "${profile}", which is not a profile.`);
  }
}

/**
 * Set one setting in a scope, or remove it when `value` is undefined. The
 * whole scope is validated before it is written.
 * @param {string} scope - "global", or a workspace path for an override
 * @param {string|string[]} keyPath
 * @param {unknown} value
 * @returns {object} the scope's stored values
 */
export function setConfigValue(scope, keyPath, value) {
  const parts = splitKeyPath(keyPath);
  settingSchema(parts);
  const apply = (stored) => {
    const next = structuredClone(stored);
    let node = next;
    for (const part of parts.slice(0, -1)) {
      if (!isPlainObject(node[part])) {
        if (value === undefined) return next;
        node[part] = {};
      }
      node = node[part];
    }
    const last = parts.at(-1);
    if (value === undefined) delete node[last];
    else node[last] = value;
    return next;
  };
  const visibleProfiles = (next) => scope === GLOBAL_SCOPE
    ? next.profiles ?? {}
    : { ...globalSettings().profiles, ...next.profiles };

  if (scope === GLOBAL_SCOPE) {
    let result;
    updatePluginConfig((config) => {
      const { model: legacy, ...rest } = config;
      const next = apply(legacy && !rest.defaultModel ? { ...rest, defaultModel: legacy } : rest);
      validateConfig(pickKnown(next), visibleProfiles(next));
      for (const key of Object.keys(config)) delete config[key];
      Object.assign(config, next);
      result = pickKnown(next);
    });
    return result;
  }
  let result;
  updateState(scope, (state) => {
    const next = apply(state.settings ?? {});
    validateConfig(pickKnown(next), visibleProfiles(next));
    state.settings = next;
    result = pickKnown(next);
  });
  return result;
}

/**
 * Turn a profile name into its model; any other value is returned as given.
 * @param {string|undefined|null} ref
 * @param {Record<string, string>} profiles
 * @returns {{ model: string|undefined, profile: string|null }}
 */
export function resolveProfile(ref, profiles) {
  if (ref && !ref.includes("/") && Object.hasOwn(profiles ?? {}, ref)) return { model: profiles[ref], profile: ref };
  return { model: ref ?? undefined, profile: null };
}

/**
 * The model to use: --model, then OPENCODE_PLUGIN_MODEL, then the command's
 * entry in commandModels, then defaultModel. Each may be a profile name.
 * The stop review gate uses only `gate.model`, then `commandModels.gate`.
 * Undefined means OpenCode uses the agent's configured model.
 * @param {string|boolean|undefined} explicit
 * @param {{ workspace?: string, command?: string }} [scope]
 * @returns {{ model: string|undefined, source: string, profile: string|null }}
 */
export function configuredModel(explicit, { workspace, command } = {}) {
  const config = getConfig(workspace);
  const pick = (ref, source) => ({ ...resolveProfile(ref, config.profiles), source });
  if (typeof explicit === "string" && explicit) return pick(explicit, "--model");
  if (command === "gate") {
    if (config.gate.model) return pick(config.gate.model, "config gate.model");
    if (config.commandModels.gate) return pick(config.commandModels.gate, "config commandModels.gate");
    return { model: undefined, source: "agent default", profile: null };
  }
  if (process.env[MODEL_ENV]) return pick(process.env[MODEL_ENV], MODEL_ENV);
  if (command && config.commandModels[command]) return pick(config.commandModels[command], `config commandModels.${command}`);
  if (config.defaultModel) return pick(config.defaultModel, "config");
  return { model: undefined, source: "agent default", profile: null };
}
