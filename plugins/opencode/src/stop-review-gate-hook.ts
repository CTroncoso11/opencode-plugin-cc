#!/usr/bin/env node

// Stop review gate hook for the OpenCode companion.
// When enabled, asks OpenCode to review the previous Claude turn before the
// session stops. The built-in /review command is not used here: that command
// reviews git state, and this gate reviews one Claude turn. Only a stop that
// needs a review loads the server client.

import process from "node:process";
import { Console, Effect } from "effect";
import { WAITING_STATUS } from "./lib/inbox.ts";
import type { GateSkipDecision } from "./core/domain/review.ts";
import { readHookInput } from "./lib/hook-input.ts";
import { attempt, defectsAsFailures } from "./core/errors.ts";
import { runHook } from "./core/hook-main.ts";
import { isActiveJob, readJob } from "./lib/job-control.ts";
import { isRecord } from "./lib/json.ts";
import { loadState, type StateData } from "./lib/state.ts";
import { GitLive } from "./core/services/Git.ts";
import { resolveWorkspace } from "./core/services/Workspace.ts";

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

const emitDecision = (payload: { readonly decision: "block"; readonly reason: string }) => Console.log(JSON.stringify(payload));

const logNote = (message: string | null) => (message ? Console.error(message) : Effect.void);

const program = Effect.gen(function* () {
  const input = yield* attempt(readHookInput);
  const workspace = yield* resolveWorkspace(input.cwd || process.env["CLAUDE_PROJECT_DIR"]).pipe(Effect.provide(GitLive));
  const state = yield* attempt(() => loadState(workspace));
  const note = runningTaskNote(state, input.session_id);

  if (!isRecord(state.config) || !state.config["reviewGate"]) return yield* logNote(note);

  const gate = yield* Effect.promise(() => import("./core/gate-state.ts"));
  const decision = yield* gate.gateSkipDecision(workspace, state).pipe(
    Effect.provide(gate.layer),
    defectsAsFailures,
    Effect.catch((): Effect.Effect<GateSkipDecision> => Effect.succeed({ skip: false, fingerprint: null })),
  );
  if (decision.skip) {
    if (decision.baseline) yield* gate.recordGateStop(workspace, decision.fingerprint, { reviewed: false }).pipe(Effect.provide(gate.layer));
    yield* logNote(`OpenCode stop review skipped: ${decision.reason}.`);
    return yield* logNote(note);
  }

  const { OpenCode, OpenCodeLive } = yield* Effect.promise(() => import("./core/services/OpenCode.ts"));
  const running = yield* Effect.flatMap(OpenCode, (opencode) => opencode.serverRunning).pipe(Effect.provide(OpenCodeLive));
  if (!running) {
    yield* logNote("OpenCode is not set up for the review gate. Run /opencode:setup.");
    return yield* logNote(note);
  }

  const { dailyBudget } = yield* Effect.promise(() => import("./lib/limits.ts"));
  const { reason: budgetStop } = yield* attempt(() => dailyBudget(workspace));
  if (budgetStop) {
    yield* logNote(`The stop-time OpenCode review was skipped: ${budgetStop}`);
    return yield* logNote(note);
  }

  const { gateOutcome, layer } = yield* Effect.promise(() => import("./core/stop-gate.ts"));
  const outcome = yield* gateOutcome({ workspace, lastAssistantMessage: input.last_assistant_message, startedAt: HOOK_STARTED_AT }).pipe(Effect.provide(layer));
  if (!outcome.ok) return yield* emitDecision({ decision: "block", reason: note ? `${note} ${outcome.reason}` : outcome.reason });
  yield* gate.recordGateStop(workspace, decision.fingerprint, { model: outcome.model, reviewed: true }).pipe(Effect.provide(gate.layer));
  yield* logNote(note);
});

void runHook(program, (message) => {
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
