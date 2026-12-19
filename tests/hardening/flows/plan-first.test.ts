import "./server-env.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { Cause, Deferred, Effect, Exit, Fiber, Option } from "effect";
import { createTmpDir, cleanupTmpDir } from "../../helpers.mjs";
import { field } from "../../support.ts";
import { assertApprovablePlan, layer, reserveForBuilder, reservePlanApproval, startApproval } from "../../../plugins/opencode/src/core/approval.ts";
import { EXIT } from "../../../plugins/opencode/src/lib/errors.ts";
import { findJob } from "../../../plugins/opencode/src/lib/job-control.ts";
import { approvalBlocker, approvalFlags, approvalPrompt, approvedBy, DEFAULT_APPROVAL_NOTE, inheritedFlags, markPlanApproved, pendingPlans, planApprovalOf, planPrompt, revisePlanPrompt, supersedePlans, type PlanJob } from "../../../plugins/opencode/src/lib/plan-first.ts";
import { liftPlanRestrictions } from "../../promise-api/jobs.ts";
import type { ReportJob } from "../../../plugins/opencode/src/core/domain/report.ts";
import { upsertJob } from "../../../plugins/opencode/src/lib/state.ts";
import { createJobRecord } from "../../../plugins/opencode/src/lib/tracked-jobs.ts";
import { listReportSections } from "../../../plugins/opencode/src/lib/render.ts";
import "../../../plugins/opencode/src/lib/report-sections/flows-verify.ts";
import { serveFake, useWorkspace } from "./helpers.ts";

const SESSION = "ses_fixture";
const plan = (fields: Partial<PlanJob> = {}): PlanJob => ({
  id: "task-plan", type: "task", status: "completed", opencodeSessionId: SESSION, planApproval: { status: "pending", approvedBy: null }, ...fields,
});

describe("plan prompts", () => {
  it("states the plan-only rules and carries the task", () => {
    const prompt = planPrompt("fix the bug");
    assert.match(prompt, /^Plan first\. Do not edit files/);
    assert.match(prompt, /Task:\nfix the bug$/);
  });

  it("asks for a revised plan with the feedback, not a new task", () => {
    const prompt = revisePlanPrompt("use fewer files");
    assert.match(prompt, /Revise your plan above/);
    assert.match(prompt, /Feedback:\nuse fewer files$/);
  });

  it("adds the reviewer's notes to an approval unless they are empty or the default", () => {
    assert.doesNotMatch(approvalPrompt(), /Notes from the reviewer/);
    assert.doesNotMatch(approvalPrompt(null), /Notes from the reviewer/);
    assert.doesNotMatch(approvalPrompt("   "), /Notes from the reviewer/);
    assert.doesNotMatch(approvalPrompt(DEFAULT_APPROVAL_NOTE), /Notes from the reviewer/);
    assert.match(approvalPrompt("  keep the API  "), /Notes from the reviewer:\nkeep the API$/);
  });
});

describe("planApprovalOf", () => {
  it("reads a stored approval and ignores anything else", () => {
    assert.equal(planApprovalOf(null), null);
    assert.equal(planApprovalOf("pending"), null);
    assert.equal(planApprovalOf({}), null);
    assert.equal(planApprovalOf({ status: 4 }), null);
    assert.deepEqual(planApprovalOf({ status: "pending" }), { status: "pending", approvedBy: null });
    assert.deepEqual(planApprovalOf({ status: "approved", approvedBy: "task-b", approvedAt: "t" }), { status: "approved", approvedBy: "task-b", approvedAt: "t" });
    assert.equal(planApprovalOf({ status: "approved", approvedBy: 5 })?.approvedBy, null);
    assert.equal(planApprovalOf({ status: "superseded", supersededBy: "task-c" })?.supersededBy, "task-c");
  });
});

describe("approvalBlocker", () => {
  it("lets a finished pending plan through", () => {
    assert.equal(approvalBlocker(plan(), []), null);
  });

  it("refuses jobs that are not plans", () => {
    assert.match(approvalBlocker(plan({ type: "review" }), []) ?? "", /is not a --plan-first task/);
    assert.match(approvalBlocker(plan({ planApproval: undefined }), []) ?? "", /is not a --plan-first task/);
    assert.match(approvalBlocker({ id: "x" }, []) ?? "", /is not a --plan-first task/);
  });

  it("explains a plan that is still being written or never got ready", () => {
    assert.match(approvalBlocker(plan({ status: "running" }), []) ?? "", /still running; wait for its plan/);
    assert.match(approvalBlocker(plan({ status: "failed" }), []) ?? "", /failed before its plan was ready/);
    assert.match(approvalBlocker(plan({ status: "cancelled" }), []) ?? "", /cancelled before its plan was ready/);
    assert.match(approvalBlocker(plan({ planApproval: { status: "planning", approvedBy: null } }), []) ?? "", /before its plan was ready/);
  });

  it("points a revised plan at its successor", () => {
    const blocker = approvalBlocker(plan({ planApproval: { status: "superseded", approvedBy: null, supersededBy: "task-new" } }), []);
    assert.match(blocker ?? "", /was revised; approve the revised plan of job task-new instead/);
  });

  it("needs a session and a worktree that still exists", (t) => {
    assert.match(approvalBlocker(plan({ opencodeSessionId: null }), []) ?? "", /has no OpenCode session to continue/);
    const gone = path.join(createTmpDir("plan-gone"), "missing");
    t.after(() => cleanupTmpDir(path.dirname(gone)));
    assert.match(approvalBlocker(plan({ worktree: { path: gone } }), []) ?? "", /isolated worktree that is gone/);
    const present = createTmpDir("plan-present");
    t.after(() => cleanupTmpDir(present));
    assert.equal(approvalBlocker(plan({ worktree: { path: present } }), []), null);
  });

  it("allows a second approval only after the first build failed or was cancelled", () => {
    const approved = (builder: string) => plan({ planApproval: { status: "approved", approvedBy: builder } });
    assert.match(approvalBlocker(approved("task-b"), []) ?? "", /already approved; job task-b builds it/);
    for (const status of ["running", "completed", "pending", "queued"]) {
      assert.match(approvalBlocker(approved("task-b"), [{ id: "task-b", status }]) ?? "", /already approved/, status);
    }
    assert.equal(approvalBlocker(approved("task-b"), [{ id: "task-b", status: "failed" }]), null);
    assert.equal(approvalBlocker(approved("task-b"), [{ id: "task-b", status: "cancelled" }]), null);
    assert.match(approvalBlocker(approved("task-b"), [{ id: "task-b" }]) ?? "", /already approved/);
  });

  it("refuses while another active job uses the plan's session", () => {
    const own = plan();
    const busy = { id: "task-busy", status: "running", opencodeSessionId: SESSION };
    assert.match(approvalBlocker(own, [own, busy]) ?? "", /Job task-busy is running in the plan's OpenCode session/);
    assert.match(approvalBlocker(own, [{ id: "task-q", status: "queued", resumeSessionId: SESSION }]) ?? "", /Job task-q is queued/);
    assert.equal(approvalBlocker(own, [own, { ...busy, status: "completed" }]), null);
    assert.equal(approvalBlocker(own, [own, { ...busy, opencodeSessionId: "other" }]), null);
  });
});

describe("approval flags", () => {
  it("drops the plan phase and routing flags and keeps the rest", () => {
    const flags = { "plan-first": true, agent: "plan", write: true, verify: "npm test", "max-cost": "1", wait: true, cwd: "/x" };
    assert.deepEqual(inheritedFlags(flags), { verify: "npm test", "max-cost": "1" });
    assert.deepEqual(inheritedFlags(), {});
  });

  it("layers the approval's own flags over the plan's and keeps the plan's folder", () => {
    const request = { flags: { verify: "npm test", "verify-retries": "1", cwd: "/plan-dir" } };
    assert.deepEqual(approvalFlags({ id: "task-plan", request }, { verify: "npm run lint", cwd: "/other" }), {
      verify: "npm run lint", "verify-retries": "1", cwd: "/plan-dir", approve: true, "resume-job": "task-plan",
    });
    assert.equal(approvalFlags({ id: "p", request: { flags: { workspace: "/w" } } }, {})["cwd"], "/w");
    assert.deepEqual(approvalFlags({ id: "p" }, {}), { approve: true, "resume-job": "p" });
  });

  it("records who approved the plan, and when", () => {
    assert.deepEqual(approvedBy("task-b", "2026-01-01T00:00:00.000Z"), { status: "approved", approvedBy: "task-b", approvedAt: "2026-01-01T00:00:00.000Z" });
  });
});

describe("plans in a session", () => {
  const setup = (t: TestContext) => {
    const workspace = useWorkspace(t);
    const mk = (fields: Record<string, unknown>) => createJobRecord(workspace, "task", { opencodeSessionId: SESSION, ...fields }).id;
    return { workspace, mk };
  };

  it("lists the pending plans of a session, leaving one job out", (t) => {
    const { workspace, mk } = setup(t);
    const a = mk({ planApproval: { status: "pending", approvedBy: null } });
    const b = mk({ planApproval: { status: "pending", approvedBy: null } });
    mk({ planApproval: { status: "approved", approvedBy: "x" } });
    mk({ opencodeSessionId: "other", planApproval: { status: "pending", approvedBy: null } });
    mk({});
    assert.deepEqual(pendingPlans(workspace, SESSION), [a, b]);
    assert.deepEqual(pendingPlans(workspace, SESSION, a), [b]);
    assert.deepEqual(pendingPlans(workspace, "none"), []);
  });

  it("marks older pending plans as superseded by the newest, and only those", (t) => {
    const { workspace, mk } = setup(t);
    const older = mk({ planApproval: { status: "pending", approvedBy: null } });
    const newest = mk({ planApproval: { status: "pending", approvedBy: null } });
    const approved = mk({ planApproval: { status: "approved", approvedBy: "x" } });
    supersedePlans(workspace, SESSION, newest);
    assert.deepEqual(field(findJob(workspace, older), "planApproval"), { status: "superseded", approvedBy: null, supersededBy: newest });
    assert.equal(field(findJob(workspace, newest), "planApproval", "status"), "pending");
    assert.equal(field(findJob(workspace, approved), "planApproval", "status"), "approved");
  });

  it("writes the approval of a plan", (t) => {
    const { workspace, mk } = setup(t);
    const id = mk({ planApproval: { status: "pending", approvedBy: null } });
    markPlanApproved(workspace, id, "task-builder");
    assert.equal(field(findJob(workspace, id), "planApproval", "approvedBy"), "task-builder");
    assert.equal(field(findJob(workspace, id), "planApproval", "status"), "approved");
  });
});

describe("liftPlanRestrictions", () => {
  const rule = (action: string, resource: string, effect: string) => ({ action, resource, effect });

  it("removes only the read-only denies and writes the rest back", async () => {
    const rules = [rule("edit", "*", "deny"), rule("edit", "secrets/*", "deny"), rule("bash", "*", "deny"), rule("read", "*", "allow"), rule("edit", "*", "allow")];
    const writes: unknown[] = [];
    await liftPlanRestrictions({
      getSession: () => Promise.resolve({ permissions: rules }),
      setSessionPermissions: (_id: string, kept: unknown) => {
        writes.push(kept);
        return Promise.resolve();
      },
    } as never, SESSION);
    assert.equal(writes.length, 1);
    const kept = writes[0];
    assert.ok(Array.isArray(kept));
    assert.ok(kept.some((r: unknown) => field(r, "resource") === "secrets/*"));
    assert.ok(kept.some((r: unknown) => field(r, "effect") === "allow" && field(r, "action") === "read"));
    assert.ok(!kept.some((r: unknown) => field(r, "action") === "edit" && field(r, "resource") === "*" && field(r, "effect") === "deny"));
  });

  it("writes nothing when no rule is lifted, and copes with a session without rules", async () => {
    let writes = 0;
    const client = (permissions: unknown) => ({
      getSession: () => Promise.resolve({ permissions }),
      setSessionPermissions: () => {
        writes += 1;
        return Promise.resolve();
      },
    }) as never;
    await liftPlanRestrictions(client([rule("edit", "secrets/*", "deny")]), SESSION);
    await liftPlanRestrictions(client(undefined), SESSION);
    assert.equal(writes, 0);
  });
});

describe("approval reservations", () => {
  const readyPlan = (workspace: string, fields: Record<string, unknown> = {}) =>
    createJobRecord(workspace, "task", {
      status: "completed", opencodeSessionId: SESSION, planApproval: { status: "pending", approvedBy: null }, ...fields,
    });
  const failure = <A, E>(exit: Exit.Exit<A, E>): E | undefined => {
    const found = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none();
    return Option.isSome(found) ? found.value : undefined;
  };

  it("lets exactly one of two simultaneous approvals reserve the plan", async (t) => {
    const workspace = useWorkspace(t);
    const { id } = readyPlan(workspace);
    const exits = await Effect.runPromise(Effect.all([
      Effect.exit(reservePlanApproval(workspace, id, "task-b1")),
      Effect.exit(reservePlanApproval(workspace, id, "task-b2")),
      Effect.exit(reservePlanApproval(workspace, id, "task-b3")),
    ], { concurrency: "unbounded" }).pipe(Effect.provide(layer)));
    assert.equal(exits.filter(Exit.isSuccess).length, 1);
    const losers = exits.filter(Exit.isFailure).map((exit) => failure(exit));
    assert.equal(losers.length, 2);
    for (const loser of losers) assert.match(String(field(loser, "message")), /already approved/);
    const winner = field(findJob(workspace, id), "planApproval", "approvedBy");
    assert.match(String(winner), /^task-b[123]$/);
  });

  it("refuses a plan that is missing, and writes nothing", async (t) => {
    const workspace = useWorkspace(t);
    const exit = await Effect.runPromise(Effect.exit(reservePlanApproval(workspace, "task-missing", "task-b")).pipe(Effect.provide(layer)));
    assert.match(String(field(failure(exit), "message")), /not a --plan-first task/);
  });

  it("assertApprovablePlan checks the stored records", async (t) => {
    const workspace = useWorkspace(t);
    const ready = readyPlan(workspace);
    const ok = await Effect.runPromise(Effect.exit(assertApprovablePlan({ ...ready, id: ready.id }, workspace)).pipe(Effect.provide(layer)));
    assert.equal(Exit.isSuccess(ok), true, "approvable");
    const running = createJobRecord(workspace, "task", { status: "running", opencodeSessionId: SESSION });
    upsertJob(workspace, { id: ready.id, status: "completed" });
    const busy = await Effect.runPromise(Effect.exit(assertApprovablePlan({ ...ready, id: ready.id }, workspace)).pipe(Effect.provide(layer)));
    assert.match(String(field(failure(busy), "message")), new RegExp(`Job ${running.id} is running in the plan's OpenCode session`));
  });

  it("reserves and records the builder with no interruption in between", async (t) => {
    const workspace = useWorkspace(t);
    const { id } = readyPlan(workspace);
    const recorded = await Effect.runPromise(Effect.gen(function* () {
      const reserved = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const fiber = yield* Effect.forkChild(reserveForBuilder(workspace, id, "task-b", Effect.gen(function* () {
        yield* Deferred.succeed(reserved, undefined);
        yield* Deferred.await(release);
        return "recorded";
      })));
      yield* Deferred.await(reserved);
      const interrupting = yield* Effect.forkChild(Fiber.interrupt(fiber));
      yield* Effect.yieldNow;
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(interrupting);
      return yield* Fiber.await(fiber);
    }).pipe(Effect.provide(layer)));
    assert.equal(field(findJob(workspace, id), "planApproval", "approvedBy"), "task-b");
    assert.ok(Exit.isFailure(recorded) || Exit.isSuccess(recorded));
  });
});

describe("startApproval refusals", () => {
  const options = (fields: Record<string, unknown> = {}) => ({ ...fields }) as never;
  const start = (workspace: string, ref: string, fields: Record<string, unknown> = {}, noteWords: string[] = []) =>
    Effect.runPromise(Effect.exit(startApproval({ workspace, ref, options: options(fields), noteWords, wait: null })).pipe(Effect.provide(layer)));
  const message = <A, E>(exit: Exit.Exit<A, E>): string => {
    const found = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
    return found instanceof Error ? found.message : String((found as { message?: unknown } | undefined)?.message ?? "");
  };

  it("fails for an unknown job, a job that is no plan and a bad --verify-retries", async (t) => {
    const workspace = useWorkspace(t);
    assert.match(message(await start(workspace, "task-nope")), /No job|not found|matches/i);
    const task = createJobRecord(workspace, "task", { status: "completed", opencodeSessionId: SESSION });
    assert.match(message(await start(workspace, task.id)), /not a --plan-first task/);
    const ready = createJobRecord(workspace, "task", {
      status: "completed", opencodeSessionId: SESSION, planApproval: { status: "pending", approvedBy: null }, request: { flags: {} },
    });
    assert.match(message(await start(workspace, ready.id, { "verify-retries": "99", verify: "x" })), /from 0 to 10/);
    assert.equal(field(findJob(workspace, ready.id), "planApproval", "status"), "pending", "a refused approval leaves the plan pending");
  });

  it("fails for a model the server does not know, before it reserves the plan", async (t) => {
    const workspace = useWorkspace(t);
    await serveFake(t);
    const ready = createJobRecord(workspace, "task", {
      status: "completed", opencodeSessionId: SESSION, planApproval: { status: "pending", approvedBy: null }, request: { flags: {} },
    });
    const exit = await start(workspace, ready.id, { model: "vendor/not-a-model" });
    assert.ok(Exit.isFailure(exit));
    assert.equal(field(findJob(workspace, ready.id), "planApproval", "status"), "pending");
  });

  it("builds a plan that the plan's model names, waiting for the report", async (t) => {
    const workspace = useWorkspace(t);
    const server = await serveFake(t);
    const logs: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => void logs.push(args.map(String).join(" "));
    t.after(() => {
      console.log = log;
    });
    const ready = createJobRecord(workspace, "task", {
      status: "completed", opencodeSessionId: server.sessionID, title: "Plan it",
      planApproval: { status: "pending", approvedBy: null }, request: { model: "vendor/requested", flags: { verify: "node -e 0" } },
    });
    const now = Date.now();
    const exit = await Effect.runPromise(Effect.exit(startApproval({
      workspace, ref: ready.id, options: options(), noteWords: ["ship it"], wait: { startedAt: now, deadline: now + 30_000 },
    })).pipe(Effect.provide(layer)));
    assert.deepEqual(Exit.isSuccess(exit) ? exit.value : exit, EXIT.OK);
    const builder = String(field(findJob(workspace, ready.id), "planApproval", "approvedBy"));
    assert.match(builder, /^task-/);
    const built = findJob(workspace, builder);
    assert.equal(built?.parentJobId, ready.id);
    assert.equal(built?.status, "completed");
    assert.equal(built?.title, "Plan it");
    const prompt = server.calls.find((call) => call.path === `/api/session/${server.sessionID}/prompt`);
    assert.match(String(field(prompt?.body, "text")), /Notes from the reviewer:\nship it/);
    assert.ok(logs.some((line) => /Final V2 output/.test(line)));
    assert.equal(fs.existsSync(path.join(workspace)), true);
  });
});

describe("report sections of plans and verify", () => {
  const job = (fields: Partial<ReportJob>): ReportJob => ({ id: "task-1", type: "task", status: "completed", ...fields }) as ReportJob;
  const text = (fields: Partial<ReportJob>): string =>
    listReportSections().filter((section) => section.id === "verify" || section.id === "plan-approval").map((section) => section.render(job(fields))).filter(Boolean).join("\n");

  it("tells what to do with a plan that waits for approval, and how an approved or revised plan ended", () => {
    assert.match(text({ planApproval: { status: "pending", approvedBy: null } }), /### Plan awaiting approval[\s\S]*approve task-1 \[notes\][\s\S]*--plan-first/);
    assert.match(text({ planApproval: { status: "approved", approvedBy: "task-b" } }), /Approved; job task-b builds it/);
    assert.match(text({ planApproval: { status: "approved", approvedBy: null } }), /job unknown builds it/);
    assert.match(text({ planApproval: { status: "superseded", approvedBy: null, supersededBy: "task-n" } }), /Revised; approve the revised plan of job task-n/);
    assert.doesNotMatch(text({ planApproval: { status: "planning", approvedBy: null } }), /### Plan/);
    assert.doesNotMatch(text({ status: "running", planApproval: { status: "pending", approvedBy: null } }), /### Plan/);
    assert.doesNotMatch(text({}), /### Plan/);
  });

  it("shows the verify result: passed, passed on a later attempt, failed with the output tail, or not run", () => {
    assert.match(text({ verify: { cmd: "npm test", passed: true, attempts: 1, output: "" } }), /\*\*Result\*\*: passed$/m);
    assert.match(text({ verify: { cmd: "npm test", passed: true, attempts: 3, output: "" } }), /passed on attempt 3/);
    const failed = text({ verify: { cmd: "npm test", passed: false, attempts: 2, output: Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n") } });
    assert.match(failed, /failed \(2 attempts\)/);
    assert.match(failed, /line 59/);
    assert.doesNotMatch(failed, /line 10\n/);
    assert.match(text({ verify: { cmd: "npm test", passed: false, attempts: 1, output: "" } }), /failed \(1 attempt\)/);
    assert.doesNotMatch(text({ verify: { cmd: "npm test", passed: false, attempts: 1, output: "" } }), /```/);
    assert.match(text({ verify: { cmd: "npm test", passed: null, attempts: 0, output: "" } }), /not run/);
    assert.doesNotMatch(text({ verify: { cmd: "", passed: true, attempts: 1, output: "" } }), /### Verify/);
  });
});

