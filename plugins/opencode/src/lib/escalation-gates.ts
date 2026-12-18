// Gates on escalation: a pack can veto the retry of a failed job with the
// next model. No Effect import: lib/model-routing.ts reads it.

import type { JsonRecord } from "./json.ts";

export interface EscalationGate {
  readonly id: string;
  /** The reason the failed job must not be retried, or null. */
  readonly veto: (job: Readonly<JsonRecord>, error: unknown) => string | null;
}

const gates = new Map<string, EscalationGate>();

/** Register a gate, or replace the gate with the same id. */
export function registerEscalationGate(gate: EscalationGate): void {
  gates.set(gate.id, gate);
}

export function unregisterEscalationGate(id: string): boolean {
  return gates.delete(id);
}

/** The reason of the first gate that vetoes, or null. */
export function escalationVeto(job: Readonly<JsonRecord>, error: unknown): string | null {
  for (const gate of gates.values()) {
    const reason = gate.veto(job, error);
    if (reason) return reason;
  }
  return null;
}
