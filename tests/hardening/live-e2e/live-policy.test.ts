// Live E2E: approval rules and the team file take effect in a real task; a signed audit export verifies offline.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { expectCode, LIVE, LIVE_TIMEOUT_MS, MODEL, sandbox } from "./live-support.ts";

describe("live E2E: policy", { skip: !LIVE, timeout: LIVE_TIMEOUT_MS * 2 }, () => {
  it("shows the team file, checks paths, and exports a signed audit log that verifies", async (t) => {
    const sb = await sandbox(t, "policy");
    fs.mkdirSync(path.join(sb.repo, ".opencode"), { recursive: true });
    fs.writeFileSync(path.join(sb.repo, ".opencode", "team.json"), JSON.stringify({
      settings: { approvalRules: [{ path: "migrations/**", action: "ask" }], budgets: { weekly: 5 } },
      enforce: ["approvalRules"],
    }));
    assert.match(expectCode(await sb.run(["policy", "show"]), 0), /Enforced: approvalRules/);
    assert.match(expectCode(await sb.run(["policy", "check", "migrations/001.sql", "src/a.ts"]), 0), /migrations\/001\.sql: ask\nsrc\/a\.ts: allow \(no rule: the session default applies\)/);

    expectCode(await sb.run(["task", "--wait", "--model", MODEL, "Reply with OK"]), 0);
    const out = path.join(sb.repo, "audit-export.json");
    expectCode(await sb.run(["policy", "export", "--out", out]), 0);
    assert.match(expectCode(await sb.run(["policy", "verify", out]), 0), /Audit export is valid: [1-9]/);
    fs.writeFileSync(out, fs.readFileSync(out, "utf8").replace("\"outcome\": \"completed\"", "\"outcome\": \"failed\""));
    assert.equal((await sb.run(["policy", "verify", out])).code, 1);
  });
});
