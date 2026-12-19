// Codegraph in task runs (option A): only a repository the user indexed with
// `codegraph init` is used; the companion never indexes. The session gets the
// codegraph tools (the server's own MCP server, else the companion's client
// MCP tools), a prompt that names files or symbols gets a short
// `codegraph explore` map first, and a run that edited files syncs the index.

import { OpenCode as OpenCodeClient } from "@opencode/client";
import { connectClientMcp, type ClientMcpTool, type ClientMcpToolResult } from "@opencode/client/mcp";
import { Effect, Exit, Layer, Option, Scope } from "effect";
import { capabilityGap } from "../lib/capabilities.ts";
import { endpointHeaders } from "../lib/opencode-server.ts";
import "./codegraph-advice.ts";
import { codegraphMap, codeMentions, type CodegraphMode, type CodegraphRecord } from "./domain/prompt-pack.ts";
import { discoverServer, serverVersion } from "./opencode/discovery.ts";
import { request, within } from "./opencode/request.ts";
import { Codegraph, CodegraphLive, CODEGRAPH_LOOKUPS, type CodegraphLookup } from "./services/Codegraph.ts";
import { Settings, SettingsLive } from "./services/Settings.ts";

export const CODEGRAPH_MCP_NAME = "codegraph";
const LIST_TIMEOUT_MS = 5_000;

export interface CodegraphRun {
  readonly record: CodegraphRecord;
  /** The map put before the prompt; empty without one. */
  readonly prefix: string;
}

const NONE: CodegraphRun = { record: { mode: "none", mapped: false, queries: 0, synced: false }, prefix: "" };

/** The folder whose `.codegraph/` index serves a run: its own, else the workspace's (a job worktree has no index). */
const indexFolder = (directory: string, workspace: string) =>
  Effect.gen(function* () {
    const codegraph = yield* Codegraph;
    const own = yield* codegraph.status(directory);
    if (Option.isNone(own.cli)) return Option.none<string>();
    if (own.indexed) return Option.some(directory);
    if (directory === workspace) return Option.none<string>();
    return (yield* codegraph.status(workspace)).indexed ? Option.some(workspace) : Option.none<string>();
  });

/** Whether the server already has an MCP server for codegraph in this folder. */
const serverHasCodegraph = (directory: string) =>
  Effect.gen(function* () {
    const endpoint = yield* discoverServer;
    if (!endpoint) return false;
    const client = OpenCodeClient.make({ baseUrl: endpoint.url, headers: endpointHeaders(endpoint) });
    const listed = yield* request((signal) => client.mcp.list({ location: { directory } }, { signal })).pipe(within(LIST_TIMEOUT_MS));
    return listed.data.some((server) => server.name.toLowerCase().includes(CODEGRAPH_MCP_NAME));
  }).pipe(Effect.orElseSucceed(() => false));

const toolResult = (output: Option.Option<string>, what: string): ClientMcpToolResult =>
  Option.match(output, {
    onNone: () => ({ content: [{ type: "text", text: `codegraph ${what} found nothing.` }], isError: true }),
    onSome: (text) => ({ content: [{ type: "text", text }] }),
  });

const stringArg = (args: Readonly<Record<string, unknown>>, key: string): string => {
  const value = args[key];
  return typeof value === "string" ? value : "";
};

const LOOKUP_HELP: Readonly<Record<CodegraphLookup, string>> = {
  node: "One symbol's source and its callers and callees, or a file with line numbers and dependents.",
  callers: "Every function or method that calls a symbol.",
  callees: "Every function or method a symbol calls.",
  impact: "The code affected by changing a symbol.",
};

/** The codegraph tools the companion serves to the session over client MCP. */
export const codegraphTools = (index: string) =>
  Effect.gen(function* () {
    const codegraph = yield* Codegraph;
    const context = yield* Effect.context<never>();
    const run = Effect.runPromiseWith(context);
    const explore: ClientMcpTool = {
      name: "explore",
      description: "Explore an area of the code: the relevant symbols' source and the call paths between them, in one call. Use it before reading or grepping files.",
      inputSchema: { type: "object", properties: { query: { type: "string", description: "Symbol names, file names or a question." } }, required: ["query"] },
      handler: async (args) => toolResult(await run(codegraph.explore(index, stringArg(args, "query"))), "explore"),
    };
    const lookups = CODEGRAPH_LOOKUPS.map((command): ClientMcpTool => ({
      name: command,
      description: LOOKUP_HELP[command],
      inputSchema: { type: "object", properties: { name: { type: "string", description: "A symbol or file name." } }, required: ["name"] },
      handler: async (args) => toolResult(await run(codegraph.lookup(index, command, stringArg(args, "name"))), command),
    }));
    return [explore, ...lookups];
  });

/** Serve the codegraph tools to the server while the scope is open; false when the server cannot be reached or is too old for client MCP. */
const serveTools = (index: string, directory: string) =>
  Effect.gen(function* () {
    const endpoint = yield* discoverServer.pipe(Effect.orElseSucceed(() => undefined));
    if (!endpoint || capabilityGap("clientMcp", yield* serverVersion()) !== null) return false;
    const tools = yield* codegraphTools(index);
    yield* Effect.acquireRelease(
      Effect.sync(() => connectClientMcp({ url: endpoint.url, name: CODEGRAPH_MCP_NAME, directory, headers: endpointHeaders(endpoint), tools })),
      (connection) => Effect.promise(() => connection.close().catch(() => undefined)),
    );
    return true;
  });

export interface PrepareInput {
  readonly workspace: string;
  readonly directory: string;
  readonly prompt: string;
}

/** Codegraph for one run: the mode the session gets its tools by, and the map for the prompt. The scope keeps the tools served. */
export const prepareCodegraph = ({ workspace, directory, prompt }: PrepareInput): Effect.Effect<CodegraphRun, never, Codegraph | Settings | Scope.Scope> =>
  Effect.gen(function* () {
    if (!(yield* (yield* Settings).get(workspace)).codegraph.enabled) return NONE;
    const index = yield* indexFolder(directory, workspace);
    if (Option.isNone(index)) return NONE;
    const mentions = codeMentions(prompt);
    const map = mentions.length > 0 ? yield* (yield* Codegraph).explore(index.value, mentions.join(" ")) : Option.none<string>();
    const mode: CodegraphMode = (yield* serverHasCodegraph(directory))
      ? "server"
      : (yield* serveTools(index.value, directory)) ? "client" : "none";
    return {
      record: { mode, mapped: Option.isSome(map), queries: 0, synced: false },
      prefix: Option.match(map, { onNone: () => "", onSome: (output) => codegraphMap(mentions, output) }),
    };
  });

/** Sync the workspace index after a run edited files in the workspace itself; a worktree's edits reach it on apply. */
export const syncAfterEdits = (workspace: string, directory: string, changedFiles: number) =>
  Effect.gen(function* () {
    if (changedFiles === 0 || directory !== workspace) return false;
    if (!(yield* (yield* Settings).get(workspace)).codegraph.enabled) return false;
    const codegraph = yield* Codegraph;
    const status = yield* codegraph.status(workspace);
    return Option.isSome(status.cli) && status.indexed ? yield* codegraph.sync(workspace) : false;
  });

const layer = Layer.mergeAll(CodegraphLive, SettingsLive);

export interface OpenCodegraph {
  readonly run: CodegraphRun;
  /** Stop serving the tools. */
  readonly close: () => Promise<void>;
}

/** prepareCodegraph for the promise-based job hooks: the tools stay served until `close`. */
export const openCodegraph = (input: PrepareInput): Promise<OpenCodegraph> =>
  Effect.runPromise(Effect.gen(function* () {
    const scope = yield* Scope.make();
    const run = yield* prepareCodegraph(input).pipe(
      Scope.provide(scope),
      Effect.provide(layer),
      Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
    );
    return { run, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
  }));

/** syncAfterEdits for the promise-based job hooks. */
export const syncAfterEditsPromise = (workspace: string, directory: string, changedFiles: number): Promise<boolean> =>
  Effect.runPromise(syncAfterEdits(workspace, directory, changedFiles).pipe(Effect.provide(layer)));
