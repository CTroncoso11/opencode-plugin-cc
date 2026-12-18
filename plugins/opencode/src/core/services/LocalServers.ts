// Finds a local OpenAI-compatible server (llama.cpp, Ollama, LM Studio) by
// asking each well-known address for its model list.

import { Context, Effect, Layer, Schema } from "effect";
import { LOCAL_CANDIDATES, LOCAL_PROBE_TIMEOUT_MS, ModelList, type LocalCandidate, type LocalServer } from "../domain/local-server.ts";

export class LocalServers extends Context.Service<LocalServers, {
  /** The servers that answer, in the order of the candidates; none answering is an empty list. */
  readonly detect: (candidates?: ReadonlyArray<LocalCandidate>) => Effect.Effect<ReadonlyArray<LocalServer>>;
}>()("opencode/LocalServers") {}

export type HttpGet = (url: string, signal: AbortSignal) => Promise<unknown>;

const decode = Schema.decodeUnknownEffect(ModelList);

const fetchJson: HttpGet = async (url, signal) => {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
};

/** A LocalServers on an HTTP reader; each probe is cut off after the timeout. */
export const makeLocalServers = (get: HttpGet, timeoutMs: number = LOCAL_PROBE_TIMEOUT_MS) => {
  const probe = (candidate: LocalCandidate): Effect.Effect<LocalServer | null> =>
    Effect.tryPromise((signal) => get(`${candidate.baseUrl}/models`, AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]))).pipe(
      Effect.flatMap(decode),
      Effect.map((list): LocalServer | null => ({ ...candidate, models: list.data.map((model) => model.id) })),
      Effect.catch(() => Effect.succeed(null)),
    );
  return LocalServers.of({
    detect: (candidates = LOCAL_CANDIDATES) =>
      Effect.forEach(candidates, probe, { concurrency: "unbounded" }).pipe(
        Effect.map((found) => found.filter((server): server is LocalServer => server !== null)),
      ),
  });
};

export const LocalServersLive = Layer.succeed(LocalServers, makeLocalServers(fetchJson));
