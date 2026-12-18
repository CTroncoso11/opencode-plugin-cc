import { Context, Duration, Effect, Layer } from "effect";
import type { HttpRequest } from "../domain/remote-notify.ts";
import { CommandFailedError } from "../errors.ts";

const TIMEOUT = Duration.seconds(10);

/**
 * Plain HTTP calls. Failures never carry the URL: webhook URLs are
 * secrets, so a message names only the status or the kind of failure.
 */
export class Http extends Context.Service<Http, {
  readonly post: (request: HttpRequest) => Effect.Effect<void, CommandFailedError>;
  readonly getText: (url: string) => Effect.Effect<string, CommandFailedError>;
}>()("opencode/Http") {}

const call = (url: string, init: RequestInit) =>
  Effect.tryPromise({
    try: (signal) => fetch(url, { ...init, signal }),
    catch: () => new CommandFailedError({ message: "the request could not be sent" }),
  }).pipe(
    Effect.timeoutOrElse({
      duration: TIMEOUT,
      orElse: () => Effect.fail(new CommandFailedError({ message: "the request timed out" })),
    }),
    Effect.filterOrFail(
      (response) => response.ok,
      (response) => new CommandFailedError({ message: `the server answered ${response.status}` }),
    ),
  );

export const HttpLive = Layer.succeed(Http, {
  post: ({ url, headers, body }) => call(url, { method: "POST", headers, body }).pipe(Effect.asVoid),
  getText: (url) =>
    call(url, { headers: { accept: "application/json" } }).pipe(
      Effect.flatMap((response) =>
        Effect.tryPromise({ try: () => response.text(), catch: () => new CommandFailedError({ message: "the answer could not be read" }) })),
    ),
});
