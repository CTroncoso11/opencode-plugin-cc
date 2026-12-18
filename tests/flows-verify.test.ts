import { describe, it, before, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { createTmpDir, cleanupTmpDir } from "./helpers.mjs";
import { callWhere, field, jsonField, records } from "./support.ts";
import { runCommand } from "../plugins/opencode/src/lib/process.ts";
import { decodeJobs, type JobRecord } from "../plugins/opencode/src/core/domain/job.ts";
import type { CompanionFailure } from "../plugins/opencode/src/core/errors.ts";
import type { StateStore } from "../plugins/opencode/src/core/services/StateStore.ts";
import type { JsonRecord } from "../plugins/opencode/src/lib/json.ts";
import type { StoredJob } from "../plugins/opencode/src/lib/job-control.ts";
import { requestFlags } from "../plugins/opencode/src/lib/jobs.ts";
import type { RecordedCall, V2Fixture, V2Options, cli as Cli, serveV2 as ServeV2 } from "./v2-fixture.mjs";

let dataDir: string;
let workspace: string;
let serveV2: typeof ServeV2;
let cli: typeof Cli;

const ENV_KEYS = [
  "OPENCODE_COMPANION_DATA", "OPENCODE_SERVER_URL", "OPENCODE_SERVER_PASSWORD", "OPENCODE_SERVER_USERNAME",
  "OPENCODE_COMPLETION_POLL_MS", "OPENCODE_PROMPT_TIMEOUT_MS",
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const HOOK_SCRIPT = path.resolve("plugins/opencode/scripts/cross-review-hook.mjs");

// Read when src/lib/opencode-server.ts loads, so every module that imports it loads below.
const load = async () => ({
  ...await import("../plugins/opencode/src/lib/task-runner.ts"),
  ...await import("../plugins/opencode/src/lib/tracked-jobs.ts"),
  ...await import("../plugins/opencode/src/lib/job-control.ts"),
  ...await import("../plugins/opencode/src/lib/state.ts"),
  ...await import("../plugins/opencode/src/lib/verify.ts"),
  ...await import("../plugins/opencode/src/lib/plan-first.ts"),
  ...await import("../plugins/opencode/scripts/lib/cross-review.mjs"),
  ...await import("../plugins/opencode/src/lib/config.ts"),
  ...await import("../plugins/opencode/src/lib/render.ts"),
  ...await import("../plugins/opencode/scripts/cross-review-hook.mjs"),
  ...await import("../plugins/opencode/src/lib/auto-heal.ts"),
  ...await import("../plugins/opencode/src/lib/job-hooks.ts"),
  ...await import("../plugins/opencode/src/core/approval.ts"),
  StateStoreWithLock: (await import("../plugins/opencode/src/core/services/StateStore.ts")).StateStoreWithLock,
});
let lib: Awaited<ReturnType<typeof load>>;

before(async () => {
  dataDir = createTmpDir("opencode-flows");
  workspace = createTmpDir("flows-workspace");
  process.env["OPENCODE_COMPANION_DATA"] = dataDir;
  process.env["OPENCODE_SERVER_PASSWORD"] = "fixture";
  process.env["OPENCODE_SERVER_USERNAME"] = "opencode";
  process.env["OPENCODE_COMPLETION_POLL_MS"] = "10";
  process.env["OPENCODE_PROMPT_TIMEOUT_MS"] = "5000";
  ({ serveV2, cli } = await import("./v2-fixture.mjs"));
  lib = await load();
  await import("../plugins/opencode/src/lib/job-hooks/flows-verify.ts");
  await import("../plugins/opencode/src/lib/report-sections/flows-verify.ts");
});

after(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  cleanupTmpDir(dataDir);
  cleanupTmpDir(workspace);
});

interface FixtureTask {
  readonly flags?: JsonRecord;
  readonly meta?: JsonRecord;
  readonly fixture?: V2Options;
  readonly resumeSessionId?: string | null;
  readonly server?: V2Fixture;
}

interface FixtureRun extends V2Fixture {
  readonly job: StoredJob;
  readonly error: Error | null;
}

/** The stored record of a job; fails the test when it is gone. */
function stored(id: string): StoredJob {
  const job = lib.findJob(workspace, id);
  assert.ok(job, `job ${id} is stored`);
  return job;
}

async function runFixtureTask(t: TestContext, { flags = {}, meta = {}, fixture = {}, resumeSessionId = null, server: reuse }: FixtureTask = {}): Promise<FixtureRun> {
  const server = reuse ?? await serveV2(t, fixture);
  process.env["OPENCODE_SERVER_URL"] = server.baseUrl;
  const request = { taskText: "Do it", agentName: "build", isWrite: true, resumeSessionId, model: null, flags };
  const job = lib.createJobRecord(workspace, "task", { request, ...meta });
  const error = await lib.runTask(workspace, job.id, request).then(() => null, (err: unknown) => (err instanceof Error ? err : new Error(String(err))));
  return { ...server, job: stored(job.id), error };
}

/** Approval checks run on the real state files, under the state lock. */
const onState = (effect: Effect.Effect<void, CompanionFailure, StateStore>): Promise<void> =>
  Effect.runPromise(effect.pipe(Effect.provide(lib.StateStoreWithLock)));
const assertApprovablePlan = (job: StoredJob) => onState(lib.assertApprovablePlan(job, workspace));
const reservePlanApproval = (planId: string, builderId: string) => onState(lib.reservePlanApproval(workspace, planId, builderId));

const reportJob = (job: StoredJob): JobRecord => {
  const [decoded] = decodeJobs([job]);
  assert.ok(decoded);
  return decoded;
};
const report = (job: StoredJob): string => lib.renderResult(reportJob(job), {});

const prompts = (calls: ReadonlyArray<RecordedCall>): string[] =>
  calls.filter((c) => c.path.endsWith("/prompt")).flatMap((c) => {
    const text = field(c.body, "text");
    return typeof text === "string" ? [text] : [];
  });
const lastPrompt = (calls: ReadonlyArray<RecordedCall>): string => prompts(calls).at(-1) ?? "";
const permissionPatches = (calls: ReadonlyArray<RecordedCall>): JsonRecord[][] =>
  calls.filter((c) => c.method === "PATCH").map((c) => records(field(c.body, "permissions")));
const denies = (rules: ReadonlyArray<JsonRecord> | undefined, action: string): boolean =>
  (rules ?? []).some((r) => r["action"] === action && r["resource"] === "*" && r["effect"] === "deny");
const agentOf = (calls: ReadonlyArray<RecordedCall>): unknown => field(callWhere(calls, (c) => c.path.endsWith("/agent")).body, "agent");
const errorText = (error: Error | null): string => error?.message ?? "";

/** The first capture group of `pattern` in `text`; fails the test without a match. */
function captured(text: string, pattern: RegExp): string {
  const value = pattern.exec(text)?.[1];
  assert.ok(value, `${pattern} in ${text}`);
  return value;
}
const jobIdIn = (stdout: string): string => captured(stdout, /## Job: (\S+)/);

describe("verify helpers", () => {
  it("validates --verify and --verify-retries", () => {
    assert.throws(() => lib.validateVerifyOptions({ verify: "  " }), /needs a command/);
    assert.throws(() => lib.validateVerifyOptions({ "verify-retries": "1" }), /needs --verify/);
    assert.throws(() => lib.validateVerifyOptions({ verify: "x", "verify-retries": "-1" }), /whole number/);
    assert.throws(() => lib.validateVerifyOptions({ verify: "x", "verify-retries": "11" }), /0 to 10/);
    lib.validateVerifyOptions({ verify: "npm test", "verify-retries": "2" });
  });

  it("runs a shell command and reports its exit code and output", async () => {
    const ok = await lib.runVerifyCommand("echo verified && echo to-stderr 1>&2", { cwd: workspace });
    assert.equal(ok.passed, true);
    assert.match(ok.output, /verified/);
    assert.match(ok.output, /to-stderr/);
    const bad = await lib.runVerifyCommand("echo broken; exit 3", { cwd: workspace });
    assert.deepEqual([bad.passed, bad.exitCode], [false, 3]);
    assert.equal(lib.describeVerifyFailure("t", bad), "`t` exited with code 3");
    const slow = await lib.runVerifyCommand("sleep 5", { cwd: workspace, timeoutMs: 200 });
    assert.equal(slow.timedOut, true);
    assert.equal(slow.passed, false);
  });

  it("accepts --verify-retries without --verify when the command is inherited", () => {
    lib.validateVerifyOptions({ "verify-retries": "1" }, { requireCommand: false });
    assert.throws(() => lib.validateVerifyOptions({ "verify-retries": "x" }, { requireCommand: false }), /whole number/);
  });

  it("runs verify in the folder the caller named, mapped into an isolated worktree", () => {
    const sub = path.join(workspace, "pkg", "app");
    fs.mkdirSync(sub, { recursive: true });
    const worktree = createTmpDir("flows-wt");
    fs.mkdirSync(path.join(worktree, "pkg", "app"), { recursive: true });
    try {
      const real = (dir: string) => fs.realpathSync(dir);
      assert.equal(lib.verifyDirectory({ workspace, directory: workspace, flags: {} }), workspace);
      assert.equal(real(lib.verifyDirectory({ workspace, directory: workspace, flags: { cwd: sub } })), real(sub));
      assert.equal(real(lib.verifyDirectory({ workspace, directory: worktree, flags: { cwd: sub } })), real(path.join(worktree, "pkg", "app")));
      assert.equal(lib.verifyDirectory({ workspace, directory: workspace, flags: { cwd: path.dirname(workspace) } }), workspace);
      fs.mkdirSync(path.join(workspace, "only-here"), { recursive: true });
      assert.equal(lib.verifyDirectory({ workspace, directory: worktree, flags: { workspace: path.join(workspace, "only-here") } }), worktree);
    } finally {
      cleanupTmpDir(worktree);
    }
  });

  it("keeps the end of a long output", () => {
    const text = lib.tailText("a".repeat(50) + "END", 10);
    assert.match(text, /characters cut/);
    assert.ok(text.endsWith("aaaaaaaEND"));
  });
});

describe("--verify on a task run", () => {
  it("records a passing verify run", async (t) => {
    const { job, error } = await runFixtureTask(t, { flags: { verify: "exit 0" } });
    assert.equal(error, null);
    assert.equal(job.status, "completed");
    const verify = job["verify"];
    assert.deepEqual({ ...(typeof verify === "object" ? verify : {}), output: undefined }, { cmd: "exit 0", passed: true, attempts: 1, output: undefined });
    assert.match(report(job), /### Verify\n\n- \*\*Command\*\*: `exit 0`\n- \*\*Result\*\*: passed$/m);
  });

  it("sends the failure back and passes on a retry", async (t) => {
    const marker = path.join(workspace, "fixed.txt");
    fs.rmSync(marker, { force: true });
    const { job, error, calls } = await runFixtureTask(t, {
      flags: { verify: "test -f fixed.txt || { echo missing fixed.txt; exit 1; }", "verify-retries": "2" },
      fixture: { onPrompt: (text) => { if (text.startsWith("Verification failed")) fs.writeFileSync(marker, "ok"); } },
    });
    assert.equal(error, null);
    assert.equal(job.status, "completed");
    assert.equal(field(job, "verify", "passed"), true);
    assert.equal(field(job, "verify", "attempts"), 2);
    const sent = prompts(calls);
    assert.equal(sent.length, 2);
    assert.match(sent[1] ?? "", /exited with code 1 after your changes \(retry 1 of 2\)/);
    assert.match(sent[1] ?? "", /missing fixed\.txt/);
    assert.match(report(job), /passed on attempt 2/);
  });

  it("fails the job when verify still fails after the retries", async (t) => {
    const { job, error, calls } = await runFixtureTask(t, { flags: { verify: "echo still broken; exit 2", "verify-retries": "1" } });
    assert.match(errorText(error), /Verify failed after 2 attempt\(s\): `echo still broken; exit 2` exited with code 2/);
    assert.equal(job.status, "failed");
    assert.equal(field(job, "verify", "passed"), false);
    assert.equal(field(job, "verify", "attempts"), 2);
    assert.equal(prompts(calls).length, 2);
    const text = report(job);
    assert.match(text, /- \*\*Result\*\*: failed \(2 attempts\)/);
    assert.match(text, /```\nstill broken\n```/);
  });

  it("lets the later onAfterRun hooks see a verify failure", async (t) => {
    const seen: Array<{ ok: boolean; error: string | undefined }> = [];
    lib.registerJobHook({ id: "zz-observer", onAfterRun: (_ctx, result) => { seen.push({ ok: result.ok, error: result.error?.message }); } });
    t.after(() => lib.unregisterJobHook("zz-observer"));
    const { job, error } = await runFixtureTask(t, { flags: { verify: "exit 5" } });
    assert.match(errorText(error), /Verify failed after 1 attempt/);
    assert.equal(job.status, "failed");
    assert.deepEqual(seen, [{ ok: false, error: errorText(error) }]);
  });

  it("runs verify in the --cwd folder", async (t) => {
    const sub = path.join(workspace, "sub-verify");
    fs.mkdirSync(sub, { recursive: true });
    const { job, error } = await runFixtureTask(t, { flags: { cwd: sub, verify: "test \"$(basename \"$PWD\")\" = sub-verify" } });
    assert.equal(error, null);
    assert.equal(field(job, "verify", "passed"), true);
  });
});

describe("auto-heal and a live worker", () => {
  it("leaves jobs whose worker is alive to the worker", () => {
    const base = { type: "task", status: "running", opencodeSessionId: "ses_x" };
    const live = { ...base, id: "a", pid: process.pid };
    const dead = { ...base, id: "b", pid: 999_999_999 };
    const none = { ...base, id: "c" };
    assert.deepEqual(lib.healableJobs([live, dead, none]).map((j) => j.id), ["b", "c"]);
  });
});

describe("--plan-first and approval", () => {
  it("plans with the plan agent, read-only, and waits for approval", async (t) => {
    const { job, error, calls } = await runFixtureTask(t, { flags: { "plan-first": true } });
    assert.equal(error, null);
    assert.equal(job.status, "completed");
    assert.equal(job.agent, "plan");
    assert.deepEqual(job["planApproval"], { status: "pending", approvedBy: null });
    assert.match(prompts(calls)[0] ?? "", /^Plan first\./);
    assert.match(prompts(calls)[0] ?? "", /Task:\nDo it$/);
    assert.equal(agentOf(calls), "plan");
    assert.ok(denies(permissionPatches(calls).at(-1), "edit"));
    assert.match(report(job), new RegExp(`### Plan awaiting approval[\\s\\S]*approve ${job.id}`));
    await assertApprovablePlan(job);
  });

  it("an approval builds in the same session with edits allowed and marks the plan approved", async (t) => {
    const { job: plan } = await runFixtureTask(t, { flags: { "plan-first": true, verify: "exit 0" } });
    const flags: JsonRecord = { ...lib.inheritedFlags(requestFlags(plan.request)), approve: true, "resume-job": plan.id };
    assert.equal(flags["plan-first"], undefined);
    assert.equal(flags["verify"], "exit 0");
    const { job, error, calls } = await runFixtureTask(t, {
      flags, resumeSessionId: plan.opencodeSessionId ?? null, meta: { parentJobId: plan.id },
    });
    assert.equal(error, null);
    assert.equal(job.status, "completed");
    assert.match(prompts(calls)[0] ?? "", /^The plan above is approved\./);
    assert.equal(calls.some((c) => c.path === "/api/session" && c.method === "POST"), false, "no new session");
    assert.equal(agentOf(calls), "build");
    assert.equal(field(job, "verify", "passed"), true);
    const approved = stored(plan.id)["planApproval"];
    assert.equal(field(approved, "status"), "approved");
    assert.equal(field(approved, "approvedBy"), job.id);
    await assert.rejects(assertApprovablePlan(stored(plan.id)), /already approved/);
    await assert.rejects(assertApprovablePlan(job), /not a --plan-first task/);
  });

  it("an approval lifts the plan run's read-only denies and keeps the session's other rules", async (t) => {
    const server = await serveV2(t);
    const { job: plan, calls } = await runFixtureTask(t, { server, flags: { "plan-first": true } });
    assert.ok(denies(permissionPatches(calls).at(-1), "edit"));
    const planPatches = permissionPatches(calls).length;
    const { error } = await runFixtureTask(t, {
      server, flags: { approve: true, "resume-job": plan.id }, resumeSessionId: plan.opencodeSessionId ?? null, meta: { parentJobId: plan.id },
    });
    assert.equal(error, null);
    const patches = permissionPatches(calls).slice(planPatches);
    assert.ok(patches.length >= 2);
    for (const rules of patches) {
      for (const action of ["edit", "shell", "subagent"]) assert.equal(denies(rules, action), false, action);
      assert.ok(rules.some((r) => r["resource"] === "secrets/*"), "the session's own rules stay");
    }
    assert.ok(denies(patches.at(-1), "question"));
  });

  it("reserves a plan for one builder under the state lock", async (t) => {
    const { job: plan } = await runFixtureTask(t, { flags: { "plan-first": true } });
    await reservePlanApproval(plan.id, "task-builder-1");
    assert.equal(field(stored(plan.id), "planApproval", "approvedBy"), "task-builder-1");
    await assert.rejects(reservePlanApproval(plan.id, "task-builder-2"), /already approved; job task-builder-1/);

    const builder = lib.createJobRecord(workspace, "task", { id: "task-builder-1", request: {} });
    lib.upsertJob(workspace, { id: builder.id, status: "failed" });
    await reservePlanApproval(plan.id, "task-builder-3");
    assert.equal(field(stored(plan.id), "planApproval", "approvedBy"), "task-builder-3");
  });

  it("refuses an approval while another job uses the plan's session", async (t) => {
    const { job: plan } = await runFixtureTask(t, { flags: { "plan-first": true } });
    const busy = lib.createJobRecord(workspace, "task", { resumeSessionId: plan.opencodeSessionId, request: {} });
    await assert.rejects(assertApprovablePlan(stored(plan.id)), new RegExp(`Job ${busy.id} is pending in the plan's OpenCode session`));
    lib.upsertJob(workspace, { id: busy.id, status: "completed" });
    await assertApprovablePlan(stored(plan.id));
  });

  it("a revised plan replaces the earlier plan of the session", async (t) => {
    const server = await serveV2(t);
    const { job: first } = await runFixtureTask(t, { server, flags: { "plan-first": true } });
    const { job: revised, error, calls } = await runFixtureTask(t, {
      server, flags: { "plan-first": true, "resume-job": first.id }, resumeSessionId: first.opencodeSessionId ?? null,
    });
    assert.equal(error, null);
    const sent = lastPrompt(calls);
    assert.match(sent, /^Plan first\./);
    assert.match(sent, /Revise your plan above/);
    assert.match(sent, /Feedback:\nDo it$/);
    assert.doesNotMatch(sent, /Task:/);
    assert.equal(revised.parentJobId, first.id);
    assert.deepEqual(stored(first.id)["planApproval"], { status: "superseded", approvedBy: null, supersededBy: revised.id });
    await assert.rejects(assertApprovablePlan(stored(first.id)), new RegExp(`approve the revised plan of job ${revised.id}`));
    assert.match(report(stored(first.id)), new RegExp(`Revised; approve the revised plan of job ${revised.id}`));
    await assertApprovablePlan(revised);
  });

  it("approval flags: the plan's, overridden by the approval's own, with the plan's folder", () => {
    const plan = { id: "task-p", request: { flags: { verify: "npm test", "max-cost": "1", cwd: "/repo/pkg", "plan-first": true, background: true } } };
    assert.deepEqual(lib.approvalFlags(plan, { "verify-retries": "2", "max-cost": "3", cwd: "/elsewhere", approve: true, "resume-job": "task-p" }), {
      verify: "npm test", "max-cost": "3", "verify-retries": "2", cwd: "/repo/pkg", approve: true, "resume-job": "task-p",
    });
  });

  it("approval prompts carry the reviewer's notes", () => {
    assert.equal(lib.approvalPrompt(lib.DEFAULT_APPROVAL_NOTE), lib.approvalPrompt(""));
    assert.match(lib.approvalPrompt("Skip step 3"), /Notes from the reviewer:\nSkip step 3$/);
  });
});

describe("plan-first and verify through the CLI", () => {
  it("task --plan-first, then approve with notes, then approving again is refused", async (t) => {
    const { baseUrl, calls } = await serveV2(t);
    const run = cli(t, baseUrl);
    const plan = await run("task", "--plan-first", "--verify", "exit 0", "Add a greeting");
    assert.equal(plan.exitCode, 0, plan.stderr);
    const planId = jobIdIn(plan.stdout);
    assert.match(plan.stdout, /- \*\*Agent\*\*: plan/);
    assert.match(plan.stdout, /### Plan awaiting approval/);
    assert.doesNotMatch(plan.stdout, /### Verify/);

    const build = await run("approve", planId.slice(0, -2), "Keep", "it", "short");
    assert.equal(build.exitCode, 0, build.stderr);
    assert.match(build.stdout, /- \*\*Agent\*\*: build/);
    assert.match(build.stdout, /### Verify[\s\S]*passed/);
    assert.match(lastPrompt(calls), /Notes from the reviewer:\nKeep it short$/);

    const again = await run("approve", planId);
    assert.equal(again.exitCode, 3);
    assert.match(again.stderr, /already approved/);
    const result = await run("result", planId);
    assert.match(result.stdout, /### Plan\n\nApproved; job task-/);
  });

  it("task --resume-job <plan> --approve works without text, in the background too, and inherits the plan's flags", async (t) => {
    const { baseUrl, calls } = await serveV2(t);
    const run = cli(t, baseUrl);
    const plan = await run("task", "--plan-first", "--verify", "exit 0", "Add a greeting");
    const planId = jobIdIn(plan.stdout);
    const started = await run("task", "--background", "--resume-job", planId, "--approve");
    assert.equal(started.exitCode, 0, started.stderr);
    const jobId = captured(started.stdout, /background: (\S+)/);
    const again = await run("task", "--resume-job", planId, "--approve");
    assert.equal(again.exitCode, 3);
    assert.match(again.stderr, new RegExp(`already approved; job ${jobId}`));
    const done = await run("wait-and-result", jobId, "--max-wait", "10");
    assert.equal(done.exitCode, 0, done.stderr);
    assert.match(done.stdout, /### Verify[\s\S]*`exit 0`[\s\S]*passed/);
    assert.match(done.stdout, /- \*\*Agent\*\*: build/);
    assert.equal(lastPrompt(calls), lib.approvalPrompt(""));
    assert.equal(jsonField((await run("status", planId, "--json")).stdout, "job", "status"), "completed");
    assert.match((await run("result", planId)).stdout, new RegExp(`Approved; job ${jobId}`));
  });

  it("rejects bad combinations with exit code 3", async (t) => {
    const { baseUrl } = await serveV2(t);
    const run = cli(t, baseUrl);
    const cases: ReadonlyArray<readonly [ReadonlyArray<string>, RegExp]> = [
      [["task", "--verify-retries", "2", "x"], /needs --verify/],
      [["task", "--plan-first", "--approve", "x"], /not both/],
      [["task", "--plan-first", "--agent", "plan", "x"], /leave out --agent plan/],
      [["task", "--approve", "x"], /needs --resume-job/],
      [["task", "--agent", "plan", "--verify", "exit 0", "--verify-retries", "1", "x"], /plan agent is read-only/],
      [["approve"], /needs the ID/],
    ];
    for (const [args, pattern] of cases) {
      const res = await run(...args);
      assert.equal(res.exitCode, 3, args.join(" "));
      assert.match(res.stderr, pattern);
    }
    const plain = await run("task", "Just do it");
    const id = jobIdIn(plain.stdout);
    const notPlan = await run("approve", id);
    assert.equal(notPlan.exitCode, 3);
    assert.match(notPlan.stderr, /not a --plan-first task/);
  });

  it("a revision keeps the plan's flags, and only the revised plan can be approved", async (t) => {
    const { baseUrl, calls } = await serveV2(t);
    const run = cli(t, baseUrl);
    const plan = await run("task", "--plan-first", "--verify", "exit 0", "Add a greeting");
    const planId = jobIdIn(plan.stdout);
    const revised = await run("task", "--resume-job", planId, "--plan-first", "Use", "French");
    assert.equal(revised.exitCode, 0, revised.stderr);
    const revisedId = jobIdIn(revised.stdout);
    assert.match(lastPrompt(calls), /Feedback:\nUse French$/);
    assert.match((await run("result", planId)).stdout, new RegExp(`Revised; approve the revised plan of job ${revisedId}`));
    const old = await run("approve", planId);
    assert.equal(old.exitCode, 3);
    assert.match(old.stderr, /was revised/);
    const build = await run("approve", revisedId);
    assert.equal(build.exitCode, 0, build.stderr);
    assert.match(build.stdout, /### Verify[\s\S]*`exit 0`[\s\S]*passed/);
  });

  it("approve --verify-retries alone overrides the retries of the plan's --verify", async (t) => {
    const { baseUrl, calls } = await serveV2(t);
    const run = cli(t, baseUrl);
    const plan = await run("task", "--plan-first", "--verify", "echo nope; exit 1", "Add a greeting");
    const planId = jobIdIn(plan.stdout);
    const build = await run("approve", planId, "--verify-retries", "1");
    assert.equal(build.exitCode, 1, build.stderr);
    assert.match(build.stdout, /failed \(2 attempts\)/);
    assert.match(lastPrompt(calls), /^Verification failed/);
  });

  it("refuses an empty --cwd instead of using the current folder", async (t) => {
    const { baseUrl, calls } = await serveV2(t);
    const run = cli(t, baseUrl);
    const res = await run("review", "--cwd", "");
    assert.equal(res.exitCode, 3);
    assert.match(res.stderr, /workspace directory is empty/);
    assert.equal(calls.length, 0);
  });

  it("fails a CLI task whose verify fails, with the verify output in the report", async (t) => {
    const { baseUrl } = await serveV2(t);
    const run = cli(t, baseUrl);
    const res = await run("task", "--verify", "echo nope; exit 4", "Do it");
    assert.equal(res.exitCode, 1);
    assert.match(res.stdout, /### Error\n\nVerify failed after 1 attempt\(s\)/);
    assert.match(res.stdout, /### Verify[\s\S]*failed \(1 attempt\)[\s\S]*nope/);
  });
});

describe("cross-review", () => {
  function writeJob(fields: JsonRecord): string {
    const job = lib.createJobRecord(workspace, "task", { request: { isWrite: true }, agent: "build", ...fields });
    lib.upsertJob(workspace, { id: job.id, status: "completed", completedAt: new Date().toISOString(), ...fields });
    return job.id;
  }

  function runHook(event: string, input: object) {
    return runCommand(process.execPath, [HOOK_SCRIPT, event], {
      cwd: workspace, input: JSON.stringify(input), env: { OPENCODE_COMPANION_DATA: dataDir, CLAUDE_PROJECT_DIR: "" },
    });
  }

  const additionalContext = (stdout: string): string => String(jsonField(stdout, "hookSpecificOutput", "additionalContext"));

  it("recognizes companion calls and their --cwd folders", () => {
    assert.equal(lib.isCompanionCall({ tool_name: "Bash", tool_input: { command: "sh \"/home/u/.claude/plugins/cache/m/opencode/3.0.0/scripts/run.sh\" task" } }), true);
    assert.equal(lib.isCompanionCall({ tool_name: "Bash", tool_input: { command: "sh \"${CLAUDE_PLUGIN_ROOT}/scripts/run.sh\" status" } }), true);
    assert.equal(lib.isCompanionCall({ tool_name: "Bash", tool_input: { command: "node C:/x/opencode-companion.mjs status" } }), true);
    assert.equal(lib.isCompanionCall({ tool_name: "Bash", tool_input: { command: "ls" } }), false);
    assert.equal(lib.isCompanionCall({ tool_name: "Bash", tool_input: { command: "sh ./run.sh build" } }), false);
    assert.equal(lib.isCompanionCall({ tool_name: "Bash", tool_input: { command: "sh /work/app/scripts/run.sh" } }), false);
    assert.equal(lib.isCompanionCall({ tool_name: "Agent", tool_input: { subagent_type: "opencode:opencode-worker" } }), true);
    assert.equal(lib.isCompanionCall({ tool_name: "Agent", tool_input: { subagent_type: "general-purpose" } }), false);
    assert.ok(lib.cwdArguments({ command: "run.sh task --cwd \"C:\\repo a\"" }).includes("C:/repo a"));
    assert.ok(lib.cwdArguments({ prompt: "Fix it\ncwd: /b" }, { windows: false }).includes("/b"));
    assert.ok(lib.cwdArguments({ prompt: "--cwd=/c do" }, { windows: false }).includes("/c"));
    assert.deepEqual(lib.cwdArguments({ command: "run.sh task --cwd /d/repo x" }, { windows: true }), ["D:/repo"]);
    assert.deepEqual(lib.cwdArguments({ command: "run.sh task --cwd \"/c\"" }, { windows: true }), ["C:/"]);
    assert.deepEqual(lib.cwdArguments({ command: "run.sh task --cwd /tmp/x" }, { windows: true }), ["/tmp/x"]);
    assert.deepEqual(lib.cwdArguments({ command: "run.sh task --cwd /d/repo" }, { windows: false }), ["/d/repo"]);
  });

  it("runs the PostToolUse hook for Bash only on commands that run run.sh", () => {
    const groups = records(jsonField(fs.readFileSync(path.resolve("plugins/opencode/hooks/hooks.json"), "utf8"), "hooks", "PostToolUse"));
    const bash = groups.find((group) => group["matcher"] === "Bash");
    assert.deepEqual(records(bash?.["hooks"]).map((hook) => hook["if"]), ["Bash(*run.sh*)"]);
    assert.ok(groups.some((group) => group["matcher"] === "Agent|Task"
      && records(group["hooks"]).every((hook) => /cross-review-hook\.mjs PostToolUse/.test(String(hook["command"])))));
  });

  it("is silent while the crossReview setting is off", async () => {
    writeJob({ filesChanged: { files: ["a.js"], stat: null } });
    assert.deepEqual(lib.pendingCrossReviews(workspace), []);
    const res = await runHook("Stop", { cwd: workspace, session_id: "s" });
    assert.equal(res.stdout.trim(), "");
  });

  it("tells Claude once to review a write job's diff", async () => {
    lib.setConfigValue(workspace, "crossReview", true);
    const changed = writeJob({ filesChanged: { files: ["src/app.js"], stat: null }, title: "Greeting", verify: { cmd: "npm test", passed: true, attempts: 1, output: "" } });
    writeJob({ filesChanged: { files: [], stat: null } });
    writeJob({ agent: "plan", filesChanged: { files: ["x.js"], stat: null } });
    writeJob({ filesChanged: { files: ["old.js"], stat: null }, completedAt: new Date(Date.now() - 2 * lib.CROSS_REVIEW_WINDOW_MS).toISOString() });
    writeJob({ filesChanged: { files: ["other.js"], stat: null }, sessionId: "another-claude-session" });

    const ignored = await runHook("PostToolUse", { tool_name: "Bash", tool_input: { command: "ls" }, cwd: workspace, session_id: "s" });
    assert.equal(ignored.stdout.trim(), "");

    const res = await runHook("PostToolUse", { tool_name: "Bash", tool_input: { command: `sh "/plugins/opencode/scripts/run.sh" wait-and-result x --cwd "${workspace}"` }, cwd: "/", session_id: "s" });
    assert.equal(res.exitCode, 0, res.stderr);
    assert.equal(jsonField(res.stdout, "hookSpecificOutput", "hookEventName"), "PostToolUse");
    const context = additionalContext(res.stdout);
    assert.match(context, /Cross-review/);
    assert.match(context, new RegExp(`Job ${changed} "Greeting" \\(completed\\) changed 1 file\\(s\\): src/app\\.js\\. Verify \`npm test\` passed\\.`));
    for (const file of ["x.js", "old.js", "other.js"]) assert.doesNotMatch(context, new RegExp(file));
    assert.ok(field(stored(changed), "crossReview", "notifiedAt"));

    const again = await runHook("Stop", { cwd: workspace, session_id: "s" });
    assert.equal(again.stdout.trim(), "");
  });

  it("blocks a stop once for an isolated job and points at its worktree", async () => {
    lib.setConfigValue(workspace, "crossReview", true);
    const id = writeJob({ filesChanged: { files: ["b.js"], stat: null }, worktree: { path: "/data/wt/x", branch: "opencode/x", base: "abc123" } });
    const res = await runHook("Stop", { cwd: workspace, session_id: "s" });
    assert.equal(jsonField(res.stdout, "decision"), "block");
    assert.match(String(jsonField(res.stdout, "reason")), new RegExp(`Job ${id} .*isolated worktree.*git -C "/data/wt/x" diff abc123`));
    assert.equal((await runHook("Stop", { cwd: workspace, session_id: "s" })).stdout.trim(), "");
  });

  it("leaves subagent tool calls to the main thread", async () => {
    lib.setConfigValue(workspace, "crossReview", true);
    writeJob({ filesChanged: { files: ["c.js"], stat: null } });
    const sub = await runHook("PostToolUse", { tool_name: "Bash", agent_id: "a1", tool_input: { command: "sh run.sh task" }, cwd: workspace });
    assert.equal(sub.stdout.trim(), "");
    const main = await runHook("PostToolUse", { tool_name: "Agent", tool_input: { subagent_type: "opencode:opencode-worker", prompt: `--cwd ${workspace} fix` } });
    assert.match(additionalContext(main.stdout), /c\.js/);
  });
});
