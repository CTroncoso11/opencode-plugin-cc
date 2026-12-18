import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { BREADCRUMB_TIMEOUT, status } from "../../plugins/opencode/src/core/commands/status.ts";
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
  assert.equal(parsed.schemaVersion, 1);
  assert.equal(parsed.workspaceRoot, WORKSPACE);
  assert.deepEqual(parsed.running.map((j) => [j["id"], j["elapsed"], j["phase"], j["progressPreview"]]), [
    ["task-run1", "1m 5s", "editing", "line 2\nediting src/app.ts\nline 4"],
  ]);
  assert.equal(parsed.latestFinished?.["id"], "task-done1");
  assert.equal(parsed.latestFinished?.["elapsed"], "1m 0s");
  assert.deepEqual(parsed.recent.map((j) => j["id"]), ["task-done1"]);
  assert.equal(parsed.running[0]?.["logFile"], `${WORKSPACE}/.state/jobs/task-run1.log`);
  assert.deepEqual(Object.keys(parsed.running[0] ?? {}), [
    "id", "type", "status", "phase", "agent", "model", "workspace", "opencodeSessionId", "claudeSessionId",
    "createdAt", "updatedAt", "completedAt", "elapsedMs", "elapsed", "filesChanged", "errorMessage", "logFile",
    "progressPreview", "breadcrumb",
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
  assert.deepEqual(JSON.parse(missing.stdout.join("\n")), { schemaVersion: 1, workspaceRoot: WORKSPACE, job: null, error: "not_found" });

  const ambiguous = await run(status(["task-"]), layer);
  assert.equal(ambiguous.value, 4);
  assert.deepEqual(ambiguous.stderr, ['opencode-companion status: "task-" matches more than one job.']);
});
