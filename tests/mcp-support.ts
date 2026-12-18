// Typed helpers for the tests of the MCP server (dist/mcp-server.mjs) over stdio.

import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { isRecord, type JsonRecord } from "../plugins/opencode/src/lib/json.ts";
import { startMcpServer, type McpClient, type McpMessage } from "../scripts/mcp-client.mjs";
import { entryPoint } from "./helpers.mjs";

export interface ToolOutcome {
  readonly isError: boolean;
  readonly data: JsonRecord;
  readonly text: string;
}

export interface Mcp {
  readonly client: McpClient;
  readonly initialized: JsonRecord;
  readonly call: (name: string, args?: JsonRecord, timeoutMs?: number) => Promise<ToolOutcome>;
}

/** The result of a response; fails the test on a JSON-RPC error. */
export function resultOf(message: McpMessage): JsonRecord {
  assert.equal(message.error, undefined, JSON.stringify(message.error));
  assert.ok(isRecord(message.result), "no result");
  return message.result;
}

/** A tool call's structured content and text. */
export function toolOutcome(message: McpMessage): ToolOutcome {
  const result = resultOf(message);
  const content = Array.isArray(result["content"]) ? result["content"] : [];
  const first: unknown = content[0];
  const text = isRecord(first) && typeof first["text"] === "string" ? first["text"] : "";
  const data = isRecord(result["structuredContent"]) ? result["structuredContent"] : {};
  return { isError: result["isError"] === true, data, text };
}

/** Start the bundled MCP server with this process's environment (plus `env`), initialize it, and stop it after the test. */
export async function startMcp(t: TestContext, { cwd, env = {} }: { readonly cwd?: string; readonly env?: Readonly<Record<string, string>> } = {}): Promise<Mcp> {
  const client = startMcpServer(process.execPath, [entryPoint("mcp-server.mjs")], { ...(cwd ? { cwd } : {}), env: { ...process.env, ...env } });
  t.after(() => client.close());
  const initialized = resultOf(await client.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } }));
  client.notify("notifications/initialized");
  return {
    client,
    initialized,
    call: async (name, args = {}, timeoutMs) => toolOutcome(await client.request("tools/call", { name, arguments: args }, timeoutMs)),
  };
}
