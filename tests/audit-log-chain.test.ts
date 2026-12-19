import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Effect } from "effect";
import { pruneAudit } from "../plugins/opencode/src/core/resources.ts";
import { appendAudit, auditLogPath, checkAuditLogs, readAudit } from "../plugins/opencode/src/lib/audit.ts";
import type { LogReport } from "../plugins/opencode/src/lib/audit-log-chain.ts";
import { createTmpDir } from "./helpers.mjs";
import { useDataDir } from "./support.ts";

const at = (day: number): string => new Date(Date.UTC(2026, 4, day)).toISOString();

function logWith(t: TestContext, days: number) {
  useDataDir(t, createTmpDir("opencode-audit-chain"));
  const workspace = createTmpDir("opencode-audit-ws");
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const file = auditLogPath(workspace);
  const add = (day: number) => assert.equal(appendAudit(workspace, { id: `task-${day}`, status: "completed", completedAt: at(day) }), true);
  for (let day = 1; day <= days; day += 1) add(day);
  const lines = () => fs.readFileSync(file, "utf8").trimEnd().split("\n");
  const write = (next: ReadonlyArray<string>) => fs.writeFileSync(file, next.map((line) => `${line}\n`).join(""));
  const check = (): LogReport => {
    const [report] = checkAuditLogs(workspace);
    assert.ok(report);
    return report;
  };
  const prune = (day: number) => Effect.runPromise(pruneAudit(workspace, Date.UTC(2026, 4, day), false));
  return { workspace, file, head: `${file}.head.json`, add, lines, write, check, prune };
}

test("the lines of a log form an intact chain that readers still read", (t) => {
  const log = logWith(t, 3);
  assert.deepEqual(log.check(), { file: log.file, ok: true, count: 3, unprotected: 0, problems: [] });
  assert.deepEqual(readAudit({ workspace: log.workspace }).map((entry) => entry["jobId"]), ["task-1", "task-2", "task-3"]);
});

test("a changed, removed, moved, added or cut line shows, also after later appends", async (t) => {
  const cases: ReadonlyArray<readonly [string, (lines: string[]) => string[], RegExp]> = [
    ["changed", ([a = "", b = "", ...rest]) => [a, b.replace("completed", "failed"), ...rest], /line 2 was changed/],
    ["removed", ([a = "", , ...rest]) => [a, ...rest], /line 2 does not follow/],
    ["removed at the start", ([, ...rest]) => rest, /line 1 does not follow/],
    ["moved", ([a = "", b = "", ...rest]) => [b, a, ...rest], /line 1 does not follow/],
    ["added", ([a = "", ...rest]) => [a, JSON.stringify({ ts: at(1), costUSD: 0 }), ...rest], /line 2 is not in the chain/],
    ["cut at the end", (lines) => lines.slice(0, 2), /2 line\(s\) are missing at the end/],
    ["emptied", () => [], /4 line\(s\) are missing at the end/],
  ];
  for (const [name, change, expected] of cases) {
    await t.test(name, (sub) => {
      const log = logWith(sub, 4);
      log.write(change(log.lines()));
      assert.match(log.check().problems.join("\n"), expected);
      log.add(9);
      assert.equal(log.check().ok, false, "a later append does not hide it");
    });
  }
});

test("a lost head file shows, and a head file one line behind does not", (t) => {
  const log = logWith(t, 2);
  const behind = fs.readFileSync(log.head, "utf8");
  log.add(3);
  fs.writeFileSync(log.head, behind);
  assert.equal(log.check().ok, true, "a crash between the two writes is not a change");
  log.add(4);
  assert.equal(log.check().ok, true);
  fs.rmSync(log.head);
  assert.match(log.check().problems.join(), /head file is missing/);
  log.add(5);
  assert.match(log.check().problems.join(), /lost and made again/);
});

test("lines from before the chain stay readable and are counted as unprotected", (t) => {
  const log = logWith(t, 0);
  fs.mkdirSync(path.dirname(log.file), { recursive: true });
  fs.writeFileSync(log.file, JSON.stringify({ ts: at(1), costUSD: 1 }));
  log.add(2);
  const { ok, count, unprotected } = log.check();
  assert.deepEqual({ ok, count, unprotected, lines: log.lines().length }, { ok: true, count: 1, unprotected: 1, lines: 2 });
});

test("a prune keeps the chain intact, also when it stops halfway or removes every line", async (t) => {
  const log = logWith(t, 4);
  const before = log.lines();
  assert.equal(await log.prune(3), 2);
  assert.deepEqual([log.check().ok, log.check().count], [true, 2]);
  const pruned = log.lines();
  log.write(before);
  assert.equal(log.check().ok, true, "the head was moved and the log was not shortened yet");
  log.write(pruned.slice(1));
  assert.equal(log.check().ok, false);
  log.write(pruned);
  assert.equal(await log.prune(20), 2);
  assert.deepEqual([log.check().ok, log.check().count], [true, 0]);
  log.add(21);
  assert.deepEqual([log.check().ok, log.check().count], [true, 1]);
});

test("a prune leaves an old line behind a newer one, so the chain has no hole", async (t) => {
  const log = logWith(t, 0);
  for (const day of [1, 5, 2, 6]) log.add(day);
  assert.equal(await log.prune(4), 1);
  assert.deepEqual([log.check().ok, log.lines().length], [true, 3]);
});
