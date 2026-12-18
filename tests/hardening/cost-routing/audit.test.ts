import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  appendAudit, auditEntry, auditLogPath, costOf, readAudit, recordAudit, spentSince, startOfDay, totalCostUSD,
} from "../../../plugins/opencode/src/lib/audit.ts";
import { stateBase, upsertJob } from "../../../plugins/opencode/src/lib/state.ts";
import { field } from "../../support.ts";
import { dataDir, tmpWorkspace, writeText } from "./fixtures/env.ts";

const TOKENS = { input: 1, output: 2, reasoning: 3, cacheRead: 4, cacheWrite: 5 };

describe("auditEntry", () => {
  it("reads every field of a finished job", () => {
    const entry = auditEntry({
      id: "task-1", type: "task", title: "Fix", workspace: "/w", model: "p/m", agent: "build", status: "completed",
      stopReason: "budget: x", createdAt: "2026-05-01T10:00:00.000Z", completedAt: "2026-05-01T10:00:05.000Z",
      usage: { costUSD: 0.5, tokens: TOKENS, steps: 3 }, filesChanged: { files: ["a.ts"] }, parentJobId: "task-0", opencodeSessionId: "ses_1",
    });
    assert.deepEqual(entry, {
      ts: "2026-05-01T10:00:05.000Z", jobId: "task-1", type: "task", title: "Fix", workspace: "/w", model: "p/m", agent: "build",
      outcome: "completed", stopReason: "budget: x", costUSD: 0.5, tokens: TOKENS, steps: 3, files: ["a.ts"], durationMs: 5_000,
      parentJobId: "task-0", opencodeSessionId: "ses_1",
    });
  });

  it("uses safe defaults for an empty job", () => {
    const before = Date.now();
    const entry = auditEntry({});
    assert.ok(Date.parse(entry.ts) >= before - 1);
    assert.equal(entry.costUSD, 0);
    assert.equal(entry.tokens, null);
    assert.equal(entry.steps, null);
    assert.deepEqual(entry.files, []);
    assert.equal(entry.durationMs, null);
    assert.equal(entry.jobId, null);
  });

  it("drops malformed usage, tokens and files", () => {
    const entry = auditEntry({
      usage: { costUSD: "1", tokens: { input: 1 }, steps: "2" }, filesChanged: { files: [1, 2] }, createdAt: "garbage", completedAt: "2026-05-01T10:00:00.000Z",
    });
    assert.equal(entry.costUSD, 0);
    assert.equal(entry.tokens, null);
    assert.equal(entry.steps, null);
    assert.deepEqual(entry.files, []);
    assert.equal(entry.durationMs, null);
  });

  it("has no duration when only one timestamp is there", () => {
    assert.equal(auditEntry({ createdAt: "2026-05-01T10:00:00.000Z" }).durationMs, null);
    assert.equal(auditEntry({ completedAt: "2026-05-01T10:00:00.000Z" }).durationMs, null);
  });

  it("ignores a filesChanged that is not a record or has no list", () => {
    assert.deepEqual(auditEntry({ filesChanged: ["a"] }).files, []);
    assert.deepEqual(auditEntry({ filesChanged: {} }).files, []);
    assert.deepEqual(auditEntry({ usage: "x" }).files, []);
  });
});

describe("cost helpers", () => {
  it("counts a cost that is not a number as zero", () => {
    assert.equal(costOf({ ts: "t", costUSD: "2" }), 2);
    assert.equal(costOf({ ts: "t", costUSD: "abc" }), 0);
    assert.equal(costOf({ ts: "t", costUSD: null }), 0);
    assert.equal(costOf({ ts: "t" }), 0);
    assert.equal(totalCostUSD([{ ts: "a", costUSD: 1 }, { ts: "b", costUSD: "x" }, { ts: "c", costUSD: 0.5 }]), 1.5);
    assert.equal(totalCostUSD([]), 0);
  });

  it("finds local midnight", () => {
    const noon = new Date(2026, 5, 15, 12, 30).getTime();
    assert.equal(startOfDay(noon), new Date(2026, 5, 15).getTime());
    assert.equal(startOfDay(new Date(2026, 5, 15, 0, 0, 0).getTime()), new Date(2026, 5, 15).getTime());
    assert.equal(startOfDay(new Date(2026, 5, 15, 23, 59, 59, 999).getTime()), new Date(2026, 5, 15).getTime());
    assert.ok(Math.abs(startOfDay() - startOfDay(Date.now())) <= 86_400_000);
  });
});

describe("appendAudit", () => {
  it("creates the log and appends one JSON line per call", (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    assert.equal(appendAudit(workspace, { usage: { costUSD: 1 }, completedAt: "2026-05-01T10:00:00.000Z" }), true);
    assert.equal(appendAudit(workspace, { usage: { costUSD: 2 }, completedAt: "2026-05-01T11:00:00.000Z" }), true);
    const lines = fs.readFileSync(auditLogPath(workspace), "utf8").trim().split("\n");
    assert.equal(lines.length, 2);
    const parsed = lines.map((line): unknown => JSON.parse(line));
    assert.equal(field(parsed[1], "costUSD"), 2);
    assert.equal(field(parsed[0], "workspace"), workspace);
  });

  it("never throws when the log cannot be written", (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    writeText(auditLogPath(workspace) + "/blocker", "x");
    assert.equal(appendAudit(workspace, { usage: { costUSD: 1 } }), false);
  });
});

describe("recordAudit", () => {
  it("writes a finished job once", (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    upsertJob(workspace, { id: "task-1", type: "task", status: "completed", usage: { costUSD: 0.25 }, completedAt: "2026-05-01T10:00:00.000Z" });
    assert.equal(recordAudit(workspace, "task-1"), true);
    assert.equal(recordAudit(workspace, "task-1"), false);
    const entries = readAudit({ workspace });
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.["jobId"], "task-1");
  });

  it("does nothing for a job that is not stored", (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    assert.equal(recordAudit(workspace, "task-missing"), false);
    assert.deepEqual(readAudit({ workspace }), []);
  });

  it("does not mark a job as audited when the line cannot be written", (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    upsertJob(workspace, { id: "task-1", type: "task", status: "completed", completedAt: "2026-05-01T10:00:00.000Z" });
    writeText(auditLogPath(workspace) + "/blocker", "x");
    assert.equal(recordAudit(workspace, "task-1"), false);
  });
});

describe("readAudit", () => {
  const line = (ts: string, costUSD: number): string => JSON.stringify({ ts, costUSD });

  it("is empty for a workspace without a log", (t) => {
    dataDir(t);
    assert.deepEqual(readAudit({ workspace: tmpWorkspace(t) }), []);
  });

  it("is empty for every workspace when there is no state folder", (t) => {
    dataDir(t);
    assert.deepEqual(readAudit(), []);
    assert.equal(spentSince(0), 0);
  });

  it("skips blank lines, bad JSON, non-objects and lines without a text timestamp", (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    writeText(auditLogPath(workspace), [
      line("2026-05-01T10:00:00.000Z", 1), "", "   ", "{not json", "[1,2]", "42", "null", JSON.stringify({ ts: 5, costUSD: 1 }), JSON.stringify({ costUSD: 1 }),
      line("2026-05-01T12:00:00.000Z", 2),
    ].join("\r\n"));
    assert.deepEqual(readAudit({ workspace }).map((entry) => entry["costUSD"]), [1, 2]);
  });

  it("filters by half-open time range", (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    writeText(auditLogPath(workspace), [line("2026-05-01T10:00:00.000Z", 1), line("2026-05-01T11:00:00.000Z", 2), line("2026-05-01T12:00:00.000Z", 4)].join("\n"));
    const from = Date.parse("2026-05-01T10:00:00.000Z");
    const to = Date.parse("2026-05-01T12:00:00.000Z");
    assert.deepEqual(readAudit({ workspace, sinceMs: from, untilMs: to }).map((e) => e["costUSD"]), [1, 2]);
    assert.deepEqual(readAudit({ workspace, sinceMs: from + 1 }).map((e) => e["costUSD"]), [2, 4]);
    assert.deepEqual(readAudit({ workspace, untilMs: from }), []);
  });

  it("reads every workspace's log, ignoring stray files and folders without a log", (t) => {
    dataDir(t);
    const a = tmpWorkspace(t);
    const b = tmpWorkspace(t);
    const now = new Date().toISOString();
    appendAudit(a, { usage: { costUSD: 1 }, completedAt: now });
    appendAudit(b, { usage: { costUSD: 2 }, completedAt: now });
    fs.mkdirSync(path.join(stateBase(), "empty-workspace"), { recursive: true });
    writeText(path.join(stateBase(), "stray.txt"), "x");
    assert.equal(readAudit().length, 2);
    assert.equal(spentSince(0), 3);
    assert.equal(spentSince(Date.now() + 60_000), 0);
  });
});
