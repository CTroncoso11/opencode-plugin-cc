// The stop review gate's decisions: which model reviews, when a review can be
// skipped, and what the gate remembers of a stop (`gateLast` in state.json).

import { Effect, Layer } from "effect";
import { getConfig, resolveProfile } from "../lib/config.ts";
import type { ListedModel, ModelLister } from "../lib/opencode-server.ts";
import { gateLastOf, gateLastRecord, type GateStop } from "../lib/review-gate.ts";
import type { GateFingerprint, GateModel, GateSkipDecision } from "./domain/review.ts";
import { attempt, type CompanionFailure } from "./errors.ts";
import { worktreeFingerprint } from "./git.ts";
import { validateModel } from "./opencode/models.ts";
import { request } from "./opencode/request.ts";
import { toPromise } from "./promise.ts";
import { ProcessLive, type Process } from "./services/Process.ts";
import { StateStore, StateStoreWithLock } from "./services/StateStore.ts";
import { nowIso } from "./time.ts";

/**
 * The first gate model the server knows: `gate.model`, else
 * `commandModels.gate`, else the plan agent's own model. A stale or mistyped
 * model must not block every stop.
 */
export const resolveGateModel = (client: ModelLister<ListedModel>, workspace: string): Effect.Effect<GateModel, CompanionFailure> =>
  Effect.gen(function* () {
    const config = yield* attempt(() => getConfig(workspace));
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
      const problem = yield* validateModel((types) => request(() => client.listModels({ types })), model).pipe(
        Effect.as(null),
        Effect.catch((failure) => Effect.succeed(`The gate model ${model} (${source}) is not available: ${failure.message}`)),
      );
      if (problem === null) return { model, note: problems.length > 0 ? `${problems.join(" ")} Using ${model} (${source}).` : null };
      problems.push(problem);
    }
    return { model: undefined, note: problems.length > 0 ? `${problems.join(" ")} Using the OpenCode default model.` : null };
  });

/**
 * Decide whether the gate can allow a stop without asking OpenCode. With
 * `gate.skipUnchanged` (the default) the review is skipped when the working
 * tree and HEAD are the ones the gate last recorded (an allowed review, or
 * a clean stop it saw first). With no record yet, a clean tree is skipped and
 * becomes the record (`baseline`). A commit made in a turn moves HEAD, so it
 * is reviewed. Outside git the review always runs.
 */
export const gateSkipDecision = (workspace: string, state: Readonly<Record<string, unknown>>): Effect.Effect<GateSkipDecision, CompanionFailure, Process> =>
  Effect.gen(function* () {
    if ((yield* attempt(() => getConfig(workspace))).gate.skipUnchanged === false) return { skip: false, fingerprint: null };
    const fingerprint = yield* worktreeFingerprint(workspace);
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
  });

/**
 * Remember the working tree and HEAD of a stop: an allowed review
 * (`reviewed`), or a clean stop recorded as the baseline. A blocked stop is
 * not remembered: it is reviewed again. One locked update of state.json.
 */
export const recordGateStop = (workspace: string, fingerprint: GateFingerprint | null, stop: GateStop) =>
  Effect.gen(function* () {
    if (!fingerprint) return;
    const record = gateLastRecord(fingerprint, stop, yield* nowIso);
    yield* (yield* StateStore).modify(workspace, (state) => [undefined, { ...state, gateLast: record }]);
  });

/**
 * Start the gate from the current state: a clean tree becomes the baseline,
 * and a dirty one (or no git) leaves no record, so the first stop is reviewed.
 */
export const resetGateBaseline = (workspace: string) =>
  Effect.gen(function* () {
    const fingerprint = yield* worktreeFingerprint(workspace);
    const baseline = fingerprint && fingerprint.tree === fingerprint.headTree ? gateLastRecord(fingerprint, { reviewed: false }, yield* nowIso) : null;
    yield* (yield* StateStore).modify(workspace, (state) => {
      const next = { ...state };
      delete next["gateLast"];
      return [undefined, baseline ? { ...next, gateLast: baseline } : next];
    });
  });

export const layer = Layer.mergeAll(StateStoreWithLock, ProcessLive);

export const resolveGateModelPromise = (client: ModelLister<ListedModel>, workspace: string) => toPromise(resolveGateModel(client, workspace));
export const gateSkipDecisionPromise = (workspace: string, state: Readonly<Record<string, unknown>>) => toPromise(gateSkipDecision(workspace, state).pipe(Effect.provide(ProcessLive)));
export const resetGateBaselinePromise = (workspace: string) => toPromise(resetGateBaseline(workspace).pipe(Effect.provide(layer)));
