import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import {
  dataRoot, generateJobId, isPinnedJob, jobDataPath, jobLimit, jobLogPath, jobReportPath, listWorkspaceStates, loadPluginConfig, loadState,
  pinnedJobIds, pruneJobs, readStateForUpdate, retainJobsWhen, saveState, stateBase, stateFilePath, stateRoot, updatePluginConfig, updateState,
  upsertJob, upsertJobIn, workspaceStatesWith, type JobData,
} from "../../../plugins/opencode/src/lib/state.ts";
import { ageFile, availableRuntimes, copyLib, FIXTURES, runScript, trickyDir } from "./helpers.ts";

/** Point the companion at a fresh data folder for one test. */
function useData(t: TestContext, env: Readonly<Record<string, string | undefined>> = {}): string {
  const dir = trickyDir(t, "data");
  const names = ["OPENCODE_COMPANION_DATA", "CLAUDE_PLUGIN_DATA"] as const;
  const saved = names.map((name) => [name, process.env[name]] as const);
  process.env["OPENCODE_COMPANION_DATA"] = dir;
  delete process.env["CLAUDE_PLUGIN_DATA"];
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  return dir;
}

const WORKSPACES = ["/work/plain", "C:\\Users\\Ünï Çode\\My Project", "D:/日本語/repo [1]", "/tmp/with space/ñ"];
const job = (id: string, extra: Record<string, unknown> = {}): JobData => ({ id, status: "completed", ...extra });

describe("dataRoot", () => {
  it("prefers OPENCODE_COMPANION_DATA over everything", (t) => {
    const dir = useData(t, { CLAUDE_PLUGIN_DATA: "/x/opencode-data" });
    assert.equal(dataRoot(), dir);
    assert.equal(stateBase(), path.join(dir, "state"));
  });

  it("uses CLAUDE_PLUGIN_DATA only when it names an opencode plugin folder, whatever the case", (t) => {
    useData(t, { OPENCODE_COMPANION_DATA: "" });
    process.env["CLAUDE_PLUGIN_DATA"] = path.join("/plugins", "data", "OpenCode-owner-repo");
    assert.equal(dataRoot(), process.env["CLAUDE_PLUGIN_DATA"]);
    process.env["CLAUDE_PLUGIN_DATA"] = path.join("/plugins", "data", "codex-openai-codex");
    assert.equal(dataRoot(), path.join(os.tmpdir(), "opencode-companion"));
  });

  it("falls back to the temporary folder when nothing is set", (t) => {
    useData(t, { OPENCODE_COMPANION_DATA: undefined });
    assert.equal(dataRoot(), path.join(os.tmpdir(), "opencode-companion"));
  });

  for (const runtime of availableRuntimes()) {
    it(`derives its own folder from an installed plugin path with spaces and unicode (${runtime})`, async (t) => {
      const root = trickyDir(t, "install");
      const lib = copyLib(path.join(root, "plugins", "cache", "owner-repo", "opencode", "3.0.0", "src", "lib"));
      const env = { OPENCODE_COMPANION_DATA: "", CLAUDE_PLUGIN_DATA: path.join(root, "plugins", "data", "codex-other") };
      const result = await runScript(runtime, path.join(FIXTURES, "data-root-probe.ts"), [lib], env);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal(result.stdout.trim(), path.join(root, "plugins", "data", "opencode-owner-repo"));
      const override = await runScript(runtime, path.join(FIXTURES, "data-root-probe.ts"), [lib], { ...env, OPENCODE_COMPANION_DATA: path.join(root, "own data") });
      assert.equal(override.stdout.trim(), path.join(root, "own data"));
    });

    it(`ignores a cache folder that is too shallow to be an install (${runtime})`, async (t) => {
      const root = trickyDir(t, "install");
      const lib = copyLib(path.join(root, "cache", "lib"));
      const env = { OPENCODE_COMPANION_DATA: "", CLAUDE_PLUGIN_DATA: path.join(root, "data", "opencode-x") };
      const result = await runScript(runtime, path.join(FIXTURES, "data-root-probe.ts"), [lib], env);
      assert.equal(result.stdout.trim(), path.join(root, "data", "opencode-x"));
    });
  }
});

describe("state files", () => {
  it("keeps one state folder per workspace path, stable for unicode and spaces", (t) => {
    useData(t);
    const roots = WORKSPACES.map(stateRoot);
    assert.equal(new Set(roots).size, WORKSPACES.length);
    for (const root of roots) assert.match(path.basename(root), /^[0-9a-f]{16}$/);
    assert.equal(stateRoot(WORKSPACES[1] ?? ""), roots[1]);
    assert.equal(stateFilePath("/a"), path.join(stateRoot("/a"), "state.json"));
  });

  it("saves and loads a state for every kind of workspace path", (t) => {
    useData(t);
    for (const workspace of WORKSPACES) {
      saveState(workspace, { jobs: [job(`job-${workspace.length}`)] });
      assert.equal(loadState(workspace).workspace, workspace);
    }
    assert.deepEqual(listWorkspaceStates().map((entry) => entry.workspace).sort(), [...WORKSPACES].sort());
  });

  it("names job files inside the state folder", (t) => {
    useData(t);
    const root = stateRoot("/w");
    assert.equal(jobLogPath("/w", "task-1"), path.join(root, "jobs", "task-1.log"));
    assert.equal(jobDataPath("/w", "task-1"), path.join(root, "jobs", "task-1.json"));
    assert.equal(jobReportPath("/w", "task-1"), path.join(root, "jobs", "task-1.report.md"));
  });

  it("loads an empty state when the file is missing, corrupt or not an object", (t) => {
    useData(t);
    assert.deepEqual(loadState("/w"), { config: {}, jobs: [] });
    fs.mkdirSync(stateRoot("/w"), { recursive: true });
    fs.writeFileSync(stateFilePath("/w"), "{not json");
    assert.deepEqual(loadState("/w"), { config: {}, jobs: [] });
    fs.writeFileSync(stateFilePath("/w"), "[1]");
    assert.deepEqual(loadState("/w"), { config: {}, jobs: [] });
  });
});

describe("updateState", () => {
  it("moves a corrupt state aside before writing a new one, so nothing is lost", (t) => {
    useData(t);
    fs.mkdirSync(stateRoot("/w"), { recursive: true });
    fs.writeFileSync(stateFilePath("/w"), "{half a file");
    const state = updateState("/w", (draft) => {
      draft.jobs = [job("new")];
    });
    assert.deepEqual(state.jobs?.map((entry) => entry.id), ["new"]);
    const saved = fs.readdirSync(stateRoot("/w")).filter((name) => name.startsWith("state.json.corrupt-"));
    assert.equal(saved.length, 1);
    assert.equal(fs.readFileSync(path.join(stateRoot("/w"), saved[0] ?? ""), "utf8"), "{half a file");
  });

  it("treats a state that holds a JSON array as corrupt", (t) => {
    useData(t);
    fs.mkdirSync(stateRoot("/w"), { recursive: true });
    fs.writeFileSync(stateFilePath("/w"), "[]");
    assert.deepEqual(readStateForUpdate("/w"), { config: {}, jobs: [] });
    assert.equal(fs.existsSync(stateFilePath("/w")), false);
  });

  it("releases the lock and keeps the file when the mutator throws", (t) => {
    useData(t);
    saveState("/w", { jobs: [job("keep")] });
    assert.throws(() => updateState("/w", () => {
      throw new Error("mutator failed");
    }), /mutator failed/);
    assert.equal(fs.existsSync(`${stateFilePath("/w")}.lock`), false);
    assert.deepEqual(loadState("/w").jobs?.map((entry) => entry.id), ["keep"]);
  });

  it("breaks the lock of a crashed worker and goes on", (t) => {
    useData(t);
    const lock = `${stateFilePath("/w")}.lock`;
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, "999999999");
    ageFile(lock, 5_000);
    upsertJob("/w", job("after-crash"));
    assert.deepEqual(loadState("/w").jobs?.map((entry) => entry.id), ["after-crash"]);
    assert.equal(fs.existsSync(lock), false);
  });

  it("does not follow a stale temporary file left by a killed writer", (t) => {
    useData(t);
    upsertJob("/w", job("a"));
    fs.writeFileSync(`${stateFilePath("/w")}.4242.dead-writer.tmp`, "{partial");
    upsertJob("/w", job("b"));
    assert.deepEqual(loadState("/w").jobs?.map((entry) => entry.id), ["a", "b"]);
  });
});

describe("plugin config", () => {
  it("round-trips through the lock, and a corrupt file is moved aside", (t) => {
    const dir = useData(t);
    assert.deepEqual(loadPluginConfig(), {});
    updatePluginConfig((config) => {
      config["model"] = "a/b";
    });
    assert.deepEqual(loadPluginConfig(), { model: "a/b" });
    fs.writeFileSync(path.join(dir, "config.json"), "oops");
    assert.deepEqual(loadPluginConfig(), {});
    updatePluginConfig((config) => {
      config["x"] = 1;
    });
    assert.deepEqual(loadPluginConfig(), { x: 1 });
    assert.equal(fs.readdirSync(dir).filter((name) => name.startsWith("config.json.corrupt-")).length, 1);
    assert.equal(fs.existsSync(path.join(dir, "config.json.lock")), false);
  });

  it("loadPluginConfig ignores a config that is not an object", (t) => {
    const dir = useData(t);
    fs.writeFileSync(path.join(dir, "config.json"), "[1,2]");
    assert.deepEqual(loadPluginConfig(), {});
  });
});

describe("listing workspaces", () => {
  it("skips states without a workspace, broken files and plain files", (t) => {
    useData(t);
    upsertJob("/w/one", job("a"));
    const base = stateBase();
    fs.mkdirSync(path.join(base, "legacy"), { recursive: true });
    fs.writeFileSync(path.join(base, "legacy", "state.json"), '{"jobs":[{"id":"x"}]}');
    fs.mkdirSync(path.join(base, "broken"));
    fs.writeFileSync(path.join(base, "broken", "state.json"), "{");
    fs.mkdirSync(path.join(base, "no-jobs"));
    fs.writeFileSync(path.join(base, "no-jobs", "state.json"), '{"workspace":"/w/empty"}');
    fs.writeFileSync(path.join(base, "stray.txt"), "x");
    assert.deepEqual(listWorkspaceStates().map((entry) => [entry.workspace, entry.jobs.length]).sort(), [["/w/empty", 0], ["/w/one", 1]]);
  });

  it("returns nothing before the first state exists", (t) => {
    useData(t);
    assert.deepEqual(listWorkspaceStates(), []);
  });

  it("puts the current workspace first, even without a state", (t) => {
    useData(t);
    upsertJob("/w/one", job("a"));
    upsertJob("/w/two", job("b"));
    const names = (current: string) => workspaceStatesWith(current).map((entry) => [entry.workspace, entry.jobs.length] as const);
    assert.deepEqual(names("/w/two")[0], ["/w/two", 1]);
    assert.deepEqual(names("/w/two").map(([name]) => name).sort(), ["/w/one", "/w/two"]);
    assert.deepEqual(names("/w/new")[0], ["/w/new", 0]);
    assert.deepEqual(names("/w/new").slice(1).sort(), [["/w/one", 1], ["/w/two", 1]]);
  });
});

describe("jobs", () => {
  it("generates ids with the prefix, a base 36 time and 8 hex digits, unique per call", () => {
    const ids = new Set(Array.from({ length: 50 }, () => generateJobId("task")));
    assert.equal(ids.size, 50);
    for (const id of ids) assert.match(id, /^task-[0-9a-z]+-[0-9a-f]{8}$/);
  });

  it("upsertJobIn adds with createdAt and merges into an existing job", () => {
    const state = { jobs: [] as JobData[] };
    upsertJobIn(state, job("a", { n: 1 }), "T1");
    upsertJobIn(state, job("a", { m: 2 }), "T2");
    assert.deepEqual(state.jobs, [{ id: "a", status: "completed", n: 1, m: 2, createdAt: "T1", updatedAt: "T2" }]);
    upsertJobIn({}, job("b"), "T3");
  });

  it("upsertJob creates the jobs list of a state that has none", (t) => {
    useData(t);
    saveState("/w", { config: {} });
    upsertJob("/w", job("a"));
    assert.deepEqual(loadState("/w").jobs?.map((entry) => entry.id), ["a"]);
  });

  describe("limits", () => {
    it("reads retention.maxJobs from the workspace, then the plugin config, else 50; 0 means no limit", (t) => {
      useData(t);
      assert.equal(jobLimit({}), 50);
      assert.equal(jobLimit({ settings: { retention: { maxJobs: 7 } } }), 7);
      assert.equal(jobLimit({ settings: { retention: { maxJobs: 0 } } }), Infinity);
      updatePluginConfig((config) => {
        config["retention"] = { maxJobs: 9 };
      });
      assert.equal(jobLimit({}), 9);
      assert.equal(jobLimit({ settings: { retention: { maxJobs: 7 } } }), 7);
    });

    it("falls back to 50 for values that are not a non-negative integer", (t) => {
      useData(t);
      for (const bad of [-1, 1.5, "3", null, true, {}]) assert.equal(jobLimit({ settings: { retention: { maxJobs: bad } } }), 50);
      for (const raw of ['{"settings":{"retention":"x"}}', '{"settings":"x"}']) {
        fs.mkdirSync(stateRoot("/raw"), { recursive: true });
        fs.writeFileSync(stateFilePath("/raw"), raw);
        assert.equal(jobLimit(loadState("/raw")), 50);
      }
    });
  });

  describe("pruning", () => {
    const at = (id: string, minute: number, extra: Record<string, unknown> = {}) => job(id, { updatedAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(), ...extra });

    it("keeps the newest jobs and drops the oldest first", () => {
      const jobs = [at("old", 1), at("new", 9), at("mid", 5)];
      assert.deepEqual(pruneJobs(jobs, 2, () => false).map((entry) => entry.id), ["new", "mid"]);
      assert.equal(pruneJobs(jobs, 3, () => false), jobs);
    });

    it("never drops pinned jobs or their parents, even beyond the limit", () => {
      const jobs = [at("parent", 1, { status: "completed" }), at("child", 2, { parentJobId: "parent", status: "running" }), at("x", 3), at("y", 4)];
      assert.deepEqual(pruneJobs(jobs, 1).map((entry) => entry.id), ["parent", "child"]);
      assert.deepEqual([...pinnedJobIds(jobs)].sort(), ["child", "parent"]);
    });

    it("treats jobs with a missing or invalid updatedAt as the oldest", () => {
      const jobs = [job("none"), at("a", 3), job("bad", { updatedAt: "not a date" }), job("num", { updatedAt: 5 })];
      assert.deepEqual(pruneJobs(jobs, 1, () => false).map((entry) => entry.id), ["a"]);
    });

    it("handles parent cycles and unknown parents without looping", () => {
      const jobs = [job("a", { parentJobId: "b", status: "running" }), job("b", { parentJobId: "a" }), job("c", { parentJobId: "ghost", status: "queued" })];
      assert.deepEqual([...pinnedJobIds(jobs)].sort(), ["a", "b", "c"]);
    });

    it("pins jobs whose worktree still exists and jobs a retainer holds", (t) => {
      const dir = trickyDir(t, "wt");
      assert.equal(isPinnedJob(job("w", { worktree: { path: dir } })), true);
      assert.equal(isPinnedJob(job("w", { worktree: { path: path.join(dir, "gone") } })), false);
      assert.equal(isPinnedJob(job("w", { worktree: { path: "" } })), false);
      assert.equal(isPinnedJob(job("w", { worktree: "x" })), false);
      assert.equal(isPinnedJob(job("q", { status: "queued" })), true);
      assert.equal(isPinnedJob({ id: "s" }), false);
      const keep = (entry: JobData): boolean => entry.id === "retained-by-test";
      retainJobsWhen(keep);
      retainJobsWhen(keep);
      assert.equal(isPinnedJob(job("retained-by-test")), true);
    });

    it("applies the limit when a job is added", (t) => {
      useData(t);
      saveState("/w", { settings: { retention: { maxJobs: 2 } }, jobs: [at("a", 1), at("b", 2)] });
      upsertJob("/w", job("c"));
      assert.deepEqual(loadState("/w").jobs?.map((entry) => entry.id).sort(), ["b", "c"]);
    });
  });
});
