// Live E2E: the ux pack against the real server: open, diff, save-recipe, update, dashboard and selftest.

import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { expectCode, jobId, LIVE, LIVE_TIMEOUT_MS, MODEL, readRepoFile, sandbox } from "./live-support.ts";

const FLAGS = ["--model", MODEL];

describe("live E2E: ux commands", { skip: !LIVE, timeout: LIVE_TIMEOUT_MS * 2 }, () => {
  it("links, diffs, saves a recipe, checks for updates and writes the dashboard of a real job", async (t) => {
    const sb = await sandbox(t, "ux");
    const report = expectCode(await sb.run(["task", "--wait", ...FLAGS, "--name", "uxjob", "Create a file named note.txt containing exactly the word note. Reply with the word done."]), 0);
    const id = jobId(report);

    assert.match(expectCode(await sb.run(["open", id, "--print"]), 0), /^opencode:\/\/session\/\S+/);
    assert.match(expectCode(await sb.run(["diff", "@uxjob"]), 0), /note\.txt/);

    expectCode(await sb.run(["save-recipe", id, "note-recipe"]), 0);
    assert.equal((await sb.run(["save-recipe", id, "note-recipe"])).code, 3);
    assert.match(readRepoFile(sb, "note.txt"), /note/);
    assert.match(expectCode(await sb.run(["config", "--json"]), 0), /note-recipe/);

    assert.match(expectCode(await sb.run(["update", "--offline"]), 0), /\/plugin marketplace update/);

    const page = path.join(sb.repo, "..", "dashboard.html");
    expectCode(await sb.run(["dashboard", "--no-open", "--out", page]), 0);
    assert.match(expectCode(await sb.run(["dashboard", "--json"]), 0), new RegExp(`"id":"${id}"`));
  });

  it("selftest passes against the real server", async (t) => {
    const sb = await sandbox(t, "selftest");
    const output = expectCode(await sb.run(["selftest", ...FLAGS]), 0);
    assert.match(output, /Selftest passed\./);
  });
});
