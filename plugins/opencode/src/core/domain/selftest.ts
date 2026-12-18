// What the selftest checks and how it reads the answers of the programs it runs.

import { Schema } from "effect";
import { oneLine } from "../../lib/errors.ts";

export type SelftestStatus = "PASS" | "FAIL" | "SKIP";

export interface SelftestCheck {
  readonly name: string;
  readonly status: SelftestStatus;
  readonly detail: string;
}

export const pass = (name: string, detail: string): SelftestCheck => ({ name, status: "PASS", detail });
export const fail = (name: string, detail: string): SelftestCheck => ({ name, status: "FAIL", detail: oneLine(detail) });
export const skip = (name: string, detail: string): SelftestCheck => ({ name, status: "SKIP", detail });

export const SELFTEST_JOB_NAME = "selftest";

/** The jobs the selftest task created: named for it and not there before it ran. */
export function selftestJobs<J extends { readonly id: string; readonly name?: unknown }>(before: ReadonlySet<string>, jobs: ReadonlyArray<J>): ReadonlyArray<J> {
  return jobs.filter((job) => job.name === SELFTEST_JOB_NAME && !before.has(job.id));
}

export const TASK_PROMPT = "Reply with the single word OK. Do not use any tool and do not change any file.";

/** The JSON-RPC requests sent to the MCP server, one per line. */
export const MCP_REQUESTS: string = [
  { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "opencode-selftest", version: "1.0.0" } } },
  { jsonrpc: "2.0", method: "notifications/initialized" },
  { jsonrpc: "2.0", id: 2, method: "tools/list" },
].map((request) => JSON.stringify(request)).join("\n").concat("\n");

export const HOOK_INPUTS = {
  lifecycle: (cwd: string) => JSON.stringify({ session_id: "selftest", cwd, hook_event_name: "SessionEnd" }),
  crossReview: (cwd: string) => JSON.stringify({
    session_id: "selftest", cwd, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "echo selftest" },
  }),
  stopGate: (cwd: string) => JSON.stringify({ session_id: "selftest", cwd, hook_event_name: "Stop", stop_hook_active: true }),
} as const;

const SetupStatus = Schema.Struct({
  installed: Schema.Boolean,
  serverRunning: Schema.Boolean,
  serverVersion: Schema.NullOr(Schema.String),
  providers: Schema.Array(Schema.String),
  providersError: Schema.NullOr(Schema.String),
});
const decodeSetup = Schema.decodeUnknownOption(Schema.fromJsonString(SetupStatus));

/** `setup --json` must show OpenCode installed, a server that answers and at least one provider. */
export function setupCheck(stdout: string): SelftestCheck {
  const decoded = decodeSetup(stdout);
  if (decoded._tag === "None") return fail("setup", "setup --json printed no status");
  const status = decoded.value;
  if (!status.installed) return fail("setup", "the opencode binary is not installed");
  if (!status.serverRunning) return fail("setup", "the OpenCode server does not answer");
  if (status.providers.length === 0) return fail("setup", status.providersError ?? "no provider is configured");
  return pass("setup", `server ${status.serverVersion ?? "unknown"}, ${status.providers.length} provider(s)`);
}

const RpcLine = Schema.Struct({
  id: Schema.optional(Schema.Number),
  result: Schema.optional(Schema.Struct({
    serverInfo: Schema.optional(Schema.Struct({ name: Schema.String })),
    tools: Schema.optional(Schema.Array(Schema.Struct({ name: Schema.String }))),
  })),
});
const decodeRpc = Schema.decodeUnknownOption(Schema.fromJsonString(RpcLine));

/** The MCP server must answer `initialize` and list at least one tool. */
export function mcpCheck(stdout: string): SelftestCheck {
  const answers = stdout.split("\n").flatMap((line) => {
    const decoded = decodeRpc(line);
    return decoded._tag === "Some" ? [decoded.value] : [];
  });
  const server = answers.find((answer) => answer.id === 1)?.result?.serverInfo?.name;
  const tools = answers.find((answer) => answer.id === 2)?.result?.tools ?? [];
  if (!server) return fail("mcp-server", "no answer to initialize");
  if (tools.length === 0) return fail("mcp-server", `${server} listed no tools`);
  return pass("mcp-server", `${server}: ${tools.length} tools`);
}

export interface Exited {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** A hook must exit 0; a hook that blocks prints a decision, which this does not treat as a failure. */
export function hookCheck(name: string, result: Exited): SelftestCheck {
  return result.exitCode === 0 ? pass(name, "exit 0") : fail(name, `exit ${result.exitCode}: ${result.stderr || result.stdout}`);
}

export function renderSelftest(checks: ReadonlyArray<SelftestCheck>): string {
  const failed = checks.filter((check) => check.status === "FAIL").length;
  return [
    ...checks.map((check) => `${check.status} ${check.name}: ${check.detail}`),
    "",
    failed === 0 ? "Selftest passed." : `Selftest failed: ${failed} check(s).`,
  ].join("\n");
}
