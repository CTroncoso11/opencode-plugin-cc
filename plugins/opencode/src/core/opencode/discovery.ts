// Finding, starting and connecting to the OpenCode V2 service.

import { Service } from "@opencode/client/service";
import { Effect } from "effect";
import {
  createClient, endpointHeaders, explicitEndpoint, isV2, type ConnectedClient, type ConnectOptions, type Endpoint,
} from "../../lib/opencode-server.ts";
import { opencodeServiceCommand } from "../../lib/process.ts";
import { OpenCodeError } from "../errors.ts";
import { apiOf } from "./client.ts";
import { toOpenCodeError } from "./request.ts";

/** The server registered for this user (or named by the environment), if one answers and is compatible. */
export const discoverServer: Effect.Effect<Endpoint | undefined, OpenCodeError> = Effect.suspend(() => {
  const explicit = explicitEndpoint();
  return explicit ? Effect.succeed(explicit) : Effect.tryPromise({ try: () => Service.discover({ version: isV2 }), catch: toOpenCodeError });
});

const healthOf = (endpoint: Endpoint) => apiOf(createClient(endpoint.url, { headers: endpointHeaders(endpoint) })).health;

/**
 * The version of the OpenCode server, whatever its major release, so a
 * server the plugin cannot use can still be reported. `anyVersion: false`
 * finds only V2 servers. Null when no server answers.
 */
export const serverVersion = ({ anyVersion = true }: { readonly anyVersion?: boolean } = {}): Effect.Effect<string | null> =>
  Effect.gen(function* () {
    const endpoint = explicitEndpoint()
      ?? (yield* Effect.tryPromise({ try: () => Service.discover({ version: anyVersion ? () => true : isV2 }), catch: toOpenCodeError }));
    if (!endpoint) return null;
    return (yield* healthOf(endpoint)).version ?? null;
  }).pipe(Effect.catch(() => Effect.succeed(null)));

export const isServerRunning: Effect.Effect<boolean> = Effect.map(serverVersion({ anyVersion: false }), (version) => !!version && isV2(version));

/** The V2 service, started when none runs. */
export const ensureServer: Effect.Effect<Endpoint, OpenCodeError> = Effect.gen(function* () {
  const command = opencodeServiceCommand();
  const endpoint = explicitEndpoint()
    ?? (yield* Effect.tryPromise({ try: () => Service.ensure({ version: isV2, ...(command ? { command } : {}) }), catch: toOpenCodeError }));
  const info = yield* healthOf(endpoint);
  if (!isV2(info.version)) {
    return yield* new OpenCodeError({ message: `OpenCode V2 is required (server reports ${info.version ?? "no version"}).` });
  }
  return endpoint;
});

/** A client of the V2 service for a folder; `start: false` only uses a running service. */
export const connect = (opts: ConnectOptions = {}): Effect.Effect<ConnectedClient, OpenCodeError> =>
  Effect.gen(function* () {
    const endpoint = opts.start === false ? yield* discoverServer : yield* ensureServer;
    if (!endpoint) return yield* new OpenCodeError({ message: "OpenCode V2 service is not running. Start OpenCode or run opencode service start." });
    const client = createClient(endpoint.url, { directory: opts.cwd, headers: endpointHeaders(endpoint) });
    return { ...client, serverInfo: { url: endpoint.url } };
  });
