// Stop review gate: which model reviews, and when the review can be skipped.

import type { GateFingerprint, GateLast, GateVerdict } from "../core/domain/review.ts";
import { isRecord } from "./json.ts";
import { updateState } from "./state.ts";

export type { GateFingerprint, GateLast };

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
