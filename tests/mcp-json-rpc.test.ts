import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { isRecord, type JsonRecord } from "../plugins/opencode/src/lib/json.ts";
import { PROTOCOL_VERSIONS, serveStdio, type CallContext, type ToolResult, type ToolServer } from "../plugins/opencode/src/mcp/json-rpc.ts";
import { field, waitFor } from "./support.ts";

const ECHO: ToolResult = { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } };

interface Harness {
  readonly send: (message: unknown) => void;
  readonly messages: JsonRecord[];
  /** The message with this id, once it arrives. */
  readonly response: (id: number) => Promise<JsonRecord>;
  readonly close: () => Promise<void>;
}

/** A server on an in-memory stdin; `messages` collects every line it writes. */
function harness(callTool: ToolServer["callTool"], progressIntervalMs?: number): Harness {
  const input = new PassThrough();
  const messages: JsonRecord[] = [];
  const done = serveStdio({
    name: "test",
    version: "1.2.3",
    instructions: "Use the tools.",
    listTools: () => Promise.resolve([{ name: "echo", description: "Echo", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }]),
    callTool,
  }, {
    input,
    write: (line) => {
      assert.ok(line.endsWith("\n") && !line.slice(0, -1).includes("\n"), "one message per line");
      const parsed: unknown = JSON.parse(line);
      assert.ok(isRecord(parsed));
      messages.push(parsed);
    },
    ...(progressIntervalMs === undefined ? {} : { progressIntervalMs }),
  });
  return {
    send: (message) => input.write(`${typeof message === "string" ? message : JSON.stringify(message)}\n`),
    messages,
    response: async (id) => {
      await waitFor(`response ${id}`, () => messages.some((message) => message["id"] === id));
      const found = messages.find((message) => message["id"] === id);
      assert.ok(found);
      return found;
    },
    close: () => {
      input.end();
      return done;
    },
  };
}

const request = (id: number, method: string, params: JsonRecord = {}) => ({ jsonrpc: "2.0", id, method, params });

const echo: ToolServer["callTool"] = (name) => Promise.resolve(name === "echo" ? ECHO : null);

describe("MCP JSON-RPC over stdio", () => {
  it("negotiates the protocol version and answers initialize, ping and tools/list", async () => {
    const server = harness(echo);
    server.send(request(1, "initialize", { protocolVersion: "2025-06-18" }));
    server.send(request(2, "initialize", { protocolVersion: "1999-01-01" }));
    server.send(request(3, "ping"));
    server.send(request(4, "tools/list"));
    assert.deepEqual(await server.response(1), {
      jsonrpc: "2.0", id: 1,
      result: { protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "test", version: "1.2.3" }, instructions: "Use the tools." },
    });
    assert.equal(field(await server.response(2), "result", "protocolVersion"), PROTOCOL_VERSIONS[0]);
    assert.deepEqual((await server.response(3))["result"], {});
    assert.match(JSON.stringify(await server.response(4)), /"name":"echo"/);
    await server.close();
  });

  it("answers bad messages with JSON-RPC errors and ignores responses and unknown notifications", async () => {
    const server = harness(echo);
    server.send("{not json");
    server.send({ id: 5, method: "ping" });
    server.send(request(6, "resources/list"));
    server.send(request(7, "tools/call", { name: "missing" }));
    server.send(request(8, "tools/call", {}));
    server.send({ jsonrpc: "2.0", id: 99, result: {} });
    server.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    server.send(request(9, "tools/call", { name: "echo" }));
    const codeOf = async (id: number) => JSON.stringify((await server.response(id))["error"]);
    assert.match(await codeOf(5), /"code":-32600/);
    assert.match(await codeOf(6), /"code":-32601,"message":"Method not found: resources\/list"/);
    assert.match(await codeOf(7), /"code":-32602,"message":"Unknown tool: missing"/);
    assert.match(await codeOf(8), /"code":-32602/);
    assert.deepEqual((await server.response(9))["result"], ECHO);
    assert.ok(server.messages.some((message) => message["id"] === null && JSON.stringify(message["error"]).includes("-32700")));
    assert.ok(!server.messages.some((message) => message["id"] === 99));
    await server.close();
  });

  it("aborts a call the client cancels and sends no response for it", async () => {
    let aborted = false;
    const server = harness((_name, _args, { signal }: CallContext) => new Promise((resolve) => {
      signal.addEventListener("abort", () => {
        aborted = true;
        resolve(ECHO);
      });
    }));
    server.send(request(1, "tools/call", { name: "block" }));
    server.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
    await waitFor("the abort", () => aborted);
    server.send(request(2, "ping"));
    await server.response(2);
    assert.ok(!server.messages.some((message) => message["id"] === 1));
    await server.close();
  });

  it("reports progress while a call with a progress token runs", async () => {
    let finish: () => void = () => undefined;
    const server = harness(() => new Promise((resolve) => {
      finish = () => resolve(ECHO);
    }), 20);
    server.send(request(1, "tools/call", { name: "slow", _meta: { progressToken: "tok" } }));
    await waitFor("two progress notifications", () => server.messages.filter((message) => message["method"] === "notifications/progress").length >= 2);
    finish();
    await server.response(1);
    const progress = server.messages.filter((message) => message["method"] === "notifications/progress").map((message) => message["params"]);
    assert.deepEqual(progress.slice(0, 2), [{ progressToken: "tok", progress: 1, message: "running" }, { progressToken: "tok", progress: 2, message: "running" }]);
    await server.close();
  });

  it("aborts the running calls and the shutdown signal when stdin closes", async () => {
    const signals: CallContext[] = [];
    const server = harness((_name, _args, context) => {
      signals.push(context);
      return new Promise(() => undefined);
    });
    server.send(request(1, "tools/call", { name: "block" }));
    await waitFor("the call", () => signals.length === 1);
    await server.close();
    assert.deepEqual(signals.map((context) => [context.signal.aborted, context.shutdown.aborted]), [[true, true]]);
  });
});
