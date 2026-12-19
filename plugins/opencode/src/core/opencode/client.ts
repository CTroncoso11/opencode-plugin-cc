import type { CompanionClient, NativeClient } from "../../lib/opencode-server.ts";
import { makeApi, type OpenCodeApi } from "./api.ts";

const apis = new WeakMap<NativeClient, OpenCodeApi>();

/** The Effect calls of a native client; one set per client. */
export const apiFor = (native: NativeClient, directory: string | undefined): OpenCodeApi => {
  const known = apis.get(native);
  if (known) return known;
  const api = makeApi(native, { directory });
  apis.set(native, api);
  return api;
};

/** The Effect calls of a client the promise facade made. */
export const apiOf = (client: Pick<CompanionClient, "native" | "directory">): OpenCodeApi => apiFor(client.native, client.directory);
