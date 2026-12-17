// Plugin settings: the default model and how a command picks its model.

import { loadPluginConfig } from "./state.mjs";

export const MODEL_ENV = "OPENCODE_PLUGIN_MODEL";

/**
 * The model to use: --model, then OPENCODE_PLUGIN_MODEL, then `config --set-model`.
 * Undefined means OpenCode uses the agent's configured model.
 * @param {string|boolean|undefined} explicit
 * @returns {{ model: string|undefined, source: string }}
 */
export function configuredModel(explicit) {
  if (typeof explicit === "string" && explicit) return { model: explicit, source: "--model" };
  if (process.env[MODEL_ENV]) return { model: process.env[MODEL_ENV], source: MODEL_ENV };
  const saved = loadPluginConfig().model;
  if (saved) return { model: saved, source: "config" };
  return { model: undefined, source: "agent default" };
}
