import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { isProcessAlive, isScriptProcess, killProcessTree, processCommandLine } from "../../../plugins/opencode/src/lib/process.ts";
import { decodeQueue, enqueueIn, findItem, claimIn, newItem, reconcileQueue, updateItemIn } from "../../../plugins/opencode/src/lib/queue.ts";
import { dataRoot, stateRoot } from "../../../plugins/opencode/src/lib/state.ts";
import { resolveWorkspace, workspaceDirectory } from "../../../plugins/opencode/src/lib/workspace.ts";
import { IS_WINDOWS, startScript, FIXTURES, eventually, trickyDir } from "./helpers.ts";

describe("workspaceDirectory", () => {
  it("rejects an empty or blank --cwd with a usage error", () => {
    assert.throws(() => workspaceDirectory(""), /empty/);
    assert.throws(() => workspaceDirectory("   "), /empty/);
  });

  it("rejects a --cwd that does not exist, with a tricky name", (t) => {
    const parent = trickyDir(t, "ws");
    const missing = path.join(parent, "no such ü 日本");
    assert.throws(() => workspaceDirectory(missing), /Workspace directory does not exist/);
  });

  it("rejects a --cwd that is a file", (t) => {
    const parent = trickyDir(t, "ws");
    const file = path.join(parent, "file.txt");
    fs.writeFileSync(file, "x");
    assert.throws(() => workspaceDirectory(file), /does not exist/);
  });

  it("resolves a relative --cwd against the process folder", (t) => {
    const previous = process.cwd();
    t.after(() => process.chdir(previous));
    const parent = fs.realpathSync(trickyDir(t, "ws"));
    process.chdir(parent);
    fs.mkdirSync(path.join(parent, "sub dir"));
    assert.equal(fs.realpathSync(workspaceDirectory("sub dir")), path.join(parent, "sub dir"));
    assert.equal(fs.realpathSync(workspaceDirectory(undefined)), parent);
  });

  it("accepts a symlink or junction to a folder", (t) => {
    const parent = trickyDir(t, "ws");
    const target = path.join(parent, "real");
    const link = path.join(parent, "link");
    fs.mkdirSync(target);
    try {
      fs.symlinkSync(target, link, "junction");
    } catch {
      t.skip("links cannot be created here");
      return;
    }
    assert.equal(fs.realpathSync(workspaceDirectory(link)), fs.realpathSync(target));
  });

  it("keys the state of a folder by its real path, so a link or short path finds the same state", (t) => {
    const parent = trickyDir(t, "ws");
    const target = path.join(parent, "real");
    const link = path.join(parent, "link");
    fs.mkdirSync(target);
    try {
      fs.symlinkSync(target, link, "junction");
    } catch {
      t.skip("links cannot be created here");
      return;
    }
    assert.equal(stateRoot(link), stateRoot(target));
    assert.equal(workspaceDirectory(link), fs.realpathSync.native(target));
  });

  it("uses the folder itself outside a git repository", async (t) => {
    const dir = trickyDir(t, "ws");
    assert.equal(await resolveWorkspace(dir), path.resolve(dir));
  });
});

describe("dataRoot", () => {
  const withEnv = (values: Record<string, string | undefined>, run: () => void): void => {
    const saved = Object.keys(values).map((name) => [name, process.env[name]] as const);
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    try {
      run();
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  };

  it("prefers OPENCODE_COMPANION_DATA", () => {
    withEnv({ OPENCODE_COMPANION_DATA: "/x/y z/ü", CLAUDE_PLUGIN_DATA: undefined }, () => assert.equal(dataRoot(), "/x/y z/ü"));
  });

  it("ignores a CLAUDE_PLUGIN_DATA that names another plugin", () => {
    withEnv({ OPENCODE_COMPANION_DATA: undefined, CLAUDE_PLUGIN_DATA: "/plugins/data/codex-openai-codex" }, () => {
      assert.notEqual(dataRoot(), "/plugins/data/codex-openai-codex");
      assert.equal(dataRoot(), path.join(os.tmpdir(), "opencode-companion"));
    });
  });

  it("trusts a CLAUDE_PLUGIN_DATA that names this plugin", () => {
    const own = path.join("C:", "Users", "A B ü", "plugins", "data", "opencode-owner-repo");
    withEnv({ OPENCODE_COMPANION_DATA: undefined, CLAUDE_PLUGIN_DATA: own }, () => assert.equal(dataRoot(), own));
  });
});

describe("queue", () => {
  it("decodes junk as an empty queue and keeps unknown fields", () => {
    assert.deepEqual(decodeQueue(null), { items: [], runner: null });
    const queue = decodeQueue({ extra: 1, runner: "r1", items: [{ id: "a", future: true }, { nope: 1 }, "x"] });
    assert.equal(queue.items.length, 1);
    assert.deepEqual(queue.items[0], { ...queue.items[0], future: true });
    assert.equal(queue.items[0]?.status, "queued");
    assert.equal(queue.runner, "r1");
    assert.deepEqual(queue, { ...queue, extra: 1 });
  });

  it("enqueues, finds by prefix, claims and updates items", () => {
    const queue = decodeQueue({ runner: "r1", items: [] });
    const first = newItem("one", { a: 1 });
    const second = newItem("two", {});
    assert.equal(enqueueIn(queue, first).position, 1);
    assert.equal(enqueueIn(queue, second).position, 2);
    assert.equal(findItem(queue, first.id)?.id, first.id);
    assert.equal(findItem(queue, "item"), null);
    assert.equal(findItem(queue, "missing"), null);
    assert.equal(claimIn(queue, "other", () => ({ jobId: "j" })), null);
    const claimed = claimIn(queue, "r1", () => ({ jobId: "job-1" }));
    assert.equal(claimed?.item.status, "running");
    assert.equal(queue.items[0]?.jobId, "job-1");
    updateItemIn(queue, first.id, { status: "completed" });
    updateItemIn(queue, "missing", { status: "failed" });
    assert.equal(queue.items[0]?.status, "completed");
    assert.equal(claimIn(queue, "r1", () => ({ jobId: "job-2" }))?.item.id, second.id);
    assert.equal(claimIn(queue, "r1", () => ({ jobId: "job-3" })), null);
  });

  it("puts a running item without a job back to queued", () => {
    const queue = decodeQueue({ items: [{ id: "a", status: "running" }, { id: "b", status: "completed" }] });
    reconcileQueue("/no/such workspace ü", queue);
    assert.deepEqual(queue.items.map((item) => item.status), ["queued", "completed"]);
  });

  it("fails a running item whose job is gone", () => {
    const queue = decodeQueue({ items: [{ id: "a", status: "running", jobId: "gone" }] });
    reconcileQueue("/no/such workspace ü", queue, "2024-01-01T00:00:00.000Z");
    assert.equal(queue.items[0]?.status, "failed");
    assert.equal(queue.items[0]?.finishedAt, "2024-01-01T00:00:00.000Z");
  });
});

describe("process liveness on a real OS", () => {
  it("reports a dead or missing pid as not alive and not killable", () => {
    assert.equal(isProcessAlive(null), false);
    assert.equal(isProcessAlive(0), false);
    assert.equal(processCommandLine(-1), null);
    assert.equal(processCommandLine(1.5), null);
    killProcessTree(null);
    killProcessTree(0);
  });

  it("sees a live child, reads a command line that does not match a reused pid, and kills it", async (t) => {
    const started = startScript(t, "node", path.join(FIXTURES, "idle.ts"));
    const pid = started.child.pid ?? 0;
    assert.ok(pid > 0);
    await eventually(() => isProcessAlive(pid));
    const line = processCommandLine(pid);
    assert.ok(line === null || line.length > 0);
    assert.equal(isScriptProcess(pid, "an-unrelated-script-name.js"), false);
    killProcessTree(pid, "SIGKILL");
    await started.exited;
    await eventually(() => !isProcessAlive(pid));
    killProcessTree(pid);
  });
});
