// Stop review gate: which model reviews, and when the review can be skipped.

import { configuredModel, getConfig, resolveProfile } from "./config.mjs";
import { updateState } from "./state.mjs";
import { worktreeFingerprint } from "./git-state.mjs";
import { validateModel } from "./opencode-server.mjs";

/**
 * @typedef {{ tree: string, head: string|null, headTree: string|null }} GateFingerprint
 * @typedef {{ tree: string, head?: string|null, reviewed?: boolean, model?: string|null, at?: string }} GateLast
 */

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
 * The first gate model the server knows: the gate model, else the "gate"
 * command chain without `gate.model`, else the OpenCode default model. A
 * stale or mistyped model must not block every stop.
 * @param {{ listModels: () => Promise<{ data?: object[] }> }} client
 * @param {string} workspace
 * @returns {Promise<{ model: string|undefined, note: string|null }>}
 */
export async function resolveGateModel(client, workspace) {
  const candidates = [gateModel(workspace), configuredModel(undefined, { workspace, command: "gate" })];
  const problems = [];
  const tried = new Set();
  for (const { model, source } of candidates) {
    if (!model) break;
    if (tried.has(model)) continue;
    tried.add(model);
    try {
      await validateModel(client, model);
      return { model, note: problems.length > 0 ? `${problems.join(" ")} Using ${model} (${source}).` : null };
    } catch (err) {
      problems.push(`The gate model ${model} (${source}) is not available: ${err.message}`);
    }
  }
  return { model: undefined, note: problems.length > 0 ? `${problems.join(" ")} Using the OpenCode default model.` : null };
}

/**
 * Decide whether the gate can allow a stop without asking OpenCode. With
 * `gate.skipUnchanged` (the default) the review is skipped when the working
 * tree and HEAD are the ones the gate last recorded (an allowed review, or
 * a clean stop it saw first). With no record yet, a clean tree is skipped and
 * becomes the record (`baseline`). A commit made in a turn moves HEAD, so it
 * is reviewed. Outside git the review always runs.
 * @param {string} workspace
 * @param {{ gateLast?: GateLast }} state
 * @returns {Promise<{ skip: boolean, reason?: string, baseline?: boolean, fingerprint: GateFingerprint|null }>}
 */
export async function gateSkipDecision(workspace, state) {
  if (getConfig(workspace).gate?.skipUnchanged === false) return { skip: false, fingerprint: null };
  const fingerprint = await worktreeFingerprint(workspace);
  if (!fingerprint) return { skip: false, fingerprint: null };
  const last = state.gateLast;
  if (last) {
    if (last.tree !== fingerprint.tree || last.head !== fingerprint.head) return { skip: false, fingerprint };
    const reason = last.reviewed === false
      ? "git shows no change and HEAD has not moved since the gate first saw this tree"
      : "no change since the last allowed stop review";
    return { skip: true, reason, fingerprint };
  }
  if (fingerprint.tree === fingerprint.headTree) {
    return { skip: true, reason: "git shows no uncommitted change", baseline: true, fingerprint };
  }
  return { skip: false, fingerprint };
}

/**
 * Remember the working tree and HEAD of a stop: an allowed review
 * (`reviewed`), or a clean stop recorded as the baseline. A blocked stop is
 * not remembered: it is reviewed again.
 * @param {string} workspace
 * @param {GateFingerprint|null} fingerprint
 * @param {{ model?: string|null, reviewed: boolean }} details
 */
export function recordGateStop(workspace, fingerprint, { model = null, reviewed }) {
  if (!fingerprint) return;
  updateState(workspace, (state) => {
    state.gateLast = { tree: fingerprint.tree, head: fingerprint.head, reviewed, model, at: new Date().toISOString() };
  });
}

/**
 * Start the gate from the current state: a clean tree becomes the baseline,
 * and a dirty one (or no git) leaves no record, so the first stop is reviewed.
 * @param {string} workspace
 */
export async function resetGateBaseline(workspace) {
  const fingerprint = await worktreeFingerprint(workspace).catch(() => null);
  updateState(workspace, (state) => {
    delete state.gateLast;
  });
  if (fingerprint && fingerprint.tree === fingerprint.headTree) recordGateStop(workspace, fingerprint, { reviewed: false });
}
