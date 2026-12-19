import { Effect, Stream } from "effect";
import type { SubscribeInput } from "../../lib/opencode-server.ts";
import type { OpenCodeError } from "../errors.ts";
import { toOpenCodeError } from "./request.ts";

/** A server event as the stream yields it; decode its fields with Schema. */
export interface ServerEvent {
  readonly type: string;
}

export type EventType = NonNullable<NonNullable<SubscribeInput>["types"]>[number];

/** The subscribe call of a client; a client without one has no event stream. */
export type Subscribe = (options: NonNullable<SubscribeInput>) => AsyncIterable<ServerEvent>;

/**
 * The server's events of these types. The connection closes when the stream
 * ends or is interrupted; an open one would keep the process alive.
 */
export const eventStream = (subscribe: Subscribe | undefined, types: ReadonlyArray<EventType>): Stream.Stream<ServerEvent, OpenCodeError> => {
  if (!subscribe) return Stream.empty;
  const connection = Effect.acquireRelease(Effect.sync(() => new AbortController()), (controller) => Effect.sync(() => controller.abort()));
  return Stream.unwrap(Effect.map(connection, (controller) =>
    Stream.fromAsyncIterable(subscribe({ types: [...types], signal: controller.signal }), toOpenCodeError)));
};
