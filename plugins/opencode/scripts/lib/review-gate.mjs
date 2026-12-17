// Stop review gate: which model reviews, and when the review can be skipped.

import { configuredModel, getConfig, resolveProfile } from "./config.mjs";
import { updateState } from "./state.mjs";
import { worktreeFingerprint } from "./git-state.mjs";

/**
 * The gate's model: the `gate.model` setting, else the model chain for the
 * "gate" command (OPENCODE_PLUGIN_MODEL, commandModels.gate, defaultModel).
 * @param {string} workspace
 * @returns {{ model: string|undefined, source: string, profile: string|null }}
 */
export function gateModel(workspace) {
  const config = getConfig(workspace);
  if (config.gate?.model) return { ...resolveProfile(config.gate.model, config.profiles), source: "config gate.model" };
  return configuredModel(undefined, { workspace, command: "gate" });
}

/**
 * Decide whether the gate can allow a stop without asking OpenCode. With
 * `gate.skipUnchanged` (the default) the review is skipped when the working
 * tree is the one the gate last allowed, or, before any gated review, when git
 * shows no uncommitted change. Outside git the review always runs.
 * @param {string} workspace
 * @param {{ gateLast?: { tree: string } }} state
 * @returns {Promise<{ skip: boolean, reason?: string, tree: string|null }>}
 */
export async function gateSkipDecision(workspace, state) {
  if (getConfig(workspace).gate?.skipUnchanged === false) return { skip: false, tree: null };
  const fingerprint = await worktreeFingerprint(workspace);
  if (!fingerprint) return { skip: false, tree: null };
  const { tree, headTree } = fingerprint;
  if (state.gateLast?.tree === tree) return { skip: true, reason: "no change since the last allowed stop review", tree };
  if (!state.gateLast && tree === headTree) return { skip: true, reason: "git shows no uncommitted change", tree };
  return { skip: false, tree };
}

/**
 * Remember the working tree the gate allowed, so an unchanged tree skips the
 * next review. A blocked stop is not remembered: it is reviewed again.
 * @param {string} workspace
 * @param {string|null} tree
 * @param {string|null|undefined} model
 */
export function recordGateAllow(workspace, tree, model) {
  if (!tree) return;
  updateState(workspace, (state) => {
    state.gateLast = { tree, model: model ?? null, at: new Date().toISOString() };
  });
}
