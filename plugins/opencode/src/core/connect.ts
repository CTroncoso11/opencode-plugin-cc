// Connect to OpenCode and check the names a job will use, before the job is created.

import { Effect } from "effect";
import type { ConnectedClient } from "../lib/opencode-server.ts";
import type { CompanionFailure } from "./errors.ts";
import { apiOf } from "./opencode/client.ts";
import { connect } from "./opencode/discovery.ts";
import { parseModelRef, validateAgent, validateModel } from "./opencode/models.ts";

export interface ConnectNames {
  readonly models?: ReadonlyArray<string | null | undefined>;
  readonly agent?: string | undefined;
}

/** Connect to OpenCode (started when it does not run) and reject an unknown model or agent. A malformed model fails before the connection. */
export const connectChecked = (workspace: string, { models = [], agent }: ConnectNames = {}): Effect.Effect<ConnectedClient, CompanionFailure> =>
  Effect.gen(function* () {
    const unique = [...new Set(models.filter((model): model is string => !!model))];
    for (const model of unique) yield* parseModelRef(model);
    const client = yield* connect({ cwd: workspace });
    const api = apiOf(client);
    for (const model of unique) yield* validateModel((types) => api.listModels({ types }), model);
    if (agent) yield* validateAgent(api.listAgents, agent);
    return client;
  });
