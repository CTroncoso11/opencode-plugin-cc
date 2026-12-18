// HTTP calls to provider APIs (batch, billing), webhooks and the release manifest. The only place that uses fetch.

import { Context, Data, Duration, Effect, Layer } from "effect";
import { CommandFailedError, messageOf } from "../errors.ts";
import { isOk, type HttpRequest, type HttpResponse } from "../domain/http.ts";
import type { HttpRequest as PostRequest } from "../domain/remote-notify.ts";

export class HttpError extends Data.TaggedError("HttpError")<{ readonly message: string; readonly cause?: unknown }> {}

export const HTTP_TIMEOUT = "60 seconds";

export class Http extends Context.Service<Http, {
  /** The answer of the server, whatever its status; a call that cannot be made or times out fails. */
  readonly send: (request: HttpRequest) => Effect.Effect<HttpResponse, HttpError>;
}>()("opencode/Http") {}

export const HttpLive = Layer.succeed(Http, {
  send: (request) =>
    Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(request.url, {
          method: request.method, headers: { ...request.headers }, ...(request.body === undefined ? {} : { body: request.body }), signal,
        });
        return { status: response.status, text: await response.text() } satisfies HttpResponse;
      },
      catch: (cause) => new HttpError({ message: `${request.method} ${new URL(request.url).host} failed: ${messageOf(cause)}`, cause }),
    }).pipe(Effect.timeoutOrElse({
      duration: HTTP_TIMEOUT,
      orElse: () => Effect.fail(new HttpError({ message: `${request.method} ${new URL(request.url).host} timed out.` })),
    })),
});

const SHORT_TIMEOUT = Duration.seconds(10);

/**
 * A call whose failures never carry the URL: webhook URLs are secrets, so a
 * message names only the status or the kind of failure.
 */
const quiet = (request: HttpRequest): Effect.Effect<HttpResponse, CommandFailedError, Http> =>
  Effect.gen(function* () {
    return yield* (yield* Http).send(request);
  }).pipe(
    Effect.mapError(() => new CommandFailedError({ message: "the request could not be sent" })),
    Effect.timeoutOrElse({
      duration: SHORT_TIMEOUT,
      orElse: () => Effect.fail(new CommandFailedError({ message: "the request timed out" })),
    }),
    Effect.filterOrFail(isOk, (response) => new CommandFailedError({ message: `the server answered ${response.status}` })),
  );

export const post = (request: PostRequest): Effect.Effect<void, CommandFailedError, Http> =>
  quiet({ method: "POST", ...request }).pipe(Effect.asVoid);

export const getText = (url: string): Effect.Effect<string, CommandFailedError, Http> =>
  quiet({ method: "GET", url, headers: { accept: "application/json" } }).pipe(Effect.map((response) => response.text));
