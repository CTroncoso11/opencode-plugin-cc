// Stop review gate: which model reviews, and when the review can be skipped.

import type { GateFingerprint, GateLast, GateModel, GateSkipDecision, GateVerdict } from "../core/domain/review.ts";
import { isRecord } from "./json.ts";
import type { ListedModel, ModelLister } from "./opencode-server.ts";
import { updateState } from "./state.ts";

export type { GateFingerprint, GateLast };

const gateState = () => import("../core/gate-state.ts");

/**
 * The first gate model the server knows: `gate.model`, else
 * `commandModels.gate`, else the plan agent's own model. A stale or mistyped
 * model must not block every stop.
 */
export const resolveGateModel = (client: ModelLister<ListedModel>, workspace: string): Promise<GateModel> =>
  gateState().then((core) => core.resolveGateModelPromise(client, workspace));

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
export const gateSkipDecision = (workspace: string, state: Readonly<Record<string, unknown>>): Promise<GateSkipDecision> =>
  gateState().then((core) => core.gateSkipDecisionPromise(workspace, state));

/** What the gate remembers of a stop. */
export const gateLastRecord = (fingerprint: GateFingerprint, { model = null, reviewed }: GateStop, at: string): GateLast =>
  ({ tree: fingerprint.tree, head: fingerprint.head, reviewed, model, at });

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
  const gateLast = gateLastRecord(fingerprint, { model, reviewed }, at);
  updateState(workspace, (state) => {
    state["gateLast"] = gateLast;
  });
}

/**
 * Start the gate from the current state: a clean tree becomes the baseline,
 * and a dirty one (or no git) leaves no record, so the first stop is reviewed.
 */
export const resetGateBaseline = (workspace: string): Promise<void> =>
  gateState().then((core) => core.resetGateBaselinePromise(workspace));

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
