import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { setConfigValue } from "../../../plugins/opencode/src/lib/config.ts";
import {
  autoPrune, hasState, planPrune, pruneWorkspace, removeJobFiles, retentionFor, retentionOf, selectJobsToKeep,
} from "../../../plugins/opencode/src/lib/prune.ts";
import { loadState, saveState, stateRoot, upsertJob, type JobData } from "../../../plugins/opencode/src/lib/state.ts";
import { CONFIG_DEFAULTS } from "../../../plugins/opencode/src/core/domain/config.ts";
import { tmp, withEnv } from "./helpers.ts";

const DAY = 86_400_000;
const NOW = Date.parse("2026-06-15T12:00:00Z");
const ago = (days: number): string => new Date(NOW - days * DAY).toISOString();
const done = (id: string, days: number, extra: JobData = { id }): JobData => ({ status: "completed", completedAt: ago(days), updatedAt: ago(days), ...extra, id });

function workspace(t: Parameters<typeof tmp>[0]): string {
  withEnv(t, { OPENCODE_COMPANION_DATA: tmp(t, "prune-data") });
  return tmp(t, "prune-ws");
}

function writeJobFile(ws: string, name: string, bytes: number, ageMs = 0): string {
  const dir = path.join(stateRoot(ws), "jobs");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, Buffer.alloc(bytes));
  const time = new Date(Date.now() - ageMs);
  fs.utimesSync(file, time, time);
  return file;
}

describe("selectJobsToKeep", () => {
  const jobs = [done("a", 1), done("b", 10), done("c", 40), { id: "d", status: "running", updatedAt: ago(90) }];

  it("keeps everything without limits", () => {
    assert.equal(selectJobsToKeep(jobs, { now: NOW }), jobs);
    assert.equal(selectJobsToKeep(jobs, { days: 0, maxJobs: 0, now: NOW }).length, 4);
  });

  it("drops jobs older than the days, but never an active one", () => {
    assert.deepEqual(selectJobsToKeep(jobs, { days: 30, now: NOW }).map((job) => job.id), ["a", "b", "d"]);
    assert.deepEqual(selectJobsToKeep(jobs, { days: 5, now: NOW }).map((job) => job.id), ["a", "d"]);
  });

  it("a job finished exactly at the cut-off is kept", () => {
    assert.deepEqual(selectJobsToKeep([done("edge", 7)], { days: 7, now: NOW }).map((job) => job.id), ["edge"]);
  });

  it("dates a job by completedAt, then updatedAt, then createdAt; an unreadable date counts as the oldest", () => {
    const list: JobData[] = [
      { id: "u", status: "completed", updatedAt: ago(1) },
      { id: "c", status: "completed", createdAt: ago(1) },
      { id: "n", status: "completed" },
      { id: "bad", status: "completed", completedAt: "not a date" },
      { id: "num", status: "completed", completedAt: NOW - DAY },
      { id: "obj", status: "completed", completedAt: { x: 1 } },
    ];
    assert.deepEqual(selectJobsToKeep(list, { days: 3, now: NOW }).map((job) => job.id), ["u", "c", "num"]);
  });

  it("keeps the newest jobs up to the maximum, and the parents of a pinned job", () => {
    const list: JobData[] = [
      done("old", 9), done("mid", 5), done("new", 1),
      { id: "child", status: "running", parentJobId: "old", updatedAt: ago(0) },
    ];
    const kept = selectJobsToKeep(list, { maxJobs: 2, now: NOW }).map((job) => job.id);
    assert.deepEqual(kept.sort(), ["child", "old"]);
  });

  it("applies days first, then the maximum", () => {
    const kept = selectJobsToKeep([done("a", 1), done("b", 2), done("c", 3), done("d", 50)], { days: 10, maxJobs: 2, now: NOW });
    assert.deepEqual(kept.map((job) => job.id), ["a", "b"]);
  });
});

describe("retention", () => {
  it("takes the setting, with flags over it, and 0 for unset", () => {
    const config = { retention: { days: 7, maxJobs: 5 } };
    assert.deepEqual(retentionOf(config), { days: 7, maxJobs: 5 });
    assert.deepEqual(retentionOf(config, { days: 1 }), { days: 1, maxJobs: 5 });
    assert.deepEqual(retentionOf(config, { maxJobs: 0 }), { days: 7, maxJobs: 0 });
    assert.deepEqual(retentionOf({ retention: {} }), { days: 0, maxJobs: 0 });
    assert.deepEqual(retentionOf({ retention: CONFIG_DEFAULTS.retention }), { days: CONFIG_DEFAULTS.retention.days ?? 0, maxJobs: CONFIG_DEFAULTS.retention.maxJobs ?? 0 });
  });

  it("reads the workspace's configured retention", (t) => {
    const ws = workspace(t);
    setConfigValue(ws, "retention.days", 3);
    assert.equal(retentionFor(ws).days, 3);
    assert.equal(retentionFor(ws, { days: 9 }).days, 9);
  });
});

describe("planPrune and removeJobFiles", () => {
  it("lists the dropped job IDs in order", () => {
    const state = { jobs: [done("a", 1), done("b", 40), done("c", 50)] };
    const plan = planPrune(state, { days: 30, now: NOW });
    assert.deepEqual(plan.kept.map((job) => job.id), ["a"]);
    assert.deepEqual(plan.removedJobs, ["b", "c"]);
    assert.deepEqual(planPrune({}, { now: NOW }), { kept: [], removedJobs: [] });
  });

  it("without a plan, only old orphan files go", (t) => {
    const ws = workspace(t);
    const fresh = writeJobFile(ws, "fresh.log", 4);
    const old = writeJobFile(ws, "orphan.log", 10, 2 * 3_600_000);
    const report = removeJobFiles(ws, null, { dryRun: false, now: Date.now() });
    assert.deepEqual({ ...report, workspace: "" }, { workspace: "", removedJobs: [], removedFiles: 1, freedBytes: 10, keptJobs: 0, dryRun: false });
    assert.equal(fs.existsSync(old), false);
    assert.equal(fs.existsSync(fresh), true);
  });

  it("a dropped job's files go at once, whatever their age; a kept job's files stay", (t) => {
    const ws = workspace(t);
    const dropped = [writeJobFile(ws, "gone.log", 3), writeJobFile(ws, "gone.json", 5), writeJobFile(ws, "gone.report.md", 7)];
    const kept = writeJobFile(ws, "keep.log", 11, 5 * 3_600_000);
    const plan = { kept: [done("keep", 1)], removedJobs: ["gone"] };
    const report = removeJobFiles(ws, plan, { dryRun: false, now: Date.now() });
    assert.equal(report.removedFiles, 3);
    assert.equal(report.freedBytes, 15);
    assert.equal(report.keptJobs, 1);
    assert.ok(dropped.every((file) => !fs.existsSync(file)));
    assert.ok(fs.existsSync(kept));
  });

  it("a dry run counts the files and removes none", (t) => {
    const ws = workspace(t);
    const file = writeJobFile(ws, "gone.log", 3);
    const report = removeJobFiles(ws, { kept: [], removedJobs: ["gone"] }, { dryRun: true, now: Date.now() });
    assert.equal(report.removedFiles, 1);
    assert.equal(report.dryRun, true);
    assert.ok(fs.existsSync(file));
  });

  it("ignores folders in the jobs folder and a missing jobs folder", (t) => {
    const ws = workspace(t);
    assert.equal(removeJobFiles(ws, null, { dryRun: false, now: Date.now() }).removedFiles, 0);
    fs.mkdirSync(path.join(stateRoot(ws), "jobs", "sub.d"), { recursive: true });
    assert.equal(removeJobFiles(ws, null, { dryRun: false, now: Date.now() + 10 * 3_600_000 }).removedFiles, 0);
  });
});

describe("pruneWorkspace", () => {
  it("is a no-op report for a workspace without state, and removes old orphans", (t) => {
    const ws = workspace(t);
    assert.equal(hasState(ws), false);
    const report = pruneWorkspace(ws, { days: 1, now: NOW });
    assert.deepEqual(report, { workspace: ws, removedJobs: [], removedFiles: 0, freedBytes: 0, keptJobs: 0, dryRun: false });
  });

  it("drops the jobs and files beyond the limits and saves the kept jobs", (t) => {
    const ws = workspace(t);
    saveState(ws, { jobs: [done("new", 1), done("old", 60), { id: "run", status: "running", updatedAt: ago(90) }] });
    const oldLog = writeJobFile(ws, "old.log", 8);
    const newLog = writeJobFile(ws, "new.log", 2);
    const report = pruneWorkspace(ws, { days: 30, now: NOW });
    assert.deepEqual(report.removedJobs, ["old"]);
    assert.equal(report.removedFiles, 1);
    assert.equal(report.freedBytes, 8);
    assert.equal(report.keptJobs, 2);
    assert.deepEqual(loadState(ws).jobs?.map((job) => job.id), ["new", "run"]);
    assert.equal(fs.existsSync(oldLog), false);
    assert.equal(fs.existsSync(newLog), true);
  });

  it("a dry run reports the same and changes nothing", (t) => {
    const ws = workspace(t);
    saveState(ws, { jobs: [done("new", 1), done("old", 60)] });
    const oldLog = writeJobFile(ws, "old.log", 8);
    const report = pruneWorkspace(ws, { days: 30, dryRun: true, now: NOW });
    assert.deepEqual(report.removedJobs, ["old"]);
    assert.equal(report.dryRun, true);
    assert.equal(loadState(ws).jobs?.length, 2);
    assert.ok(fs.existsSync(oldLog));
  });

  it("without limits it keeps every job", (t) => {
    const ws = workspace(t);
    saveState(ws, { jobs: [done("a", 100), done("b", 200)] });
    assert.equal(pruneWorkspace(ws, { now: NOW }).removedJobs.length, 0);
  });
});

describe("autoPrune", () => {
  it("prunes with the configured retention, stamps prunedAt and skips for an hour", (t) => {
    const ws = workspace(t);
    saveState(ws, { jobs: [done("new", 1), done("old", 60)] });
    setConfigValue(ws, "retention.days", 30);
    const first = autoPrune(ws, NOW);
    assert.deepEqual(first?.removedJobs, ["old"]);
    assert.equal(loadState(ws)["prunedAt"], new Date(NOW).toISOString());
    assert.equal(autoPrune(ws, NOW + 3_599_000), null);
    assert.notEqual(autoPrune(ws, NOW + 3_600_000), null);
  });

  it("treats an unreadable prunedAt as never pruned", (t) => {
    const ws = workspace(t);
    saveState(ws, { jobs: [], prunedAt: "garbage" });
    assert.notEqual(autoPrune(ws, NOW), null);
    saveState(ws, { jobs: [], prunedAt: 12 });
    assert.notEqual(autoPrune(ws, NOW), null);
  });

  it("never throws: a state it cannot update gives null", (t) => {
    const ws = workspace(t);
    upsertJob(ws, { id: "x" });
    const stateFile = path.join(stateRoot(ws), "state.json");
    fs.rmSync(stateFile, { force: true });
    fs.mkdirSync(stateFile);
    assert.equal(autoPrune(ws, NOW), null);
  });

  it("never throws: a corrupt state file gives null or a report", (t) => {
    const ws = workspace(t);
    upsertJob(ws, { id: "x" });
    fs.writeFileSync(path.join(stateRoot(ws), "state.json"), "{", "utf8");
    assert.doesNotThrow(() => autoPrune(ws, NOW));
  });
});
