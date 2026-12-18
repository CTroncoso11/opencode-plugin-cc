import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { makeRepo, read, useTempData, write } from "./repo-fixture.ts";
import { findJob } from "../../../plugins/opencode/src/lib/job-control.ts";
import { dataRoot, jobLimit, loadPluginConfig, loadState, listWorkspaceStates, pruneJobs, saveState, stateFilePath, updatePluginConfig, upsertJob, workspaceStatesWith } from "../../../plugins/opencode/src/lib/state.ts";
import { applyJobWorktree, createJobWorktree } from "../../../plugins/opencode/src/lib/worktree.ts";

const STATE_MODULE = new URL("../../../plugins/opencode/src/lib/state.ts", import.meta.url).href;

const runWriter = (workspace: string, prefix: string, count: number): Promise<number> =>
  new Promise((resolve, reject) => {
    const script = `import(${JSON.stringify(STATE_MODULE)}).then((m) => { for (let i = 0; i < ${count}; i++) m.upsertJob(${JSON.stringify(workspace)}, { id: "${prefix}-" + i, status: "completed" }); });`;
    const child = spawn(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--input-type=module", "-e", script], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(code) : reject(new Error(`writer ${prefix} exited ${code}: ${stderr}`))));
  });

describe("state file damage", () => {
  it("moves a corrupt state file aside instead of overwriting it, and starts fresh", async (t) => {
    const { repo } = await makeRepo(t);
    const file = stateFilePath(repo);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{ this is not json");
    assert.deepEqual(loadState(repo).jobs ?? [], []);
    upsertJob(repo, { id: "after-corruption", status: "completed" });
    assert.equal(findJob(repo, "after-corruption")?.id, "after-corruption");
    const kept = fs.readdirSync(path.dirname(file)).filter((name) => name.includes(".corrupt-"));
    assert.equal(kept.length, 1);
    assert.equal(fs.readFileSync(path.join(path.dirname(file), kept[0] ?? ""), "utf8"), "{ this is not json");
  });

  it("treats a state file that holds a list, not an object, as damaged", async (t) => {
    const { repo } = await makeRepo(t);
    const file = stateFilePath(repo);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "[1, 2]");
    assert.deepEqual(loadState(repo).jobs ?? [], []);
    upsertJob(repo, { id: "j", status: "completed" });
    assert.equal(findJob(repo, "j")?.id, "j");
    assert.ok(fs.readdirSync(path.dirname(file)).some((name) => name.includes(".corrupt-")));
  });

  it("ignores a plugin config that is not an object, and moves a corrupt one aside on update", (t) => {
    useTempData(t);
    const dataDir = dataRoot();
    const file = path.join(dataDir, "config.json");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file, "42");
    assert.deepEqual(loadPluginConfig(), {});
    assert.deepEqual(updatePluginConfig((config) => { config["a"] = 1; }), { a: 1 });
    assert.ok(fs.readdirSync(dataDir).some((name) => name.startsWith("config.json.corrupt-")));
  });
});

describe("concurrent writers", () => {
  it("keep every job when two processes upsert at the same time", { timeout: 120_000 }, async (t) => {
    const { repo } = await makeRepo(t);
    saveState(repo, { jobs: [] });
    await Promise.all([runWriter(repo, "a", 15), runWriter(repo, "b", 15)]);
    const ids = new Set((loadState(repo).jobs ?? []).map((job) => job.id));
    for (const prefix of ["a", "b"]) for (let i = 0; i < 15; i++) assert.ok(ids.has(`${prefix}-${i}`), `${prefix}-${i}`);
  });
});

describe("a crash between applying the patch and recording it", () => {
  it("cannot apply the same job twice: the second apply conflicts and changes nothing", async (t) => {
    const { repo } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "crash1");
    write(wt.path, "a.txt", "one\nJOB\nthree\n");
    write(wt.path, "new.txt", "added\n");
    upsertJob(repo, { id: "crash1", status: "completed", worktree: wt, isolation: { state: "pending", files: ["a.txt", "new.txt"] } });
    assert.equal((await applyJobWorktree(repo, wt)).applied, true);
    const after = { a: read(repo, "a.txt"), n: read(repo, "new.txt") };
    const second = await applyJobWorktree(repo, wt);
    assert.equal(second.applied, false);
    assert.deepEqual([...second.conflicts].sort(), ["a.txt", "new.txt"]);
    assert.deepEqual({ a: read(repo, "a.txt"), n: read(repo, "new.txt") }, after);
    assert.equal((findJob(repo, "crash1")?.["isolation"] as { state: string }).state, "pending");
  });
});

describe("workspace states and the job limit", () => {
  it("lists workspaces that recorded their path, skips others, and puts the current one first", async (t) => {
    const { repo } = await makeRepo(t);
    upsertJob(repo, { id: "mine", status: "completed" });
    const other = path.join(path.dirname(repo), "other-workspace-for-state-test");
    saveState(other, { jobs: [{ id: "theirs", status: "completed" }] });
    const legacy = path.join(path.dirname(stateFilePath(repo)), "..", "legacy-no-workspace");
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, "state.json"), JSON.stringify({ jobs: [{ id: "legacy" }] }));
    const listed = listWorkspaceStates().map((entry) => entry.workspace);
    assert.ok(listed.includes(repo) && listed.includes(other));
    assert.ok(!listed.includes("legacy-no-workspace"));
    const ordered = workspaceStatesWith(other);
    assert.equal(ordered[0]?.workspace, other);
    assert.equal(workspaceStatesWith("/never/used")[0]?.workspace, "/never/used");
  });

  it("falls back to the default limit for a bad retention value and treats 0 as no limit", () => {
    assert.equal(jobLimit({ settings: { retention: { maxJobs: 0 } } }), Infinity);
    assert.equal(jobLimit({ settings: { retention: { maxJobs: 3 } } }), 3);
    for (const bad of [-1, 1.5, "10", null]) assert.equal(jobLimit({ settings: { retention: { maxJobs: bad } } }), jobLimit({}), String(bad));
  });

  it("never prunes a job whose worktree folder still exists, even over the limit", async (t) => {
    const { repo } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "keep1");
    const jobs = [
      { id: "keep1", status: "completed", worktree: wt, updatedAt: "2020-01-01T00:00:00Z" },
      ...Array.from({ length: 4 }, (_, i) => ({ id: `old${i}`, status: "completed", updatedAt: `2021-01-0${i + 1}T00:00:00Z` })),
    ];
    const kept = pruneJobs(jobs, 2).map((job) => job.id);
    assert.ok(kept.includes("keep1"));
    assert.equal(kept.length, 2);
  });
});
