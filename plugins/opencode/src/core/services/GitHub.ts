import { Context, Effect, Layer, Option, Schema } from "effect";
import { messageOf, NotFoundError, UsageError, commandFailed, type CompanionFailure } from "../errors.ts";
import { parseRemote, parseRepoName, type RepoRef } from "../domain/github.ts";
import { Process } from "./Process.ts";

export type HttpMethod = "GET" | "POST";

const DEFAULT_API = "https://api.github.com";
const API_VERSION = "2022-11-28";

/**
 * The GitHub REST API. The `gh` CLI carries the call when it is installed and
 * GITHUB_API_URL is not set; otherwise the call goes straight to the API with
 * the token of GH_TOKEN or GITHUB_TOKEN (read from the environment, never
 * stored or printed).
 */
export class GitHub extends Context.Service<GitHub, {
  readonly request: (method: HttpMethod, path: string, body?: unknown) => Effect.Effect<unknown, CompanionFailure>;
  /** The repository: `--repo owner/name`, else the `origin` remote of the workspace. */
  readonly repository: (workspace: string, name?: string) => Effect.Effect<RepoRef, CompanionFailure>;
}>()("opencode/GitHub") {}

export interface GitHubDeps {
  readonly process: Context.Service.Shape<typeof Process>;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fetch: typeof globalThis.fetch;
}

const NOT_FOUND = /\b404\b|not found/i;

const failure = (status: number | string, text: string): CompanionFailure => {
  const message = `GitHub request failed (${status}): ${text.trim().split("\n")[0] ?? ""}`;
  return NOT_FOUND.test(String(status)) || NOT_FOUND.test(text) ? new NotFoundError({ message }) : commandFailed(message);
};

const parseJson = (text: string): Effect.Effect<unknown, CompanionFailure> =>
  text.trim() === ""
    ? Effect.succeed(null)
    : Effect.try({ try: (): unknown => JSON.parse(text), catch: commandFailed });

export function makeGitHub({ process: processes, env, fetch }: GitHubDeps): Context.Service.Shape<typeof GitHub> {
  const token = env["GH_TOKEN"] ?? env["GITHUB_TOKEN"];
  const api = (env["GITHUB_API_URL"] ?? DEFAULT_API).replace(/\/+$/, "");

  const viaGh = (method: HttpMethod, path: string, body: unknown) =>
    Effect.gen(function* () {
      const args = ["api", "-X", method, path, ...(body === undefined ? [] : ["--input", "-"])];
      const result = yield* processes.run("gh", args, body === undefined ? {} : { input: JSON.stringify(body) });
      if (result.exitCode !== 0) return yield* failure(result.stderr.match(/HTTP (\d+)/)?.[1] ?? result.exitCode, result.stderr || result.stdout);
      return yield* parseJson(result.stdout);
    });

  const viaRest = (method: HttpMethod, path: string, body: unknown) =>
    Effect.gen(function* () {
      if (!token) return yield* new UsageError({ message: "GitHub needs the gh CLI, or a token in GH_TOKEN or GITHUB_TOKEN." });
      const response = yield* Effect.tryPromise({
        try: () => fetch(`${api}${path}`, {
          method,
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${token}`,
            "X-GitHub-Api-Version": API_VERSION,
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        catch: (cause) => commandFailed(`GitHub is not reachable: ${messageOf(cause)}`),
      });
      const text = yield* Effect.tryPromise({ try: () => response.text(), catch: commandFailed });
      if (!response.ok) return yield* failure(response.status, text);
      return yield* parseJson(text);
    });

  const useGh = Effect.gen(function* () {
    if (env["GITHUB_API_URL"] !== undefined) return false;
    return Option.isSome(yield* processes.which("gh"));
  });

  return {
    request: (method, path, body) => Effect.flatMap(useGh, (gh) => (gh ? viaGh : viaRest)(method, path, body)),
    repository: (workspace, name) =>
      Effect.gen(function* () {
        if (name !== undefined) {
          return yield* Option.match(parseRepoName(name), {
            onNone: () => Effect.fail(new UsageError({ message: `--repo needs owner/name, not "${name}".` })),
            onSome: Effect.succeed,
          });
        }
        const remote = yield* processes.run("git", ["-C", workspace, "remote", "get-url", "origin"]);
        const parsed = remote.exitCode === 0 ? parseRemote(remote.stdout) : Option.none<RepoRef>();
        return yield* Option.match(parsed, {
          onNone: () => Effect.fail(new UsageError({ message: "No GitHub repository: the origin remote is missing or not a URL. Pass --repo owner/name." })),
          onSome: Effect.succeed,
        });
      }),
  };
}

/** Call the API and decode the answer with a Schema. */
export const requestJson = <A, I>(schema: Schema.Codec<A, I>, method: HttpMethod, path: string, body?: unknown): Effect.Effect<A, CompanionFailure, GitHub> =>
  Effect.gen(function* () {
    const raw = yield* (yield* GitHub).request(method, path, body);
    return yield* Schema.decodeUnknownEffect(schema)(raw).pipe(Effect.mapError((error) => commandFailed(`Unexpected GitHub answer for ${path}: ${error.message}`)));
  });

export const getJson = <A, I>(schema: Schema.Codec<A, I>, path: string): Effect.Effect<A, CompanionFailure, GitHub> =>
  requestJson(schema, "GET", path);

export const GitHubLive = Layer.effect(GitHub, Effect.gen(function* () {
  return makeGitHub({ process: yield* Process, env: process.env, fetch: globalThis.fetch });
}));
