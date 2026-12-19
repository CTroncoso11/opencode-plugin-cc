// What the job hook programs share: server calls of the run's client.

import { Effect } from "effect";
import type { CompanionClient } from "../../lib/opencode-server.ts";
import type { JobContext } from "../domain/hooks.ts";
import type { OpenCodeError } from "../errors.ts";
import { request, toPlainOpenCodeError } from "../services/OpenCode.ts";

/** A call of the run's client; interrupting the hook aborts it, and a failure keeps the error's own message. */
export const serverCall = <A>(run: (signal: AbortSignal) => Promise<A>): Effect.Effect<A, OpenCodeError> => request(run, toPlainOpenCodeError);

/** The session of the run, as the server has it now. */
export const sessionOf = (ctx: Pick<JobContext, "client" | "sessionId">) => serverCall(() => ctx.client.getSession(ctx.sessionId));

export type SessionPermissions = Parameters<CompanionClient["setSessionPermissions"]>[1];

/** Replace the permission rules of the run's session. */
export const setPermissions = (ctx: Pick<JobContext, "client" | "sessionId">, rules: SessionPermissions) =>
  serverCall(() => ctx.client.setSessionPermissions(ctx.sessionId, rules));
