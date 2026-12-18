// Live E2E: the worktree pool and the warm companion against the local OpenCode service.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { jsonField } from "../../support.ts";
import { LIVE, LIVE_TIMEOUT_MS, sandbox } from "./live-support.ts";

describe("live E2E: platform", { skip: !LIVE, timeout: LIVE_TIMEOUT_MS }, () => {
  it("fills, reports and clears the worktree pool", async (t) => {
    const sb = await sandbox(t, "pool");
    assert.equal((await sb.run(["config", "--set", "worktreePool.size=1", "--scope", "workspace"])).code, 0);
    const fill = await sb.run(["pool", "fill", "--json"]);
    assert.equal(fill.code, 0, fill.stderr);
    assert.equal(jsonField(fill.stdout, "ready"), 1);
    const clear = await sb.run(["pool", "clear"]);
    assert.match(clear.stdout, /Removed 1 worktree/);
  });

  it("reports and stops the warm companion", async (t) => {
    const sb = await sandbox(t, "daemon");
    const status = await sb.run(["daemon", "status", "--json"]);
    assert.equal(status.code, 0);
    assert.equal(typeof jsonField(status.stdout, "running"), "boolean");
    assert.equal((await sb.run(["daemon", "stop"])).code, 0);
  });
});
