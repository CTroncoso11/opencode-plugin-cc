// Stop review gate: which model reviews, and when the review can be skipped.

import { worktreeFingerprint } from "./git-state.ts";
import type { GateFingerprint, GateLast, GateModel, GateSkipDecision, GateVerdict } from "../core/domain/review.ts";
import { getConfig, resolveProfile } from "./config.ts";
import { messageOf } from "./errors.ts";
import { isRecord } from "./json.ts";
import { validateModel, type ListedModel, type ModelLister } from "./opencode-server.ts";
import { updateState } from "./state.ts";

export type { GateFingerprint, GateLast };

/**
 * The first gate model the server knows: `gate.model`, else
 * `commandModels.gate`, else the plan agent's own model. A stale or mistyped
 * model must not block every stop.
 */
export async function resolveGateModel(client: ModelLister<ListedModel>, workspace: string): Promise<GateModel> {
  const config = getConfig(workspace);
  const candidates = [
    { ref: config.gate.model, source: "config gate.model" },
    { ref: config.commandModels.gate, source: "config commandModels.gate" },
  ].flatMap(({ ref, source }) => (ref ? [{ ...resolveProfile(ref, config.profiles), source }] : []));
  const problems: string[] = [];
  const tried = new Set<string>();
  for (const { model, source } of candidates) {
    if (!model) break;
    if (tried.has(model)) continue;
    tried.add(model);
    try {
      await validateModel(client, model);
      return { model, note: problems.length > 0 ? `${problems.join(" ")} Using ${model} (${source}).` : null };
    } catch (err) {
      problems.push(`The gate model ${model} (${source}) is not available: ${messageOf(err)}`);
    }
  }
  return { model: undefined, note: problems.length > 0 ? `${problems.join(" ")} Using the OpenCode default model.` : null };
}

/** The gate's record in a state.json, when it has the shape the gate writes. */
export function gateLastOf(state: Readonly<Record<string, unknown>>): GateLast | null {
  const last = state["gateLast"];
  if (!isRecord(last) || typeof last["tree"] !== "string") return null;
  const head = last["head"];
  const reviewed = last["reviewed"];
  return {
    tree: last["tree"],
    ...(typeof head === "string" || head === null ? { head } : {}),
    ...(typeof reviewed === "boolean" ? { reviewed } : {}),
  };
}

/**
 * Decide whether the gate can allow a stop without asking OpenCode. With
 * `gate.skipUnchanged` (the default) the review is skipped when the working
 * tree and HEAD are the ones the gate last recorded (an allowed review, or
 * a clean stop it saw first). With no record yet, a clean tree is skipped and
 * becomes the record (`baseline`). A commit made in a turn moves HEAD, so it
 * is reviewed. Outside git the review always runs.
 */
export async function gateSkipDecision(workspace: string, state: Readonly<Record<string, unknown>>): Promise<GateSkipDecision> {
  if (getConfig(workspace).gate.skipUnchanged === false) return { skip: false, fingerprint: null };
  const fingerprint = await worktreeFingerprint(workspace);
  if (!fingerprint) return { skip: false, fingerprint: null };
  if (state["gateLast"]) {
    const last = gateLastOf(state);
    if (!last || last.tree !== fingerprint.tree || last.head !== fingerprint.head) return { skip: false, fingerprint };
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

export interface GateStop {
  readonly model?: string | null | undefined;
  readonly reviewed: boolean;
}

/**
 * Remember the working tree and HEAD of a stop: an allowed review
 * (`reviewed`), or a clean stop recorded as the baseline. A blocked stop is
 * not remembered: it is reviewed again.
 */
export function recordGateStop(
  workspace: string,
  fingerprint: GateFingerprint | null,
  { model = null, reviewed }: GateStop,
  at: string = new Date().toISOString(),
): void {
  if (!fingerprint) return;
  const gateLast: GateLast = { tree: fingerprint.tree, head: fingerprint.head, reviewed, model, at };
  updateState(workspace, (state) => {
    state["gateLast"] = gateLast;
  });
}

/**
 * Start the gate from the current state: a clean tree becomes the baseline,
 * and a dirty one (or no git) leaves no record, so the first stop is reviewed.
 */
export async function resetGateBaseline(workspace: string): Promise<void> {
  const fingerprint = await worktreeFingerprint(workspace).catch(() => null);
  updateState(workspace, (state) => {
    delete state["gateLast"];
  });
  if (fingerprint && fingerprint.tree === fingerprint.headTree) recordGateStop(workspace, fingerprint, { reviewed: false });
}

/** Read the reviewer's answer: its first line starts with ALLOW: or BLOCK:. */
export function parseStopReviewOutput(raw: string | null | undefined): GateVerdict {
  const text = String(raw ?? "").trim();
  if (!text) {
    return { ok: false, reason: "The stop-time OpenCode review returned no final output. Run /opencode:review manually or bypass the gate." };
  }
  const firstLine = (text.split(/\r?\n/, 1)[0] ?? "").trim();
  if (firstLine.startsWith("ALLOW:")) return { ok: true, reason: null };
  if (firstLine.startsWith("BLOCK:")) {
    const reason = firstLine.slice("BLOCK:".length).trim() || text;
    return {
      ok: false,
      reason: `OpenCode stop-time review found issues that still need fixes before ending the session: ${reason}`,
    };
  }
  return {
    ok: false,
    reason: "The stop-time OpenCode review returned an unexpected answer. Run /opencode:review manually or bypass the gate.",
  };
}
