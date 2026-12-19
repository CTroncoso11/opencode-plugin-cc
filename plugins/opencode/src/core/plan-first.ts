// --plan-first: the plan run leaves read-only denies on its OpenCode session;
// an approval lifts them so the build run may edit. The prompts, the approval
// rules and the short state writes stay in src/lib/plan-first.ts.

import { Effect } from "effect";
import { READ_ONLY_ACTIONS } from "../lib/opencode-server.ts";
import type { SessionAccess } from "../lib/plan-first.ts";
import type { OpenCodeError } from "./errors.ts";
import { toPromise } from "./promise.ts";
import { request } from "./services/OpenCode.ts";

/** Remove the read-only denies the plan run left on the session. Other rules stay. */
export const liftPlanRestrictions = (client: SessionAccess, sessionId: string): Effect.Effect<void, OpenCodeError> =>
  Effect.gen(function* () {
    const session = yield* request(() => client.getSession(sessionId));
    const rules = session.permissions ?? [];
    const kept = rules.filter((rule) => !(rule.effect === "deny" && rule.resource === "*" && READ_ONLY_ACTIONS.includes(rule.action)));
    if (kept.length !== rules.length) yield* request(() => client.setSessionPermissions(sessionId, kept));
  });

export const liftPlanRestrictionsPromise = (client: SessionAccess, sessionId: string): Promise<void> =>
  toPromise(liftPlanRestrictions(client, sessionId));
