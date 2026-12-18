import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createTmpDir, cleanupTmpDir } from "./helpers.mjs";
import { jsonField, storedJobs } from "./support.ts";
import { runCommand } from "../plugins/opencode/src/lib/process.ts";
import { writeJson } from "../plugins/opencode/src/lib/fs.ts";
import { withFileLock } from "../plugins/opencode/src/lib/file-lock.ts";
import {
  upsertJob, updateState, stateRoot, loadPluginConfig, updatePluginConfig,
} from "../plugins/opencode/src/lib/state.ts";

const STATE_MODULE = pathToFileURL(path.resolve("plugins/opencode/src/lib/state.ts")).href;
const FS_MODULE = pathToFileURL(path.resolve("plugins/opencode/src/lib/fs.ts")).href;

let dataDir = "";
let savedData: string | undefined;

beforeEach(() => {
  dataDir = createTmpDir("opencode-concurrency");
  savedData = process.env["OPENCODE_COMPANION_DATA"];
  process.env["OPENCODE_COMPANION_DATA"] = dataDir;
});

afterEach(() => {
  if (savedData === undefined) delete process.env["OPENCODE_COMPANION_DATA"];
  else process.env["OPENCODE_COMPANION_DATA"] = savedData;
  cleanupTmpDir(dataDir);
});

/** Run a module script in a separate process with the shared data directory. */
function runScript(name: string, source: string, args: ReadonlyArray<string> = []) {
  const file = path.join(dataDir, name);
  fs.writeFileSync(file, source);
  return runCommand(process.execPath, [...process.execArgv, file, ...args], {
    env: { ...process.env, OPENCODE_COMPANION_DATA: dataDir },
  });
}

const WRITER = `
import { upsertJob } from "${STATE_MODULE}";
const [writer, count, ...workspaces] = process.argv.slice(2);
for (let i = 0; i < Number(count); i++) {
  for (const workspace of workspaces) {
    const id = "task-" + writer + "-" + i;
    upsertJob(workspace, { id, type: "task", status: "running", workspace });
    upsertJob(workspace, { id, phase: "investigating" });
  }
}
`;

const READER = `
import { readJsonDetailed } from "${FS_MODULE}";
const [file, ms] = process.argv.slice(2);
const end = Date.now() + Number(ms);
let reads = 0, invalid = 0;
while (Date.now() < end) {
  const read = readJsonDetailed(file);
  if (read.exists) { reads++; if (!("data" in read) || !Array.isArray(read.data.jobs)) invalid++; }
}
console.log(JSON.stringify({ reads, invalid }));
`;

describe("parallel companions", () => {
  it("lose no job updates when many processes write the same and different workspaces", async () => {
    const writers = 8;
    const perWriter = 10;
    const [first, second] = ["/parallel/a", "/parallel/b"] as const;
    const workspaces = [first, second];
    upsertJob(first, { id: "seed", type: "task", status: "running" });
    const reader = runScript("reader.mjs", READER, [path.join(stateRoot(first), "state.json"), "3000"]);
    const results = await Promise.all(Array.from({ length: writers }, (_, w) =>
      runScript(`writer-${w}.mjs`, WRITER, [String(w), String(perWriter), ...workspaces])));
    for (const result of results) assert.equal(result.exitCode, 0, result.stderr);

    for (const workspace of workspaces) {
      const jobs = storedJobs(workspace);
      const ids = new Set(jobs.map((job) => job.id));
      for (let w = 0; w < writers; w++) {
        for (let i = 0; i < perWriter; i++) {
          assert.ok(ids.has(`task-${w}-${i}`), `${workspace} kept task-${w}-${i}`);
        }
      }
      assert.ok(jobs.filter((job) => job.id.startsWith("task-")).every((job) => job.phase === "investigating"),
        "every second update landed too");
      assert.ok(jobs.length > 50, "running jobs are never pruned");
    }

    const read = await reader;
    assert.equal(read.exitCode, 0, read.stderr);
    const reads = jsonField(read.stdout, "reads");
    const invalid = jsonField(read.stdout, "invalid");
    assert.ok(typeof reads === "number" && reads > 0);
    assert.equal(invalid, 0, "a reader never sees a partial state file");
    const leftovers = fs.readdirSync(stateRoot(first)).filter((name) => name !== "state.json");
    assert.deepEqual(leftovers, [], "no temporary or lock files are left behind");
  });

  it("the plugin config keeps concurrent updates too", async () => {
    const source = `
import { updatePluginConfig } from "${STATE_MODULE}";
const key = process.argv[2];
for (let i = 0; i < 20; i++) updatePluginConfig((config) => { config[key + i] = i; });
`;
    const results = await Promise.all(["a", "b", "c", "d"].map((key) =>
      runScript(`config-${key}.mjs`, source, [key])));
    for (const result of results) assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(Object.keys(loadPluginConfig()).length, 80);
  });
});

describe("state lock", () => {
  it("removes a lock left by a process that died", () => {
    const workspace = "/stale/lock";
    const lock = path.join(stateRoot(workspace), "state.json.lock");
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, "999999");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    const started = Date.now();
    upsertJob(workspace, { id: "after-stale", status: "running" });
    assert.ok(Date.now() - started < 5_000);
    assert.equal(storedJobs(workspace)[0]?.id, "after-stale");
    assert.equal(fs.existsSync(lock), false);
  });

  it("serializes holders and releases the lock when the holder throws", () => {
    const lock = path.join(dataDir, "x.lock");
    assert.throws(() => withFileLock(lock, () => { throw new Error("boom"); }), /boom/);
    assert.equal(fs.existsSync(lock), false);
    assert.equal(withFileLock(lock, () => fs.readFileSync(lock, "utf8")), String(process.pid));
  });
});

describe("state file safety", () => {
  it("moves a corrupt state file aside instead of silently replacing it", () => {
    const workspace = "/corrupt/state";
    const file = path.join(stateRoot(workspace), "state.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{ not json");
    upsertJob(workspace, { id: "fresh", status: "running" });
    assert.deepEqual(storedJobs(workspace).map((job) => job.id), ["fresh"]);
    const kept = fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith("state.json.corrupt-"));
    assert.equal(kept.length, 1);
    assert.equal(fs.readFileSync(path.join(path.dirname(file), kept[0] ?? ""), "utf8"), "{ not json");
  });

  it("prunes only finished jobs beyond the limit", () => {
    const workspace = "/prune";
    updateState(workspace, (state) => {
      state.jobs = [
        ...Array.from({ length: 60 }, (_, i) => ({ id: `done-${i}`, status: "completed", updatedAt: new Date(1_000 + i).toISOString() })),
        ...Array.from({ length: 5 }, (_, i) => ({ id: `run-${i}`, status: "running", updatedAt: new Date(0).toISOString() })),
      ];
    });
    upsertJob(workspace, { id: "new", status: "completed" });
    const ids = storedJobs(workspace).map((job) => job.id);
    assert.equal(ids.length, 50);
    for (let i = 0; i < 5; i++) assert.ok(ids.includes(`run-${i}`));
    assert.ok(ids.includes("new"));
    assert.ok(ids.includes("done-59"));
    assert.ok(!ids.includes("done-0"), "the oldest finished job goes first");
  });

  it("writeJson replaces the file and leaves no temporary file", () => {
    const file = path.join(dataDir, "deep", "x.json");
    writeJson(file, { a: 1 });
    writeJson(file, { a: 2 });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { a: 2 });
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ["x.json"]);
  });

  it("updatePluginConfig keeps existing keys", () => {
    updatePluginConfig((config) => { config["model"] = "a/b"; });
    updatePluginConfig((config) => { config["other"] = true; });
    assert.deepEqual(loadPluginConfig(), { model: "a/b", other: true });
  });
});
