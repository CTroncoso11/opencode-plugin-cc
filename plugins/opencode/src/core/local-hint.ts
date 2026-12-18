// Setup's note about a local model server (the $0 tier of model routing).

import { Console, Effect } from "effect";
import { LocalServers } from "./services/LocalServers.ts";
import { Settings } from "./services/Settings.ts";

/** Print how to use a detected local server; silent when none answers or one is already configured. */
export const printLocalServerHint = (workspace: string) =>
  Effect.gen(function* () {
    const { routing } = yield* (yield* Settings).get(workspace);
    if (routing.localModel) return;
    const [server] = yield* (yield* LocalServers).detect();
    if (!server) return;
    yield* Console.log([
      "",
      `- **Local Model Server**: ${server.name} at ${server.baseUrl} (${server.models.length} model${server.models.length === 1 ? "" : "s"})`,
      "- **Local Tier**: run `route local --configure` to use it for trivial tasks at $0",
    ].join("\n"));
  });
