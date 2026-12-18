import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runCommand } from "../../../plugins/opencode/src/lib/process.ts";
import {
  dataRoot, generateJobId, isPinnedJob, jobDataPath, jobLimit, jobLogPath, jobReportPath, listWorkspaceStates, loadPluginConfig, loadState,
  pinnedJobIds, pruneJobs, retainJobsWhen, saveState, stateBase, stateFilePath, stateRoot, updatePluginConfig, updateState, upsertJob,
  upsertJobIn, workspaceStatesWith, type JobData,
} from "../../../plugins/opencode/src/lib/state.ts";
import { isolatedData, tempDir, withEnv } from "./harness.ts";

const BUMP = fileURLToPath(new URL("./fixtures/bump.ts", import.meta.url));

test("the data root follows the documented priority", (t) => {
  withEnv(t, { OPENCODE_COMPANION_DATA: "/explicit", CLAUDE_PLUGIN_DATA: "/x/opencode-data" });
  assert.equal(dataRoot(), "/explicit");
  withEnv(t, { OPENCODE_COMPANION_DATA: undefined });
  assert.equal(dataRoot(), "/x/opencode-data");
  withEnv(t, { CLAUDE_PLUGIN_DATA: "/x/codex-data" });
  assert.equal(dataRoot(), path.join(os.tmpdir(), "opencode-companion"));
  withEnv(t, { CLAUDE_PLUGIN_DATA: undefined });
  assert.equal(dataRoot(), path.join(os.tmpdir(), "opencode-companion"));
  assert.equal(stateBase(), path.join(dataRoot(), "state"));
});

test("each workspace gets its own state directory", (t) => {
  isolatedData(t);
  assert.notEqual(stateRoot("/a"), stateRoot("/b"));
  assert.equal(stateRoot("/a"), stateRoot("/a"));
  assert.equal(stateFilePath("/a"), path.join(stateRoot("/a"), "state.json"));
  assert.equal(jobLogPath("/a", "j1"), path.join(stateRoot("/a"), "jobs", "j1.log"));
  assert.equal(jobDataPath("/a", "j1"), path.join(stateRoot("/a"), "jobs", "j1.json"));
  assert.equal(jobReportPath("/a", "j1"), path.join(stateRoot("/a"), "jobs", "j1.report.md"));
});

test("a missing or damaged state file loads as empty and updates keep the damaged copy aside", (t) => {
  isolatedData(t);
  assert.deepEqual(loadState("/w"), { config: {}, jobs: [] });
  const file = stateFilePath("/w");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "{broken");
  assert.deepEqual(loadState("/w"), { config: {}, jobs: [] });
  updateState("/w", (state) => {
    state["counter"] = 1;
  });
  assert.equal(loadState("/w")["counter"], 1);
  const aside = fs.readdirSync(path.dirname(file)).filter((name) => name.includes(".corrupt-"));
  assert.equal(aside.length, 1);
  assert.equal(fs.readFileSync(path.join(path.dirname(file), aside[0] ?? ""), "utf8"), "{broken");
});

test("saveState records the workspace and listWorkspaceStates reads every recorded workspace", (t) => {
  isolatedData(t);
  assert.deepEqual(listWorkspaceStates(), []);
  saveState("/one", { jobs: [{ id: "a" }] });
  saveState("/two", {});
  const legacy = path.join(stateBase(), "legacy");
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, "state.json"), JSON.stringify({ jobs: [{ id: "old" }] }));
  fs.writeFileSync(path.join(stateBase(), "stray.txt"), "x");
  const states = listWorkspaceStates().sort((a, b) => a.workspace.localeCompare(b.workspace));
  assert.deepEqual(states, [{ workspace: "/one", jobs: [{ id: "a" }] }, { workspace: "/two", jobs: [] }]);
});

test("workspaceStatesWith puts the current workspace first, even without a state", (t) => {
  isolatedData(t);
  saveState("/one", { jobs: [{ id: "a" }] });
  saveState("/two", { jobs: [{ id: "b" }] });
  assert.equal(workspaceStatesWith("/two")[0]?.workspace, "/two");
  assert.equal(workspaceStatesWith("/two").length, 2);
  const fresh = workspaceStatesWith("/three");
  assert.deepEqual(fresh[0], { workspace: "/three", jobs: [] });
  assert.equal(fresh.length, 3);
});

test("plugin config updates keep earlier settings and ignore a non-object file", (t) => {
  const dir = isolatedData(t);
  assert.deepEqual(loadPluginConfig(), {});
  updatePluginConfig((config) => {
    config["a"] = 1;
  });
  updatePluginConfig((config) => {
    config["b"] = 2;
  });
  assert.deepEqual(loadPluginConfig(), { a: 1, b: 2 });
  fs.writeFileSync(path.join(dir, "config.json"), "[1]");
  assert.deepEqual(loadPluginConfig(), {});
});

test("job ids start with their type and differ between calls", () => {
  const first = generateJobId("task");
  assert.match(first, /^task-[0-9a-z]+-[0-9a-f]{8}$/);
  assert.notEqual(first, generateJobId("task"));
});

test("upsertJobIn adds a job, then merges later updates into it", () => {
  const state: { jobs?: JobData[] } = {};
  upsertJobIn(state, { id: "a", status: "running" }, "t1");
  upsertJobIn(state, { id: "a", phase: "editing" }, "t2");
  assert.deepEqual(state.jobs, [{ id: "a", status: "running", phase: "editing", createdAt: "t1", updatedAt: "t2" }]);
});

test("jobLimit reads the workspace override, then the global setting, else the default", (t) => {
  isolatedData(t);
  assert.equal(jobLimit({}), 50);
  updatePluginConfig((config) => {
    config["retention"] = { maxJobs: 7 };
  });
  assert.equal(jobLimit({}), 7);
  assert.equal(jobLimit({ settings: { retention: { maxJobs: 3 } } }), 3);
  assert.equal(jobLimit({ settings: { retention: { maxJobs: 0 } } }), Infinity);
  assert.equal(jobLimit({ settings: { retention: { maxJobs: -1 } } }), 50);
  assert.equal(jobLimit({ settings: { retention: { maxJobs: 1.5 } } }), 50);
  assert.equal(jobLimit({ settings: { retention: { maxJobs: "9" } } }), 50);
});

test("pruning drops the oldest unpinned jobs but keeps active jobs, worktrees and parents", (t) => {
  const dir = tempDir(t);
  const jobs: JobData[] = [
    { id: "active", status: "running", updatedAt: "2020-01-01T00:00:00Z" },
    { id: "parent", status: "completed", updatedAt: "2020-01-02T00:00:00Z" },
    { id: "child", status: "completed", parentJobId: "parent", worktree: { path: dir }, updatedAt: "2020-01-03T00:00:00Z" },
    { id: "gone-worktree", status: "completed", worktree: { path: path.join(dir, "missing") }, updatedAt: "2020-01-04T00:00:00Z" },
    { id: "old", status: "completed", updatedAt: "2021-01-01T00:00:00Z" },
    { id: "new", status: "completed", updatedAt: "2022-01-01T00:00:00Z" },
    { id: "nodate", status: "completed" },
    { id: "numeric", status: "completed", updatedAt: 1_700_000_000_000 },
    { id: "bad-date", status: "completed", updatedAt: "not a date" },
  ];
  assert.equal(pruneJobs(jobs, 20), jobs);
  const kept = pruneJobs(jobs, 5).map((job) => job.id);
  assert.deepEqual(kept.sort(), ["active", "child", "new", "numeric", "parent"].sort());
  assert.equal(pruneJobs(jobs, 0).length, 3);
  assert.deepEqual([...pinnedJobIds(jobs)].sort(), ["active", "child", "parent"]);
  assert.equal(isPinnedJob({ id: "x", worktree: { path: "" } }), false);
  assert.equal(isPinnedJob({ id: "x", worktree: "not-a-record" }), false);
});

test("pinnedJobIds survives a parent cycle and a missing parent", () => {
  const jobs: JobData[] = [
    { id: "a", status: "running", parentJobId: "b" },
    { id: "b", status: "completed", parentJobId: "a" },
    { id: "c", status: "running", parentJobId: "pruned" },
  ];
  assert.deepEqual([...pinnedJobIds(jobs)].sort(), ["a", "b", "c"]);
});

test("retainJobsWhen keeps the jobs a predicate holds for, and one predicate counts once", (t) => {
  isolatedData(t);
  const retain = (job: JobData): boolean => job["keep"] === true;
  retainJobsWhen(retain);
  retainJobsWhen(retain);
  assert.equal(isPinnedJob({ id: "k", keep: true }), true);
  assert.equal(isPinnedJob({ id: "k" }), false);
  assert.equal(pruneJobs([{ id: "k", keep: true }, { id: "x" }, { id: "y" }], 1).some((job) => job.id === "k"), true);
});

test("upsertJob prunes to the workspace limit", (t) => {
  isolatedData(t);
  saveState("/w", { settings: { retention: { maxJobs: 2 } } });
  for (const id of ["a", "b", "c"]) upsertJob("/w", { id, status: "completed" });
  assert.equal(loadState("/w").jobs?.length, 2);
});

test("parallel companions never lose each other's updates", async (t) => {
  isolatedData(t);
  const workers = 4;
  const rounds = 8;
  const runs = Array.from({ length: workers }, (_, index) => runCommand(process.execPath, [
    "--experimental-strip-types", "--disable-warning=ExperimentalWarning", BUMP, "/shared", String(rounds), `w${index}`,
  ], { env: { OPENCODE_COMPANION_DATA: dataRoot() } }));
  for (const result of await Promise.all(runs)) assert.equal(result.exitCode, 0, result.stderr);
  const state = loadState("/shared");
  assert.equal(state["counter"], workers * rounds);
  assert.equal(state.jobs?.length, workers * rounds);
  assert.equal(new Set(state.jobs?.map((job) => job.id)).size, workers * rounds);
});

