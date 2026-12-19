import type net from "node:net";
import { toPromise } from "../../plugins/opencode/src/core/promise.ts";
import * as warm from "../../plugins/opencode/src/core/warm-client.ts";
import { warmSocketPath, type WarmReply } from "../../plugins/opencode/src/lib/warm-client.ts";

export const connectWarm = (socket: string, timeoutMs = warm.CONNECT_TIMEOUT_MS): Promise<net.Socket | null> => toPromise(warm.openWarm(socket, timeoutMs));
export const exchange = (client: net.Socket, message: unknown, timeoutMs = warm.REPLY_TIMEOUT_MS): Promise<WarmReply> =>
  toPromise(warm.exchange(client, message, timeoutMs));
export const readStdinJson = (stdin: NodeJS.ReadStream = process.stdin): Promise<unknown> => toPromise(warm.readStdinJson(stdin));
export const pingWarm = (socket = warmSocketPath()): Promise<{ readonly version: string; readonly pid: number } | null> => toPromise(warm.pingWarm(socket));
export const stopWarm = (socket = warmSocketPath()): Promise<boolean> => toPromise(warm.stopWarm(socket));
