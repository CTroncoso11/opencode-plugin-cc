import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Exit, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { BREADCRUMB_TIMEOUT, status } from "../../plugins/opencode/src/core/commands/status.ts";
import { exitCodeOf } from "../../plugins/opencode/src/core/errors.ts";
import { job, makeWorld, run, WORKSPACE } from "./fakes.ts";

const T0 = Date.parse("2026-03-01T10:00:00.000Z");
const iso = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();
/** Run the status command at T0 + offsetMs on the TestClock. */
const statusAt = (offsetMs: number, argv: ReadonlyArray<string>) => Effect.andThen(TestClock.setTime(T0 + offsetMs), status(argv));

const running = job({
  id: "task-run1", type: "task", status: "running", sessionId: "claude-a", opencodeSessionId: "ses_1",
  createdAt: iso(0), updatedAt: iso(30_000),
});
const finished = job({
  id: "task-done1", type: "task", status: "completed", sessionId: "claude-a",
  createdAt: iso(-120_000), updatedAt: iso(-60_000), completedAt: iso(-60_000),
});
const otherSession = job({
  id: "review-x1", type: "review", status: "failed", sessionId: "claude-b", errorMessage: "boom",
  createdAt: iso(-10_000), updatedAt: iso(-5_000), completedAt: iso(-5_000),
});

const JobJson = Schema.Record(Schema.String, Schema.Unknown);
const StatusJson = Schema.Struct({
  schemaVersion: Schema.Number,
  workspaceRoot: Schema.String,
  running: Schema.Array(JobJson),
  latestFinished: Schema.NullOr(JobJson),
  recent: Schema.Array(JobJson),
});
const SingleJobJson = Schema.Struct({ workspaceRoot: Schema.String, job: JobJson });

const parseJson = <T>(schema: Schema.Codec<T, unknown>) => (stdout: ReadonlyArray<string>): T =>
  Schema.decodeUnknownSync(schema)(JSON.parse(stdout.join("\n")));
const parseStatus = parseJson(StatusJson);

test("status --json shows this session's jobs with elapsed time from the clock and the log phase", async () => {
  const { layer, recorder } = makeWorld({
    claudeSessionId: "claude-a",
    states: { [WORKSPACE]: { jobs: [finished, running, otherSession] } },
    logs: { "task-run1": ["[starting] Job started", "line 2", "editing src/app.ts", "line 4"] },
  });
  const out = await run(statusAt(65_000, ["--json"]), layer);
  const parsed = parseStatus(out.stdout);
  assert.equal(out.value, 0);
  assert.deepEqual(recorder.healed, [{ workspace: WORKSPACE, jobIds: undefined }]);
  assert.equal(parsed.schemaVersion, 3);
  assert.equal(parsed.workspaceRoot, WORKSPACE);
  assert.deepEqual(parsed.running.map((j) => [j["id"], j["elapsed"], j["phase"], j["progressPreview"]]), [
    ["task-run1", "1m 5s", "editing", "line 2\nediting src/app.ts\nline 4"],
  ]);
  assert.equal(parsed.latestFinished?.["id"], "task-done1");
  assert.equal(parsed.latestFinished?.["elapsed"], "1m 0s");
  assert.deepEqual(parsed.recent.map((j) => j["id"]), ["task-done1"]);
  assert.equal(parsed.running[0]?.["logFile"], `${WORKSPACE}/.state/jobs/task-run1.log`);
  assert.deepEqual(Object.keys(parsed.running[0] ?? {}), [
    "id", "type", "title", "parentJobId", "status", "phase", "agent", "model", "workspace", "opencodeSessionId", "claudeSessionId",
    "createdAt", "updatedAt", "completedAt", "elapsedMs", "elapsed", "filesChanged", "errorMessage", "logFile",
    "progressPreview", "breadcrumb", "progress", "backgroundJobs", "inbox",
    "usage", "profile", "routing", "escalation", "worktree", "isolation", "undone", "queue", "verify", "planApproval", "budget",
    "name", "tags",
  ]);
});

test("status --all shows every session's jobs, newest first", async () => {
  const { layer } = makeWorld({
    claudeSessionId: "claude-a",
    states: { [WORKSPACE]: { jobs: [finished, otherSession] } },
  });
  const out = await run(status(["--json", "--all"]), layer);
  assert.deepEqual(parseStatus(out.stdout).recent.map((j) => j["id"]), ["review-x1", "task-done1"]);
});

test("status shows what a running job does now", async () => {
  const { layer } = makeWorld({
    states: { [WORKSPACE]: { jobs: [running] } },
    lastActivity: () => Effect.succeed(Option.some({ kind: "tool", tool: "shell", command: "npm test", ageSec: 4 })),
  });
  const out = await run(statusAt(10_000, []), layer);
  assert.equal(out.stdout.join("\n"), "## Running Jobs\n\n- **task-run1** (task) — running — shell: npm test (4s ago) — 10s\n");
});

test("status leaves out a breadcrumb the service is too slow to give", async () => {
  const { layer } = makeWorld({
    states: { [WORKSPACE]: { jobs: [running] } },
    lastActivity: () => Effect.never,
  });
  const out = await run(statusAt(1_000, ["--json"]), layer, TestClock.adjust(BREADCRUMB_TIMEOUT));
  assert.equal(parseStatus(out.stdout).running[0]?.["breadcrumb"], null);
});

test("status prints a notice when there are no jobs", async () => {
  const { layer } = makeWorld();
  const out = await run(status([]), layer);
  assert.deepEqual(out.stdout, ["No OpenCode jobs found for this workspace."]);
});

test("status <ref> finds a job by prefix in another workspace and heals only that job", async () => {
  const { layer, recorder } = makeWorld({
    states: { [WORKSPACE]: { jobs: [] }, "/work/elsewhere": { jobs: [finished] } },
  });
  const out = await run(status(["task-do", "--json"]), layer);
  const parsed = parseJson(SingleJobJson)(out.stdout);
  assert.equal(out.value, 0);
  assert.equal(parsed.workspaceRoot, "/work/elsewhere");
  assert.equal(parsed.job["id"], "task-done1");
  assert.equal(parsed.job["workspace"], "/work/elsewhere");
  assert.deepEqual(recorder.healed, [{ workspace: "/work/elsewhere", jobIds: ["task-done1"] }]);
});

test("status <ref> exits 4 for an unknown or ambiguous reference", async () => {
  const { layer } = makeWorld({ states: { [WORKSPACE]: { jobs: [finished, running] } } });
  const missing = await run(status(["nope", "--json"]), layer);
  assert.equal(missing.value, 4);
  assert.deepEqual(JSON.parse(missing.stdout.join("\n")), { schemaVersion: 3, workspaceRoot: WORKSPACE, job: null, error: "not_found" });

  const ambiguous = await run(status(["task-"]), layer);
  assert.equal(ambiguous.value, 4);
  assert.deepEqual(ambiguous.stderr, ['opencode-companion status: "task-" matches more than one job.']);
});

const OTHER = "/work/other";
const titled = job({
  id: "task-titled", type: "task", status: "failed", sessionId: "claude-a", title: "Fix login", stopReason: "budget: $0.50 spent",
  createdAt: iso(-50_000), updatedAt: iso(-40_000), completedAt: iso(-40_000),
});
const otherWorkspaceJob = job({
  id: "review-o1", type: "review", status: "completed", sessionId: "claude-z",
  createdAt: iso(-30_000), updatedAt: iso(-20_000), completedAt: iso(-20_000),
});

test("status --all lists the jobs of every workspace, each with its workspace", async () => {
  const { layer, recorder } = makeWorld({
    claudeSessionId: "claude-a",
    states: { [WORKSPACE]: { jobs: [finished] }, [OTHER]: { jobs: [otherWorkspaceJob] } },
  });
  const out = await run(statusAt(0, ["--json", "--all"]), layer);
  const parsed = parseStatus(out.stdout);
  assert.deepEqual(parsed.recent.map((j) => [j["id"], j["workspace"]]), [["review-o1", OTHER], ["task-done1", WORKSPACE]]);
  assert.equal(parsed.recent[0]?.["logFile"], `${OTHER}/.state/jobs/review-o1.log`);
  assert.deepEqual(recorder.healed.map((entry) => entry.workspace), [WORKSPACE, OTHER]);

  const text = await run(statusAt(0, ["--all"]), layer);
  assert.match(text.stdout.join("\n"), /\*\*review-o1\*\* \(review\) \[\/work\/other\] — completed/);
});

test("status filters by status and title, and limits the list", async () => {
  const { layer } = makeWorld({ states: { [WORKSPACE]: { jobs: [finished, titled, otherSession, running] } } });
  const failed = parseStatus((await run(statusAt(0, ["--json", "--all", "--status", "failed,cancelled"]), layer)).stdout);
  assert.deepEqual([...failed.running, ...failed.recent].map((j) => j["id"]), ["review-x1", "task-titled"]);

  const byTitle = parseStatus((await run(statusAt(0, ["--json", "--all", "--title", "LOGIN"]), layer)).stdout);
  assert.deepEqual(byTitle.recent.map((j) => [j["id"], j["title"]]), [["task-titled", "Fix login"]]);

  const limited = parseStatus((await run(statusAt(0, ["--json", "--all", "--limit", "2"]), layer)).stdout);
  assert.deepEqual([...limited.running, ...limited.recent].map((j) => j["id"]), ["task-run1", "review-x1"]);

  const none = await run(statusAt(0, ["--all", "--status", "queued"]), layer);
  assert.deepEqual(none.stdout, ["No OpenCode jobs match the filters."]);
});

test("status shows a watchdog stop and the job title in text", async () => {
  const { layer } = makeWorld({ states: { [WORKSPACE]: { jobs: [titled] } } });
  const out = await run(statusAt(0, ["--all"]), layer);
  assert.match(out.stdout.join("\n"), /- \*\*task-titled\*\* \(task\) "Fix login" — failed \(stopped: budget\) — 10s/);
});

for (const [flag, value] of [["--limit", "0"], ["--status", "done!"]] as const) {
  test(`status ${flag} ${value} is a usage error`, async () => {
    const { layer } = makeWorld();
    const out = await run(Effect.exit(status([flag, value])), layer);
    const failure = Exit.findErrorOption(out.value);
    assert.equal(failure._tag === "Some" ? exitCodeOf(failure.value) : undefined, 3);
  });
}

test("status shows the live background jobs of running jobs and of a finished job that still has some", async () => {
  const shell = { id: "bg1", kind: "shell", status: "running", title: "npm run dev", startedAt: T0 - 5_000, completedAt: null, message: null };
  const stillWorking = job({
    ...finished, opencodeSessionId: "ses_done",
    backgroundJobs: [{ ...shell, id: "bg0", title: "watch" }],
  });
  const { layer, recorder } = makeWorld({
    states: { [WORKSPACE]: { jobs: [running, stillWorking] } },
    backgroundJobs: { ses_1: [shell], ses_done: [] },
  });
  const parsed = parseStatus((await run(statusAt(0, ["--json", "--all"]), layer)).stdout);
  assert.deepEqual(recorder.backgroundRequests, [{ directory: WORKSPACE, sessionIds: ["ses_1", "ses_done"] }]);
  assert.deepEqual(parsed.running[0]?.["backgroundJobs"], [shell]);
  assert.deepEqual(parsed.latestFinished?.["backgroundJobs"], [{ ...shell, id: "bg0", title: "watch", status: "ended" }]);
});

test("status <ref> shows the inbox of a job that waits for input", async () => {
  const inbox = [{ id: "per_1", kind: "permission", action: "edit", resources: ["src/a.ts"], save: [], message: null }] as const;
  const waiting = job({ ...running, status: "waiting-input", inbox: [...inbox] });
  const { layer } = makeWorld({ states: { [WORKSPACE]: { jobs: [waiting] } } });
  const json = parseJson(SingleJobJson)((await run(statusAt(0, ["task-run1", "--json"]), layer)).stdout);
  assert.deepEqual(json.job["inbox"], inbox);
  const text = await run(statusAt(0, ["task-run1"]), layer);
  assert.match(text.stdout.join("\n"), /task-run1\*\* \(task\) — waiting for input/);
  assert.match(text.stdout.join("\n"), /Permission `per_1`: edit src\/a\.ts/);
});
