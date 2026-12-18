// Live E2E: the costs commands against the real OpenCode server. None of them sends a prompt.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expectCode, LIVE, LIVE_TIMEOUT_MS, MODEL, sandbox } from "./live-support.ts";

describe("live E2E: costs", { skip: !LIVE, timeout: LIVE_TIMEOUT_MS }, () => {
  it("estimates, previews, budgets, reports and checks billing without running a task", async (t) => {
    const sb = await sandbox(t, "costs");
    assert.match(expectCode(await sb.run(["costs", "estimate", "--model", MODEL, "Add a line to README.md"]), 0), /## Estimate[\s\S]*\*\*Cost\*\*: about \$/);
    assert.match(expectCode(await sb.run(["task", "--estimate", "--model", MODEL, "Add a line to README.md"]), 0), /## Estimate/);
    assert.match(expectCode(await sb.run(["costs", "dry-run", "task", "--model", MODEL, "Add a line to README.md"]), 0), /## Dry run: task \(nothing was run\)/);
    assert.match(expectCode(await sb.run(["costs", "budget", "--set-weekly", "5", "--set-monthly", "20"]), 0), /\*\*Weekly\*\*[\s\S]*\*\*Monthly\*\*/);
    assert.match(expectCode(await sb.run(["costs", "report", "--csv", "--by", "model,week"]), 0), /^model,week,cost_usd,jobs,tokens/);
    assert.match(expectCode(await sb.run(["costs", "wizard", "--provider", MODEL.split("/")[0] ?? ""]), 0), /## Model wizard/);
    assert.match(expectCode(await sb.run(["costs", "billing"], { env: { ANTHROPIC_ADMIN_KEY: "", OPENAI_ADMIN_KEY: "" } }), 0), /not available/);
    const batch = await sb.run(["costs", "batch", "submit", "--kind", "review", "--model", MODEL]);
    assert.equal(batch.code, 1);
    assert.match(batch.stderr, /Batch is not available/);
    assert.equal((await sb.run(["status", "--json"])).code, 0);
  });
});
