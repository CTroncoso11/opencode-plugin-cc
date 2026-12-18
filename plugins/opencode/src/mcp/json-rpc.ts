// A Model Context Protocol server for tools over stdio: newline-delimited
// JSON-RPC 2.0 with initialize, ping, tools/list, tools/call, and the
// cancelled and progress notifications. Hand-written instead of the official
// SDK: docs/build.md (MCP server) has the measurements.

import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { isRecord, type JsonRecord } from "../lib/json.ts";

/** Newest first; a client that asks for another version gets the newest. */
export const PROTOCOL_VERSIONS: ReadonlyArray<string> = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

export interface ToolAnnotations {
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonRecord;
  readonly annotations: ToolAnnotations;
}

export interface ToolResult {
  readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
  readonly structuredContent: JsonRecord;
  readonly isError?: boolean;
}

export interface CallContext {
  /** Aborted when the client cancels the call or the server stops. */
  readonly signal: AbortSignal;
  /** Aborted when the server stops: work that outlives its call ends then. */
  readonly shutdown: AbortSignal;
}

export interface ToolServer {
  readonly name: string;
  readonly version: string;
  readonly instructions: string;
  readonly listTools: () => Promise<ReadonlyArray<ToolDefinition>>;
  /** Null for a tool the server does not have. */
  readonly callTool: (name: string, args: unknown, context: CallContext) => Promise<ToolResult | null>;
}

export interface StdioOptions {
  readonly input: Readable;
  /** Writes one protocol message line. */
  readonly write: (line: string) => void;
  /** How often a call that carries a progress token reports that it still runs. */
  readonly progressIntervalMs?: number;
}

type RequestId = string | number;

const ERROR = { parse: -32700, invalidRequest: -32600, methodNotFound: -32601, invalidParams: -32602, internal: -32603 } as const;
const PROGRESS_INTERVAL_MS = 15_000;

const isRequestId = (value: unknown): value is RequestId => typeof value === "string" || typeof value === "number";

const negotiate = (requested: unknown): string =>
  typeof requested === "string" && PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0] ?? "";

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Serve `server` on the input stream until it closes; then every call still running is aborted. */
export function serveStdio(server: ToolServer, options: StdioOptions): Promise<void> {
  const calls = new Map<RequestId, AbortController>();
  const shutdown = new AbortController();
  const send = (message: JsonRecord): void => options.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const reply = (id: RequestId, result: unknown): void => send({ id, result });
  const fail = (id: RequestId | null, code: number, message: string): void => send({ id, error: { code, message } });

  /** Report progress every interval while a call that asked for it runs; the function that stops it. */
  function heartbeat(params: JsonRecord): () => void {
    const meta = params["_meta"];
    const token = isRecord(meta) ? meta["progressToken"] : undefined;
    if (!isRequestId(token)) return () => undefined;
    let progress = 0;
    const timer = setInterval(() => {
      progress += 1;
      send({ method: "notifications/progress", params: { progressToken: token, progress, message: "running" } });
    }, options.progressIntervalMs ?? PROGRESS_INTERVAL_MS);
    return () => clearInterval(timer);
  }

  async function callTool(id: RequestId, params: JsonRecord): Promise<void> {
    const name = params["name"];
    if (typeof name !== "string") return fail(id, ERROR.invalidParams, "tools/call needs the tool name in params.name.");
    const controller = new AbortController();
    calls.set(id, controller);
    const stop = heartbeat(params);
    try {
      const signal = AbortSignal.any([controller.signal, shutdown.signal]);
      const result = await server.callTool(name, params["arguments"] ?? {}, { signal, shutdown: shutdown.signal });
      if (signal.aborted) return;
      if (result) reply(id, result);
      else fail(id, ERROR.invalidParams, `Unknown tool: ${name}`);
    } finally {
      stop();
      calls.delete(id);
    }
  }

  async function request(id: RequestId, method: string, params: JsonRecord): Promise<void> {
    switch (method) {
      case "initialize":
        return reply(id, {
          protocolVersion: negotiate(params["protocolVersion"]),
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: server.name, version: server.version },
          instructions: server.instructions,
        });
      case "ping":
        return reply(id, {});
      case "tools/list":
        return reply(id, { tools: await server.listTools() });
      case "tools/call":
        return callTool(id, params);
      default:
        return fail(id, ERROR.methodNotFound, `Method not found: ${method}`);
    }
  }

  function notification(method: string, params: JsonRecord): void {
    const requestId = params["requestId"];
    if (method === "notifications/cancelled" && isRequestId(requestId)) calls.get(requestId)?.abort();
  }

  function handle(line: string): void {
    if (!line.trim()) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return fail(null, ERROR.parse, "Parse error: a message must be one line of JSON.");
    }
    const id = isRecord(message) ? message["id"] : undefined;
    if (!isRecord(message) || message["jsonrpc"] !== "2.0" || (id !== undefined && !isRequestId(id))) {
      return fail(isRequestId(id) ? id : null, ERROR.invalidRequest, "Invalid request: expected a JSON-RPC 2.0 object.");
    }
    const method = message["method"];
    // A message without a method is a response; this server sends no requests.
    if (typeof method !== "string") return;
    const params = isRecord(message["params"]) ? message["params"] : {};
    if (id === undefined) return notification(method, params);
    request(id, method, params).catch((error: unknown) => fail(id, ERROR.internal, describe(error)));
  }

  const lines = createInterface({ input: options.input, crlfDelay: Infinity });
  lines.on("line", handle);
  return new Promise((resolve) => {
    lines.once("close", () => {
      shutdown.abort();
      resolve();
    });
  });
}
