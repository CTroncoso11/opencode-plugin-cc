import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { Effect } from "effect";
import { StateStore, StateStoreWithLock } from "../../../plugins/opencode/src/core/services/StateStore.ts";
import { readJsonDetailed } from "../../../plugins/opencode/src/lib/fs.ts";
import { isRecord } from "../../../plugins/opencode/src/lib/json.ts";
import { runCommand } from "../../../plugins/opencode/src/lib/process.ts";
import { loadPluginConfig, loadState, stateFilePath, stateRoot } from "../../../plugins/opencode/src/lib/state.ts";
import { serveV2 } from "../../v2-fixture.mjs";
import { availableRuntimes, companion, FIXTURES, hasBundle, runScript, SH, trickyDir, type Mode, type RuntimeName } from "./helpers.ts";

const WORKSPACE = "/work/my repo ü";

function useData(t: TestContext): string {
  const dir = trickyDir(t, "data");
  const previous = process.env["OPENCODE_COMPANION_DATA"];
  process.env["OPENCODE_COMPANION_DATA"] = dir;
  t.after(() => {
    if (previous === undefined) delete process.env["OPENCODE_COMPANION_DATA"];
    else process.env["OPENCODE_COMPANION_DATA"] = previous;
  });
  return dir;
}

const leftovers = (dir: string): string[] =>
  fs.readdirSync(dir, { recursive: true }).map(String).filter((name) => /\.(lock|break|tmp)$|corrupt/.test(name));

describe("concurrent processes on one state folder", () => {
  it("lose no update when node and bun processes add jobs and bump a counter at the same time", async (t) => {
    const dir = useData(t);
    const runtimes = availableRuntimes();
    const workers: Array<{ readonly runtime: RuntimeName; readonly prefix: string }> = [];
    for (let i = 0; i < 6; i++) workers.push({ runtime: runtimes[i % runtimes.length] ?? "node", prefix: `w${i}` });
    const perWorker = 5;
    const results = await Promise.all(workers.map((worker) =>
      runScript(worker.runtime, path.join(FIXTURES, "increment-worker.ts"), [WORKSPACE, worker.prefix, String(perWorker)], { OPENCODE_COMPANION_DATA: dir })));
    for (const result of results) assert.equal(result.exitCode, 0, result.stderr);

    const ids = new Set((loadState(WORKSPACE).jobs ?? []).map((job) => job.id));
    assert.equal(ids.size, workers.length * perWorker);
    for (const worker of workers) for (let i = 0; i < perWorker; i++) assert.ok(ids.has(`${worker.prefix}-${i}`), `${worker.prefix}-${i} is missing`);
    assert.equal(loadPluginConfig()["counter"], workers.length * perWorker);
    assert.deepEqual(leftovers(dir), []);
  });

  it("lets readers see a whole file while writers replace it", async (t) => {
    const dir = useData(t);
    const writers = Promise.all([0, 1, 2].map((i) =>
      runScript("node", path.join(FIXTURES, "increment-worker.ts"), [WORKSPACE, `r${i}`, "8"], { OPENCODE_COMPANION_DATA: dir })));
    let reads = 0;
    const seen = new Set<number>();
    let done = false;
    void writers.then(() => {
      done = true;
    });
    while (!done) {
      const read = readJsonDetailed(stateFilePath(WORKSPACE));
      assert.equal("invalid" in read, false, "a reader saw a partial file");
      reads++;
      const snapshot: unknown = "data" in read ? read.data : null;
      if (isRecord(snapshot) && Array.isArray(snapshot["jobs"])) seen.add(snapshot["jobs"].length);
      await new Promise((resolve) => setImmediate(resolve));
    }
    for (const result of await writers) assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(reads > 0);
    assert.ok(seen.size > 1, `readers saw only ${[...seen].join(",")} job counts: the writers were never raced`);
    assert.equal((loadState(WORKSPACE).jobs ?? []).length, 24);
  });

  it("keeps every update of fibers that share one process, through the Effect state store", async (t) => {
    useData(t);
    await Effect.runPromise(Effect.gen(function* () {
      const store = yield* StateStore;
      yield* Effect.forEach(Array.from({ length: 24 }, (_, i) => i), (i) => store.upsertJob(WORKSPACE, { id: `fiber-${i}`, status: "completed" }), { concurrency: 8 });
    }).pipe(Effect.provide(StateStoreWithLock)));
    assert.equal((loadState(WORKSPACE).jobs ?? []).length, 24);
    assert.deepEqual(leftovers(path.dirname(stateRoot(WORKSPACE))), []);
  });
});

describe("concurrent companions", { skip: !SH && "sh is not on PATH" }, () => {
  const modes: Mode[] = hasBundle() ? ["dist", "source"] : ["source"];
  for (const mode of modes) {
    it(`run ${availableRuntimes().length * 2} tasks at once in one workspace and one data folder (${mode})`, async (t) => {
      const { baseUrl } = await serveV2(t);
      const workspace = fs.realpathSync(trickyDir(t, "ws"));
      const dataDir = trickyDir(t, "data");
      for (const args of [["init", "-q"], ["config", "user.email", "t@t"], ["config", "user.name", "T"]]) await runCommand("git", args, { cwd: workspace });
      const runtimes = availableRuntimes().flatMap((runtime) => [runtime, runtime]);
      const results = await Promise.all(runtimes.map((runtime) =>
        companion({ runtime, mode, dataDir, baseUrl }, workspace, ["task", "--cwd", workspace, "Reply with the final output"])));
      for (const result of results) {
        assert.equal(result.exitCode, 0, result.stderr);
        assert.match(result.stdout, /Final V2 output/);
      }
      const status = await companion({ runtime: "node", mode, dataDir, baseUrl }, workspace, ["status", "--json", "--cwd", workspace]);
      const parsed: unknown = JSON.parse(status.stdout);
      const recent = typeof parsed === "object" && parsed !== null && "recent" in parsed && Array.isArray(parsed.recent) ? parsed.recent : [];
      assert.equal(recent.length, runtimes.length);
      const jobIds = recent.map((job) => (isRecord(job) ? job["id"] : undefined));
      assert.equal(new Set(jobIds).size, runtimes.length, "job ids must be unique");
      assert.ok(jobIds.every((id) => typeof id === "string" && id !== ""));
      assert.deepEqual(leftovers(dataDir), []);
    });
  }
});
