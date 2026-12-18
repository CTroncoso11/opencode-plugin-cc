// HTTP calls to provider APIs (batch, billing). The only place that uses fetch.

import { Context, Data, Effect, Layer } from "effect";
import { messageOf } from "../errors.ts";
import type { HttpRequest, HttpResponse } from "../domain/http.ts";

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
