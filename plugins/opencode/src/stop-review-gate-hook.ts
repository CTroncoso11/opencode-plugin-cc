#!/usr/bin/env node

// Stop review gate hook for the OpenCode companion.
// When enabled, asks OpenCode to review the previous Claude turn before the
// session stops. The built-in /review command is not used here: that command
// reviews git state, and this gate reviews one Claude turn. Only a stop that
// needs a review loads the server client and the Effect runtime.

import process from "node:process";
import { WAITING_STATUS } from "../scripts/lib/inbox.mjs";
import type { GateSkipDecision } from "./core/domain/review.ts";
import { readHookInput } from "./lib/hook-input.ts";
import { isActiveJob, readJob } from "./lib/job-control.ts";
import { isRecord } from "./lib/json.ts";
import { loadState, type StateData } from "./lib/state.ts";
import { resolveWorkspace } from "./lib/workspace.ts";

const HOOK_STARTED_AT = Date.now();

function runningTaskNote(state: StateData, sessionId: string | undefined): string | null {
  const active = (state.jobs ?? []).map(readJob).filter((job) => isActiveJob(job) && (!sessionId || job.sessionId === sessionId));
  const waiting = active.filter((job) => job.status === WAITING_STATUS);
  const running = active.find((job) => job.status !== WAITING_STATUS);
  const notes = waiting.map((job) =>
    `OpenCode task ${job.id} is waiting for an answer. Check /opencode:status ${job.id} and reply with /opencode:answer ${job.id} <answer>, or use /opencode:cancel ${job.id} to stop it.`);
  if (running) {
    notes.push(`OpenCode task ${running.id} is still running. Check /opencode:status and use /opencode:cancel ${running.id} if you want to stop it before ending the session.`);
  }
  return notes.length > 0 ? notes.join(" ") : null;
}

function emitDecision(payload: { readonly decision: "block"; readonly reason: string }): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function logNote(message: string | null): void {
  if (message) process.stderr.write(`${message}\n`);
}

async function main(): Promise<void> {
  const input = readHookInput();
  const workspace = await resolveWorkspace(input.cwd || process.env["CLAUDE_PROJECT_DIR"]);
  const state = loadState(workspace);
  const note = runningTaskNote(state, input.session_id);

  if (!isRecord(state.config) || !state.config["reviewGate"]) {
    logNote(note);
    return;
  }

  const { gateSkipDecision, recordGateStop } = await import("./lib/review-gate.ts");
  const decision = await gateSkipDecision(workspace, state).catch((): GateSkipDecision => ({ skip: false, fingerprint: null }));
  if (decision.skip) {
    if (decision.baseline) recordGateStop(workspace, decision.fingerprint, { reviewed: false });
    logNote(`OpenCode stop review skipped: ${decision.reason ?? ""}.`);
    logNote(note);
    return;
  }

  const { isServerRunning } = await import("./lib/opencode-server.ts");
  if (!(await isServerRunning())) {
    logNote("OpenCode is not set up for the review gate. Run /opencode:setup.");
    logNote(note);
    return;
  }

  const { dailyBudget } = await import("../scripts/lib/limits.mjs");
  const { reason: budgetStop } = dailyBudget(workspace);
  if (budgetStop) {
    logNote(`The stop-time OpenCode review was skipped: ${budgetStop}`);
    logNote(note);
    return;
  }

  const { runGateReview } = await import("./core/stop-gate.ts");
  const outcome = await runGateReview({ workspace, lastAssistantMessage: input.last_assistant_message, startedAt: HOOK_STARTED_AT });
  if (!outcome.ok) {
    emitDecision({ decision: "block", reason: note ? `${note} ${outcome.reason}` : outcome.reason });
    return;
  }
  recordGateStop(workspace, decision.fingerprint, { model: outcome.model, reviewed: true });
  logNote(note);
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
