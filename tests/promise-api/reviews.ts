import { Effect } from "effect";
import type { GateModel, GateSkipDecision, ReviewCacheParts, ReviewTarget } from "../../plugins/opencode/src/core/domain/review.ts";
import * as gate from "../../plugins/opencode/src/core/gate-state.ts";
import { toPromise } from "../../plugins/opencode/src/core/promise.ts";
import * as target from "../../plugins/opencode/src/core/review-target.ts";
import { request } from "../../plugins/opencode/src/core/opencode/request.ts";
import { ProcessLive } from "../../plugins/opencode/src/core/services/Process.ts";
import type { ListedModel, ModelLister } from "../../plugins/opencode/src/lib/opencode-server.ts";
import { onProcess } from "./process.ts";

export const resolveGateModel = (client: ModelLister<ListedModel>, workspace: string): Promise<GateModel> =>
  toPromise(gate.resolveGateModel(client, workspace));
export const gateSkipDecision = (workspace: string, state: Readonly<Record<string, unknown>>): Promise<GateSkipDecision> =>
  toPromise(gate.gateSkipDecision(workspace, state).pipe(Effect.provide(ProcessLive)));
export const resetGateBaseline = (workspace: string): Promise<void> => toPromise(gate.resetGateBaseline(workspace).pipe(Effect.provide(gate.layer)));

export interface ReviewClient {
  readonly vcsStatus: () => Promise<ReadonlyArray<unknown>>;
  readonly vcsBase: () => Promise<{ readonly name?: string | undefined } | null | undefined>;
}

const source = (client: ReviewClient): target.ReviewSource => ({
  vcsStatus: request(() => client.vcsStatus()),
  vcsBase: request(() => client.vcsBase()),
});

export const resolveReviewTarget = (
  client: ReviewClient,
  workspace: string,
  options: { readonly scope?: string | undefined; readonly base?: string | undefined } = {},
): Promise<ReviewTarget> => onProcess(target.resolveReviewTarget(source(client), workspace, options));
export const assertReviewBase = (workspace: string, base: string | undefined): Promise<void> => onProcess(target.assertReviewBase(workspace, base));
export const targetHasChanges = (workspace: string, reviewTarget: ReviewTarget): Promise<boolean | null> =>
  onProcess(target.targetHasChanges(workspace, reviewTarget));
export const reviewCacheKey = (workspace: string, reviewTarget: ReviewTarget, parts: ReviewCacheParts): Promise<string | null> =>
  onProcess(target.reviewCacheKey(workspace, reviewTarget, parts));
