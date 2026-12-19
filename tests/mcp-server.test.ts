import "./hardening/flows/server-env.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import * as oc from "../plugins/opencode/src/api.ts";
import { isRecord, type JsonRecord } from "../plugins/opencode/src/lib/json.ts";
import { resolveExecutable } from "../plugins/opencode/src/lib/process.ts";
import { runCommand } from "./promise-api/process.ts";
import { createJobRecord } from "../plugins/opencode/src/lib/tracked-jobs.ts";
import { startMcpServer } from "../scripts/mcp-client.mjs";
import { serveFake, useRepo, writingAgent } from "./hardening/flows/helpers.ts";
import { createGitRepo } from "./helpers.mjs";
import { resultOf, startMcp, type Mcp, type ToolOutcome } from "./mcp-support.ts";
import { field, records, verdictText } from "./support.ts";
import type { V2Options } from "./v2-fixture.mjs";

const PLUGIN = path.resolve("plugins/opencode");

/**
 * The size of every tool definition plus the server instructions, in JSON
 * characters. Claude Code puts them in the context of every session; at about
 * 4 characters a token, 6000 characters stay under 1500 tokens.
 */
const DEFINITION_BUDGET = 6000;

/** A git repository served by a fake OpenCode whose agent follows "write <file>=<text>", and the MCP server started in it. */
async function setup(t: TestContext, options: V2Options = {}, env: Readonly<Record<string, string>> = {}): Promise<{ readonly repo: string; readonly mcp: Mcp }> {
  const repo = await useRepo(t);
  await serveFake(t, { onPrompt: writingAgent, ...options });
  return { repo, mcp: await startMcp(t, { cwd: repo, env }) };
}

/** A successful tool call's structured content. */
function ok(outcome: ToolOutcome): JsonRecord {
  assert.equal(outcome.isError, false, outcome.text);
  return outcome.data;
}

/** A failed tool call's error kind, after checking its hint. */
function errorKind(outcome: ToolOutcome): unknown {
  assert.equal(outcome.isError, true, outcome.text);
  assert.ok(typeof outcome.data["hint"] === "string" && outcome.data["hint"].length > 0, "an error has a next-step hint");
  assert.ok(outcome.text.includes(String(outcome.data["hint"])));
  return outcome.data["error"];
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

describe("MCP server: protocol", () => {
  it("initializes and lists nine tools with their annotations, within the definition budget", async (t) => {
    const mcp = await startMcp(t);
    const manifest: unknown = JSON.parse(fs.readFileSync(path.join(PLUGIN, ".claude-plugin", "plugin.json"), "utf8"));
    assert.deepEqual(mcp.initialized["serverInfo"], { name: "opencode", version: field(manifest, "version") });
    assert.equal(mcp.initialized["protocolVersion"], "2025-06-18");
    assert.deepEqual(mcp.initialized["capabilities"], { tools: { listChanged: false } });

    const listed = resultOf(await mcp.client.request("tools/list"));
    const tools = Array.isArray(listed["tools"]) ? listed["tools"].filter(isRecord) : [];
    assert.deepEqual(tools.map((tool) => [tool["name"], tool["annotations"]]), [
      ["task", { destructiveHint: true, openWorldHint: true }],
      ["wait", { readOnlyHint: true, openWorldHint: true }],
      ["status", { readOnlyHint: true }],
      ["result", { readOnlyHint: true }],
      ["cancel", { destructiveHint: true, idempotentHint: true }],
      ["apply", { destructiveHint: true }],
      ["discard", { destructiveHint: true }],
      ["review", { readOnlyHint: false, destructiveHint: false, openWorldHint: true }],
      ["cost", { readOnlyHint: true }],
    ]);
    for (const tool of tools) {
      assert.equal(field(tool, "inputSchema", "type"), "object");
      assert.doesNotMatch(JSON.stringify(tool), /9007199254740991|additionalProperties/);
    }
    assert.deepEqual(field(tools[0], "inputSchema", "required"), ["prompt"]);
    const skill = fs.readFileSync(path.join(PLUGIN, "skills", "opencode-runtime", "SKILL.md"), "utf8");
    const allowed = /^allowed-tools: (.*)$/m.exec(skill)?.[1]?.split(" ").filter((name) => name.startsWith("mcp__")) ?? [];
    assert.deepEqual(allowed, tools.map((tool) => `mcp__plugin_opencode_opencode__${text(tool["name"])}`), "the runtime skill allows every tool by its Claude Code name");
    const size = JSON.stringify(tools).length + text(mcp.initialized["instructions"]).length;
    assert.ok(size <= DEFINITION_BUDGET, `the tool definitions and instructions take ${size} characters, over the budget of ${DEFINITION_BUDGET}`);
  });

  it("starts from the .mcp.json registration, on Windows without sh on PATH", async (t) => {
    const config: unknown = JSON.parse(fs.readFileSync(path.join(PLUGIN, ".mcp.json"), "utf8"));
    const server = field(config, "mcpServers", "opencode");
    const command = field(server, "command");
    assert.equal(command, "${CLAUDE_PLUGIN_ROOT}/scripts/mcp");
    assert.equal(field(server, "args"), undefined);
    const env: NodeJS.ProcessEnv = { ...process.env, OPENCODE_COMPANION_FROM_SOURCE: "0" };
    if (process.platform === "win32") {
      for (const name of Object.keys(env)) if (name.toUpperCase() === "PATH") delete env[name];
      env["PATH"] = path.dirname(process.execPath);
      assert.equal(resolveExecutable("sh", { env: { PATH: env["PATH"] } }), null);
    }
    const client = startMcpServer(`${PLUGIN.replaceAll("\\", "/")}/scripts/mcp`, [], { env });
    t.after(() => client.close());
    const initialized = resultOf(await client.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } }));
    assert.equal(initialized["protocolVersion"], "2024-11-05");
    assert.equal(await client.close(), 0, client.stderr());
  });

  it("rejects bad arguments and unknown tools", async (t) => {
    const { mcp } = await setup(t);
    assert.equal(errorKind(await mcp.call("task", {})), "usage");
    const extra = await mcp.call("status", { id: "x", color: "red" });
    assert.equal(errorKind(extra), "usage");
    assert.match(extra.text, /color/);
    assert.equal(errorKind(await mcp.call("wait", { id: "x", wait: -1 })), "usage");
    assert.equal(errorKind(await mcp.call("apply", { id: "x", pick: 0 })), "usage");
    assert.equal(errorKind(await mcp.call("status", { all: true })), "usage", "the tools do not list other workspaces");
    assert.equal(errorKind(await mcp.call("status", { id: "task-nothing" })), "not_found");
    const unknown = await mcp.client.request("tools/call", { name: "nothing", arguments: {} });
    assert.equal(unknown.error?.code, -32602);
  });

  it("reports an OpenCode server that is not running as a tool error", async (t) => {
    const repo = await useRepo(t);
    const mcp = await startMcp(t, { cwd: repo, env: { OPENCODE_SERVER_URL: "http://127.0.0.1:1" } });
    const failed = await mcp.call("task", { prompt: "write a.txt=1" });
    assert.notEqual(errorKind(failed), "usage");
    assert.match(failed.text, /OpenCode|connect|fetch|ECONNREFUSED/i);
  });
});

describe("MCP server: tools against a fake OpenCode", () => {
  it("starts a task, waits for it, and reads its status, the job list, its result and the spend", async (t) => {
    const { repo, mcp } = await setup(t);
    const started = ok(await mcp.call("task", { prompt: "write a.txt=one", title: "First" }));
    const id = text(started["id"]);
    assert.match(id, /^task-/);
    assert.deepEqual(started["next"], [`wait {"id":"${id}"}`, `status {"id":"${id}"}`, `cancel {"id":"${id}"}`]);

    const done = ok(await mcp.call("wait", { id, wait: 60 }));
    assert.equal(done["status"], "completed");
    assert.equal(done["done"], true);
    assert.equal(done["summary"], "Final V2 output");
    assert.deepEqual(done["files"], ["a.txt"]);
    for (const key of ["workspace", "logFile", "reportFile", "createdAt", "children", "error"]) assert.equal(key in done, false, `${key} is left out`);
    assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "one\n");

    const status = await mcp.call("status", { id: id.slice(0, 14) });
    assert.equal(ok(status)["id"], id);
    assert.match(status.text, new RegExp(`^${id} completed$`));
    const listed = ok(await mcp.call("status", {}));
    assert.deepEqual(Array.isArray(listed["jobs"]) ? listed["jobs"].map((job) => field(job, "id")) : [], [id]);

    const result = await mcp.call("result", {});
    assert.equal(ok(result)["id"], id);
    assert.match(result.text, /Final V2 output/);
    const full = ok(await mcp.call("result", { id, full: true }));
    assert.match(text(full["report"]), /### Output\n\nFinal V2 output/);
    assert.ok(text(full["reportFile"]).length > 0, "full keeps the details");

    const run = ok(await mcp.call("task", { prompt: "write b.txt=two", wait: 60 }));
    assert.equal(run["status"], "completed");
    const cost = ok(await mcp.call("cost", { days: 2 }));
    assert.equal(field(cost, "plugin", "jobs"), 2);
    assert.equal(field(cost, "range", "days"), 2);
    assert.equal("workspace" in cost, false);
    const estimate = await mcp.call("cost", { estimate: "write c.txt=3" });
    assert.match(estimate.text, /^estimate for /);
    assert.equal(field(ok(estimate), "kind"), "task");
    const topical = ok(await mcp.call("task", { prompt: "write d.txt=4", topic: "mcp", wait: 60 }));
    assert.equal(topical["status"], "completed");
    assert.equal(errorKind(await mcp.call("task", { prompt: "write e.txt=5", cheapFirst: true })), "usage");
  });

  it("applies one isolated task and discards another", async (t) => {
    const { repo, mcp } = await setup(t);
    const kept = ok(await mcp.call("task", { prompt: "write kept.txt=yes", isolate: true, wait: 60 }));
    const keptId = text(kept["id"]);
    assert.equal(field(kept, "worktree", "state"), "pending");
    assert.deepEqual(kept["next"], [`apply {"id":"${keptId}"}`, `discard {"id":"${keptId}"}`]);
    const applied = await mcp.call("apply", { id: keptId });
    assert.deepEqual(ok(applied), { id: keptId, applied: true, files: ["kept.txt"], kept: false });
    assert.equal(applied.text, `${keptId} applied: kept.txt`);
    assert.equal(fs.readFileSync(path.join(repo, "kept.txt"), "utf8"), "yes\n");

    const dropped = ok(await mcp.call("task", { prompt: "write dropped.txt=no", isolate: true, wait: 60 }));
    const discarded = ok(await mcp.call("discard", { id: text(dropped["id"]) }));
    assert.deepEqual([discarded["files"], discarded["state"]], [["dropped.txt"], "pending"]);
    assert.equal(fs.existsSync(path.join(repo, "dropped.txt")), false);
  });

  it("picks a best-of candidate", async (t) => {
    const { repo, mcp } = await setup(t);
    const best = await oc.bestOf("write best.txt=x", { cwd: repo, models: ["vendor/requested", "env/model"] });
    const compared = ok(await mcp.call("wait", { id: best.id, wait: 120 }));
    assert.equal(compared["status"], "completed");
    assert.deepEqual(compared["next"], [
      `apply {"id":"${best.id}","pick":1}`,
      `apply {"id":"${best.id}","pick":2}`,
      `discard {"id":"${best.id}"}`,
    ]);
    assert.equal(errorKind(await mcp.call("apply", { id: best.id, pick: 2, entries: [2] })), "usage");
    const picked = ok(await mcp.call("apply", { id: best.id, pick: 2 }));
    assert.deepEqual([picked["applied"], picked["files"], field(picked, "entries", "applied")], [true, ["best.txt"], [2]]);
    assert.equal((await runCommand("git", ["worktree", "list"], { cwd: repo })).stdout.trim().split("\n").length, 1);
  });

  it("works only in the project: refuses a cwd or a job of another repository", async (t) => {
    const { repo, mcp } = await setup(t);
    const other = await createGitRepo(t);
    const outside = await mcp.call("task", { prompt: "write a.txt=1", cwd: other });
    assert.equal(errorKind(outside), "usage");
    assert.match(outside.text, /outside the project/);
    assert.equal(errorKind(await mcp.call("cost", { cwd: path.dirname(repo) })), "usage");
    assert.deepEqual(ok(await mcp.call("status", { cwd: path.join(repo, ".") }))["jobs"], []);

    const foreign = await oc.task("write f.txt=1", { cwd: other });
    for (const [name, args] of [["status", {}], ["wait", { wait: 1 }], ["result", {}], ["cancel", {}], ["apply", {}], ["discard", {}]] as const) {
      const refused = await mcp.call(name, { id: foreign.id, ...args });
      assert.equal(errorKind(refused), "usage", name);
      assert.match(refused.text, new RegExp(`Job ${foreign.id} .*outside the project`), name);
    }
    assert.equal(errorKind(await mcp.call("task", { prompt: "go on", resume: foreign.id })), "usage");
    await oc.wait(foreign.id, { cwd: other, maxWait: 60 });
  });

  it("reports a job that waits for input, and an apply that conflicts as a tool error", async (t) => {
    const { repo, mcp } = await setup(t);
    const asking = createJobRecord(repo, "task", { status: "waiting-input", pid: process.pid });
    const waiting = ok(await mcp.call("wait", { id: asking.id, wait: 60 }));
    assert.deepEqual([waiting["done"], waiting["waiting"], waiting["exitCode"]], [false, true, 5]);
    const shown = await mcp.call("status", { id: asking.id });
    assert.match(shown.text, /\(waiting for input\)$/);

    const isolated = ok(await mcp.call("task", { prompt: "write README.md=theirs", isolate: true, wait: 60 }));
    fs.writeFileSync(path.join(repo, "README.md"), "# ours\n");
    const conflicted = await mcp.call("apply", { id: text(isolated["id"]) });
    assert.equal(conflicted.isError, true, conflicted.text);
    assert.equal(conflicted.data["applied"], false);
    assert.deepEqual(conflicted.data["conflicts"], ["README.md"]);
    assert.match(conflicted.text, /not applied.*conflicts: README\.md/);
    assert.equal(fs.readFileSync(path.join(repo, "README.md"), "utf8"), "# ours\n");
  });

  it("returns a job that outlasts the call with done: false, refuses its result, and cancels it", async (t) => {
    let busy = true;
    const { mcp } = await setup(t, { active: () => busy }, { OPENCODE_MCP_MAX_WAIT: "1" });
    const tools = resultOf(await mcp.client.request("tools/list"));
    assert.match(JSON.stringify(tools), /max 1\)/);
    const id = text(ok(await mcp.call("task", { prompt: "Keep going" }))["id"]);

    const running = await mcp.call("wait", { id, wait: 600 });
    assert.equal(ok(running)["done"], false, "the call returns at OPENCODE_MCP_MAX_WAIT");
    assert.equal(running.data["exitCode"], 2);
    assert.match(running.text, /\(still running\)/);
    assert.deepEqual(running.data["next"], [`wait {"id":"${id}"}`, `cancel {"id":"${id}"}`]);
    assert.equal(ok(await mcp.call("task", { prompt: "Keep going too", wait: 30 }))["done"], false);
    assert.equal(errorKind(await mcp.call("result", { id })), "running");

    const cancelled = await mcp.call("cancel", { id });
    assert.deepEqual(ok(cancelled)["cancelled"], [id]);
    assert.equal(cancelled.text, `cancelled: ${id}`);
    busy = false;
    assert.equal(ok(await mcp.call("status", { id }))["status"], "cancelled");
  });

  it("runs a review to its end, and returns a longer one as a running job", async (t) => {
    let busy = false;
    const { repo, mcp } = await setup(t, { active: () => busy, text: verdictText("needs-attention", "README.md") });
    fs.writeFileSync(path.join(repo, "README.md"), "# changed\n");
    const review = ok(await mcp.call("review", { wait: 60 }));
    assert.deepEqual([review["type"], review["status"], review["exitCode"]], ["review", "completed", 0]);
    assert.equal(field(review["verdict"], "review", "verdict"), "needs-attention");
    assert.equal(records(field(review["verdict"], "review", "findings")).length, 1);
    assert.equal("routing" in review, false, "details stay out of the compact result");
    const [listed] = records(ok(await mcp.call("status", {}))["jobs"]);
    assert.deepEqual(listed?.["verdict"], { review: { verdict: "needs-attention" } }, "a list leaves the findings out");

    busy = true;
    fs.writeFileSync(path.join(repo, "README.md"), "# changed again\n");
    const running = ok(await mcp.call("review", { wait: 0, focus: "naming" }));
    const id = text(running["id"]);
    assert.deepEqual([running["type"], running["done"]], ["review", false]);
    assert.equal(ok(await mcp.call("status", { id }))["status"], "running", "the review goes on in the server");
    assert.deepEqual(ok(await mcp.call("cancel", { id }))["cancelled"], [id]);
    busy = false;
    const stopped = ok(await mcp.call("wait", { id, wait: 30 }));
    assert.equal(stopped["status"], "cancelled");
  });
});
