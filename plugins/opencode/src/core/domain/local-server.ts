// A local OpenAI-compatible server (llama.cpp, Ollama, LM Studio) as the
// cheapest model tier: what to probe, how to read its models, and the
// OpenCode provider block that connects it. Pure.

import { Schema } from "effect";

export interface LocalCandidate {
  readonly name: string;
  readonly baseUrl: string;
}

export const LOCAL_CANDIDATES: ReadonlyArray<LocalCandidate> = [
  { name: "llama.cpp", baseUrl: "http://127.0.0.1:8080/v1" },
  { name: "Ollama", baseUrl: "http://127.0.0.1:11434/v1" },
  { name: "LM Studio", baseUrl: "http://127.0.0.1:1234/v1" },
];

export const LOCAL_PROBE_TIMEOUT_MS = 800;

/** The answer of GET /v1/models. */
export const ModelList = Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) });

export interface LocalServer {
  readonly name: string;
  readonly baseUrl: string;
  readonly models: ReadonlyArray<string>;
}

export const localProviderId = (name: string): string => `local-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`;

/** The model reference of the routing setting: "<provider>/<model>". */
export const localModelRef = (server: LocalServer, model: string): string => `${localProviderId(server.name)}/${model}`;

export interface ProviderBlock {
  readonly npm: string;
  readonly name: string;
  readonly options: { readonly baseURL: string };
  readonly models: Readonly<Record<string, { readonly name: string }>>;
}

/** The `provider` entry of opencode.json for a server. */
export function providerBlock(server: LocalServer): ProviderBlock {
  return {
    npm: "@ai-sdk/openai-compatible",
    name: `${server.name} (local)`,
    options: { baseURL: server.baseUrl },
    models: Object.fromEntries(server.models.map((id) => [id, { name: id }])),
  };
}
