import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import {
  inputDirectory, readStatusInput, statuslineWith, summarize, type StatuslineSummary,
} from "../../plugins/opencode/src/core/commands/statusline.ts";
import type { AuditEntry } from "../../plugins/opencode/src/core/domain/audit.ts";
import { GLOBAL_SCOPE } from "../../plugins/opencode/src/core/domain/config.ts";
import { jsonField, useDataDir } from "../support.ts";
import { AuditLogLive } from "../../plugins/opencode/src/core/services/AuditLog.ts";
import { auditLogPath, spentSince, startOfDay } from "../../plugins/opencode/src/lib/audit.ts";
import { appendLine } from "../../plugins/opencode/src/lib/fs.ts";
import { createTmpDir } from "../helpers.mjs";
import { job, makeWorld, run, WORKSPACE } from "./fakes.ts";

const OTHER = "/work/other";
const NOW = new Date(2026, 2, 1, 15, 0, 0).getTime();
const YESTERDAY = new Date(2026, 1, 28, 23, 0, 0).toISOString();
const MORNING = new Date(2026, 2, 1, 8, 0, 0).toISOString();

const entry = (fields: Partial<AuditEntry> & Pick<AuditEntry, "ts" | "workspace">): AuditEntry => ({
  jobId: "task-1", type: "task", model: null, agent: null, outcome: "completed", costUSD: 0, tokens: null, steps: null, files: [],
  durationMs: null, opencodeSessionId: null, ...fields,
});

const audit = [
  entry({ ts: YESTERDAY, workspace: WORKSPACE, costUSD: 9 }),
  entry({ ts: MORNING, workspace: WORKSPACE, jobId: "task-a", costUSD: 0.25 }),
  entry({ ts: MORNING, workspace: WORKSPACE, jobId: "task-b", outcome: "failed", costUSD: 0.5 }),
  entry({ ts: MORNING, workspace: WORKSPACE, jobId: null, type: "gate", costUSD: 0.125 }),
  entry({ ts: MORNING, workspace: OTHER, jobId: "task-c", costUSD: 1 }),
];

const states = {
  [WORKSPACE]: { jobs: [
    job({ id: "task-live", status: "running", pid: 11 }),
    job({ id: "task-dead", status: "running", pid: 12 }),
    job({ id: "task-queued", status: "queued" }),
    job({ id: "task-done", status: "completed", pid: 13 }),
  ] },
  [OTHER]: { jobs: [job({ id: "task-other", status: "running", pid: 21 })] },
};

const at = <A, E, R>(program: Effect.Effect<A, E, R>) => Effect.andThen(TestClock.setTime(NOW), program);

test("summarize counts live and stale jobs and today's audit entries against the global daily budget", async () => {
  const { layer, recorder } = makeWorld({ states, audit, alivePids: [11, 21], settings: { [GLOBAL_SCOPE]: { budgets: { dailyUSD: 3 } } } });
  const { value } = await run(at(summarize(WORKSPACE, false)), layer);
  assert.deepEqual(value, {
    workspace: WORKSPACE, running: 2, stale: 1, today: { jobs: 3, failed: 1, costUSD: 1.875 }, dailyBudgetUSD: 3, etaMs: null,
  } satisfies StatuslineSummary);
  assert.deepEqual(recorder.auditReads, [{ sinceMs: new Date(2026, 2, 1).getTime() }]);
});

test("a workspace's own daily budget limits the spend to that workspace; --all counts every workspace's jobs", async () => {
  const { layer, recorder } = makeWorld({
    states, audit, alivePids: [11, 21], settings: { [GLOBAL_SCOPE]: { budgets: { dailyUSD: 3 } }, [WORKSPACE]: { budgets: { dailyUSD: 1 } } },
  });
  const own = await run(at(summarize(WORKSPACE, false)), layer);
  assert.deepEqual(own.value.today, { jobs: 2, failed: 1, costUSD: 0.875 });
  assert.equal(own.value.dailyBudgetUSD, 1);
  assert.equal(recorder.auditReads[0]?.workspace, WORKSPACE);

  const every = await run(at(summarize(WORKSPACE, true)), layer);
  assert.equal(every.value.workspace, null);
  assert.equal(every.value.running, 3);
  assert.equal(every.value.dailyBudgetUSD, 3, "--all compares with the global budget");
  assert.equal(every.value.today.jobs, 3);
});

test("summarize counts audit lines that lack fields, like the daily budget check", async (t) => {
  useDataDir(t, createTmpDir("opencode-statusline"));
  const lines = [
    entry({ ts: YESTERDAY, workspace: WORKSPACE, costUSD: 9 }),
    entry({ ts: MORNING, workspace: WORKSPACE, jobId: "task-a", costUSD: 0.25 }),
    { ts: MORNING, jobId: "task-b", type: "task", outcome: "failed", costUSD: 0.5 },
    { ...entry({ ts: MORNING, workspace: WORKSPACE, jobId: "task-c", costUSD: 0.125 }), tokens: { input: 1, output: 2 } },
    { ts: MORNING, jobId: null, type: "gate", costUSD: null },
  ];
  for (const line of lines) appendLine(auditLogPath(WORKSPACE), JSON.stringify(line));

  const { layer } = makeWorld({ states, settings: { [GLOBAL_SCOPE]: { budgets: { dailyUSD: 1 } } } });
  const { value } = await run(at(Effect.provide(summarize(WORKSPACE, false), AuditLogLive)), layer);
  assert.deepEqual(value.today, { jobs: 3, failed: 1, costUSD: 0.875 });
  assert.equal(value.today.costUSD, spentSince(startOfDay(NOW)));
});

test("statusline uses the folder from Claude Code's input unless --cwd is given", async () => {
  const { layer } = makeWorld({ states, audit, alivePids: [11, 21] });
  const fromInput = await run(at(statuslineWith(["--json"], Effect.succeed({ workspace: { current_dir: OTHER } }))), layer);
  assert.equal(fromInput.value, 0);
  assert.equal(jsonField(fromInput.stdout.join("\n"), "workspace"), OTHER);
  assert.equal(jsonField(fromInput.stdout.join("\n"), "running"), 1);

  const explicit = await run(at(statuslineWith(["--json", "--cwd", WORKSPACE], Effect.succeed({ cwd: OTHER }))), layer);
  assert.equal(jsonField(explicit.stdout.join("\n"), "workspace"), WORKSPACE);

  const text = await run(at(statuslineWith([], Effect.succeed(null))), layer);
  assert.deepEqual(text.stdout, ["OpenCode: 2 running, 1 stale | today $1.88 (3 jobs, 1 failed)"]);
});

test("the input folder is workspace.current_dir, else cwd, and only a string", () => {
  assert.equal(inputDirectory({ workspace: { current_dir: "/a" }, cwd: "/b" }), "/a");
  assert.equal(inputDirectory({ workspace: "x", cwd: "/b" }), "/b");
  assert.equal(inputDirectory({ workspace: { current_dir: 3 } }), undefined);
  assert.equal(inputDirectory(null), undefined);
});

test("stdin is read until it ends, or for 300 ms when it stays open", async () => {
  const { layer } = makeWorld();
  const ended = new PassThrough();
  ended.end(JSON.stringify({ cwd: "/x" }));
  assert.deepEqual((await run(readStatusInput(ended), layer)).value, { cwd: "/x" });

  const open = new PassThrough();
  open.write("{\"cwd\":\"/y\"}");
  const waited = await run(readStatusInput(open), layer, TestClock.adjust("300 millis"));
  assert.deepEqual(waited.value, { cwd: "/y" });
  assert.ok(open.destroyed);

  const notJson = new PassThrough();
  notJson.end("not json");
  assert.equal((await run(readStatusInput(notJson), layer)).value, null);
});
