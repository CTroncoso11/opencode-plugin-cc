// Live E2E: subcommands that need the server but no model call, plus every usage and not-found exit code.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { LIVE, LIVE_TIMEOUT_MS, MODEL, sandbox } from "./live-support.ts";

describe("live E2E: meta commands", { skip: !LIVE, timeout: LIVE_TIMEOUT_MS * 2 }, () => {
  it("reports setup, doctor, heal and statusline", async (t) => {
    const sb = await sandbox(t, "meta");
    const setup = await sb.run(["setup"]);
    assert.equal(setup.code, 0);
    assert.match(setup.stdout, /OpenCode Setup Status/);
    assert.match(setup.stdout, /Server Running\*\*: Yes/);

    const doctor = await sb.run(["doctor"]);
    assert.equal(doctor.code, 0);
    assert.match(doctor.stdout, /\[PASS\] opencode-server/);

    const heal = await sb.run(["heal"]);
    assert.equal(heal.code, 0);
    assert.match(heal.stdout, /Scanned stuck jobs: 0/);

    const line = await sb.run(["statusline"]);
    assert.equal(line.code, 0);
    assert.match(line.stdout, /^OpenCode: idle/);
  });

  it("lists models as a table and as JSON, and filters them", async (t) => {
    const sb = await sandbox(t, "models");
    const table = await sb.run(["models", "--provider", "deepseek"]);
    assert.equal(table.code, 0);
    assert.match(table.stdout, /OpenCode Models/);
    assert.ok(table.stdout.includes(MODEL));

    const search = await sb.run(["models", "--search", "flash"]);
    assert.equal(search.code, 0);
    assert.ok(search.stdout.includes(MODEL));

    const all = await sb.run(["models", "--all"]);
    assert.equal(all.code, 0);
    assert.match(all.stdout, /Type/);

    const json = await sb.run(["models", "--json", "--provider", "deepseek"]);
    assert.equal(json.code, 0);
    assert.doesNotThrow(() => JSON.parse(json.stdout));

    const none = await sb.run(["models", "--search", "no-such-model-xyz"]);
    assert.ok(none.code === 0 || none.code === 1);
  });

  it("shows the model routing, explains a task and lists success rates", async (t) => {
    const sb = await sandbox(t, "route");
    const status = await sb.run(["route"]);
    assert.equal(status.code, 0);
    assert.match(status.stdout, /Model Routing/);

    const explain = await sb.run(["route", "explain", "fix the typo in the README"]);
    assert.equal(explain.code, 0);
    assert.match(explain.stdout, /Task type: docs \(trivial\)/);

    const stats = await sb.run(["route", "stats", "--json"]);
    assert.equal(stats.code, 0);
    assert.doesNotThrow(() => JSON.parse(stats.stdout));
  });

  it("shows, sets and unsets configuration in both scopes", async (t) => {
    const sb = await sandbox(t, "config");
    const show = await sb.run(["config"]);
    assert.equal(show.code, 0);
    assert.match(show.stdout, /OpenCode Companion Config/);

    const set = await sb.run(["config", "--set", `profiles.cheap=${MODEL}`]);
    assert.equal(set.code, 0, set.stderr);
    const setModel = await sb.run(["config", "--set-model", "cheap"]);
    assert.equal(setModel.code, 0, setModel.stderr);
    const afterSet = await sb.run(["config", "--json"]);
    assert.equal(afterSet.code, 0);
    assert.ok(afterSet.stdout.includes(MODEL));

    const workspace = await sb.run(["config", "--scope", "workspace", "--set", "limits.maxFiles=7"]);
    assert.equal(workspace.code, 0, workspace.stderr);
    assert.match((await sb.run(["config"])).stdout, /maxFiles/);

    assert.equal((await sb.run(["config", "--unset-model"])).code, 0);
    assert.equal((await sb.run(["config", "--unset", "profiles.cheap"])).code, 0);
    assert.equal((await sb.run(["config", "--scope", "workspace", "--unset", "limits.maxFiles"])).code, 0);
  });

  it("rejects bad configuration with exit code 3", async (t) => {
    const sb = await sandbox(t, "config-bad");
    for (const args of [
      ["config", "--set", "no-equals-sign"],
      ["config", "--set-model", "not/a-real-model-zzz"],
      ["config", "--scope", "galaxy", "--set", "limits.maxFiles=1"],
      ["config", "--set", "limits.maxFiles=abc"],
    ]) {
      const result = await sb.run(args);
      assert.equal(result.code, 3, `${args.join(" ")}: ${result.stdout}${result.stderr}`);
    }
  });

  it("reports cost as text and JSON and validates its range", async (t) => {
    const sb = await sandbox(t, "cost");
    const text = await sb.run(["cost"]);
    assert.equal(text.code, 0);
    assert.match(text.stdout, /OpenCode Spend/);
    const all = await sb.run(["cost", "--all", "--days", "30"]);
    assert.equal(all.code, 0);
    const json = await sb.run(["cost", "--json", "--since", new Date(Date.now() - 3 * 86_400_000).toLocaleDateString("sv")]);
    assert.equal(json.code, 0);
    assert.doesNotThrow(() => JSON.parse(json.stdout));
    assert.equal((await sb.run(["cost", "--days", "0"])).code, 3);
    assert.equal((await sb.run(["cost", "--days", "91"])).code, 3);
    assert.equal((await sb.run(["cost", "--since", "yesterday"])).code, 3);
  });

  it("syncs CLAUDE.md rules into AGENTS.md", async (t) => {
    const sb = await sandbox(t, "rules");
    const missing = await sb.run(["sync-rules"]);
    assert.equal(missing.code, 4);
    fs.writeFileSync(path.join(sb.repo, "CLAUDE.md"), "# Rules\n\n- Always answer in one word.\n");
    const synced = await sb.run(["sync-rules"]);
    assert.equal(synced.code, 0, synced.stderr);
    const agents = fs.readFileSync(path.join(sb.repo, "AGENTS.md"), "utf8");
    assert.match(agents, /Always answer in one word/);
    const again = await sb.run(["sync-rules"]);
    assert.equal(again.code, 0, again.stderr);
  });

  it("answers usage and not-found errors with the documented exit codes", async (t) => {
    const sb = await sandbox(t, "errors");
    assert.equal((await sb.runRaw(["no-such-command"])).code, 3);
    assert.equal((await sb.runRaw([])).code, 3);
    const notGit = path.join(sb.dataDir, "plain");
    fs.mkdirSync(notGit);
    for (const args of [["result", "task-zzzz-00000000"], ["cancel", "task-zzzz-00000000"], ["wait-and-result", "task-zzzz-00000000"],
      ["followup", "task-zzzz-00000000", "hi"], ["undo", "task-zzzz-00000000"], ["apply", "task-zzzz-00000000"],
      ["discard", "task-zzzz-00000000"], ["approve", "task-zzzz-00000000"], ["answer", "task-zzzz-00000000", "yes"]]) {
      const result = await sb.run(args);
      assert.equal(result.code, 4, `${args.join(" ")}: ${result.stderr}`);
    }
    for (const args of [["wait-and-result"], ["undo"], ["apply"], ["discard"], ["followup"], ["answer"], ["task"], ["queue", "bogus"],
      ["fanout"], ["best-of"], ["best-of", "--models", "only-one", "x"], ["review", "--scope", "galaxy"], ["review", "--base"],
      ["status", "--limit", "abc"], ["task", "--max-cost", "abc", "x"], ["task", "--timeout", "soon", "x"],
      ["task", "--unknown-flag-zzz", "x"], ["task", "--model", "bad", "x"]]) {
      const result = await sb.run(args);
      assert.equal(result.code, 3, `${args.join(" ")}: ${result.stdout}${result.stderr}`);
    }
    assert.equal((await sb.run(["result"])).code, 4);
    assert.equal((await sb.run(["cancel"])).code, 0);
    assert.equal((await sb.run(["status"])).code, 0);
    assert.equal((await sb.run(["status", "--all", "--json"])).code, 0);
    assert.equal((await sb.run(["prune", "--dry-run"])).code, 0);
    assert.equal((await sb.run(["queue", "list"])).code, 0);
    assert.equal((await sb.run(["queue", "clear"])).code, 0);
    const outside = await sb.run(["fanout", "--tasks-file", path.join(sb.dataDir, "x.json")], { cwd: notGit });
    assert.equal(outside.code, 3);
  });
});
