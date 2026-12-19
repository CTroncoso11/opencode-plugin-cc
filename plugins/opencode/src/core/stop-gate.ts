// The stop gate's review of one Claude turn. The review session is a resource:
// its release writes the gate's audit line on every ending. A watchdog ends
// the review before the Stop hook's own timeout (hooks.json gives it 900 s),
// so the session is interrupted and its spend is still audited.

import { Clock, Console, Duration, Effect, Exit, Layer, Option } from "effect";
import { extractResponseText, formatModel, type CompanionClient, type SessionMessage } from "../lib/opencode-server.ts";
import { fillTemplate } from "../lib/prompt-template.ts";
import { parseStopReviewOutput } from "../lib/review-gate.ts";
import { attempt, defectsAsFailures, legacyErrorOfFailure, TimeoutExceededError, type CompanionFailure } from "./errors.ts";
import { resolveGateModel } from "./gate-state.ts";
import { pricedUsage } from "./opencode/priced-usage.ts";
import { promiseMessages } from "./opencode/usage.ts";
import { AuditLog, AuditLogLive } from "./services/AuditLog.ts";
import { OpenCode, OpenCodeLive, request } from "./services/OpenCode.ts";
import { PriceCacheLive } from "./services/Pricing.ts";
import { SettingsLive } from "./services/Settings.ts";
import { nowIso } from "./time.ts";

const DEFAULT_TIMEOUT_MS = 840_000;
const GATE_AGENT = "plan";
const pricing = Layer.mergeAll(SettingsLive, PriceCacheLive);

export interface GateReviewInput {
  readonly workspace: string;
  readonly lastAssistantMessage?: string | undefined;
  /** When the hook started (epoch ms); the timeout counts from there. */
  readonly startedAt: number;
  /** Defaults to OPENCODE_GATE_TIMEOUT_MS, else 840 s. */
  readonly timeoutMs?: number;
}

export type GateOutcome =
  | { readonly ok: true; readonly model: string | undefined }
  | { readonly ok: false; readonly reason: string };

const gateTimeoutMs = (): number => Number(process.env["OPENCODE_GATE_TIMEOUT_MS"]) || DEFAULT_TIMEOUT_MS;

export function buildStopReviewPrompt(lastAssistantMessage: string | undefined): string {
  const message = String(lastAssistantMessage ?? "").trim();
  return fillTemplate("stop-review-gate.md", { CLAUDE_RESPONSE_BLOCK: message ? `Previous Claude response:\n${message}` : "" });
}

/** The model and agent that answered. */
const answeredBy = (response: SessionMessage | null) => ({
  model: response && "model" in response ? formatModel(response.model) : null,
  agent: response && "agent" in response && typeof response.agent === "string" ? response.agent : GATE_AGENT,
});

/** Put the gate's spend in the audit log, so `cost` and the daily budget count it. Never fails. */
const auditGate = (client: CompanionClient, workspace: string, sessionId: string, createdAt: string, exit: Exit.Exit<SessionMessage, CompanionFailure>) =>
  Effect.gen(function* () {
    const response = Exit.isSuccess(exit) ? exit.value : null;
    const { model, agent } = answeredBy(response);
    const usage = yield* pricedUsage(
      { messages: promiseMessages(client), listModels: request(() => client.listModels()) }, sessionId, 0, model, null, process.cwd(),
    ).pipe(Effect.map(Option.getOrNull), Effect.provide(pricing));
    yield* (yield* AuditLog).append(workspace, {
      type: "gate",
      title: "Stop review gate",
      model,
      agent,
      status: response ? "completed" : "failed",
      usage,
      createdAt,
      completedAt: yield* nowIso,
      opencodeSessionId: sessionId,
    });
  });

/**
 * Send the review prompt and wait for the answer, until the deadline that
 * counts from the hook's start. The watchdog interrupts the wait, which
 * interrupts the session.
 */
const watchedPrompt = (client: CompanionClient, sessionId: string, input: GateReviewInput, model: string | undefined) =>
  Effect.gen(function* () {
    const opencode = yield* OpenCode;
    const timeoutMs = input.timeoutMs ?? gateTimeoutMs();
    const remaining = Math.max(1, timeoutMs - ((yield* Clock.currentTimeMillis) - input.startedAt));
    const text = yield* attempt(() => buildStopReviewPrompt(input.lastAssistantMessage));
    const prompt = opencode.prompt(client, sessionId, text, { agent: GATE_AGENT, allowShell: true, model, timeoutMs: remaining });
    return yield* prompt.pipe(Effect.timeoutOrElse({
      duration: Duration.millis(remaining),
      orElse: () => Effect.fail(new TimeoutExceededError({ message: `timeout: the review did not finish within ${timeoutMs} ms` })),
    }));
  });

/** Review the turn and read the verdict; a failure is the reason to block the stop. */
export const gateReview = (input: GateReviewInput): Effect.Effect<GateOutcome, CompanionFailure, OpenCode | AuditLog> =>
  Effect.gen(function* () {
    const opencode = yield* OpenCode;
    const createdAt = yield* nowIso;
    const client = yield* opencode.client(input.workspace);
    const { model, note } = yield* resolveGateModel(client, input.workspace);
    if (note) yield* Console.error(note);
    const response = yield* Effect.acquireUseRelease(
      opencode.createSession(client, { title: "Stop Review Gate", readOnly: true, allowShell: true }),
      (sessionId) => watchedPrompt(client, sessionId, input, model),
      (sessionId, exit) => auditGate(client, input.workspace, sessionId, createdAt, exit),
    );
    const verdict = parseStopReviewOutput(extractResponseText("content" in response ? response : null));
    const outcome: GateOutcome = verdict.ok ? { ok: true, model } : { ok: false, reason: verdict.reason ?? "" };
    return outcome;
  });

/** The gate's outcome; any failure, a defect included, becomes the reason to block. */
export const gateOutcome = (input: GateReviewInput): Effect.Effect<GateOutcome, never, OpenCode | AuditLog> =>
  defectsAsFailures(gateReview(input)).pipe(
    Effect.catch((failure: CompanionFailure) =>
      Effect.succeed<GateOutcome>({ ok: false, reason: `The stop-time OpenCode review failed: ${legacyErrorOfFailure(failure).message}` })),
  );

export const layer = Layer.mergeAll(AuditLogLive, OpenCodeLive);

/** Run the gate review with the live services. */
export function runGateReview(input: GateReviewInput): Promise<GateOutcome> {
  return Effect.runPromise(gateOutcome(input).pipe(Effect.provide(layer)));
}
