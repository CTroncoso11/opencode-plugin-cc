// Live smoke test of the MCP server against the local OpenCode service: the
// built server starts a tiny task, waits for it and reads its result.
// Skipped unless OPENCODE_LIVE_SMOKE_DIR names a throwaway folder, e.g.
//   OPENCODE_LIVE_SMOKE_DIR=D:/Development/Tools/ocwt/scratch/code-mode npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { runCommand } from "../../plugins/opencode/src/lib/process.ts";
import { startMcp } from "../mcp-support.ts";

const LIVE_DIR = process.env["OPENCODE_LIVE_SMOKE_DIR"];

test("the MCP server runs a task against the live OpenCode service", { skip: !LIVE_DIR, timeout: 600_000 }, async (t) => {
  const workspace = path.join(LIVE_DIR ?? "", `mcp-${Date.now().toString(36)}`);
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, "README.md"), "# smoke\n");
  for (const args of [["init", "--quiet"], ["add", "."], ["-c", "user.name=T", "-c", "user.email=t@t", "commit", "--quiet", "-m", "init"]]) {
    assert.equal((await runCommand("git", args, { cwd: workspace })).exitCode, 0);
  }
  const mcp = await startMcp(t, { cwd: workspace, env: { OPENCODE_COMPANION_DATA: `${workspace}-data`, OPENCODE_COMPANION_SESSION_ID: "mcp-smoke" } });

  const started = await mcp.call("task", { prompt: "Reply with the single word GAMMA. Do not use any tool.", agent: "plan" });
  assert.equal(started.isError, false, started.text);
  const id = started.data["id"];
  assert.ok(typeof id === "string", started.text);

  let waited = await mcp.call("wait", { id, wait: 120 }, 180_000);
  for (let round = 0; waited.data["done"] === false && round < 3; round++) waited = await mcp.call("wait", { id, wait: 120 }, 180_000);
  assert.equal(waited.data["status"], "completed", waited.text);

  const result = await mcp.call("result", { id });
  assert.equal(result.isError, false, result.text);
  assert.match(String(result.data["summary"]), /GAMMA/i);
  console.log(`${result.text.split("\n")[0] ?? ""} ${String(result.data["model"])} $${Number(result.data["costUSD"] ?? 0).toFixed(6)}: ${String(result.data["summary"]).trim()}`);
});
