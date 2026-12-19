import "./server-env.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { abortFailure } from "../../../plugins/opencode/src/core/task-runner.ts";
import { runTaskPromise } from "../../promise-api/jobs.ts";
import type { JobRequest } from "../../../plugins/opencode/src/core/domain/job.ts";
import { commandContext } from "../../../plugins/opencode/src/lib/cli.ts";
import { GLOBAL_SCOPE, setConfigValue } from "../../../plugins/opencode/src/lib/config.ts";
import { CompanionError, EXIT } from "../../../plugins/opencode/src/lib/errors.ts";
import { loadExtensions } from "../../../plugins/opencode/src/lib/extensions.ts";
import { findJob } from "../../../plugins/opencode/src/lib/job-control.ts";
import { JobAbortError, listJobHooks, registerJobHook, unregisterJobHook } from "../../../plugins/opencode/src/lib/job-hooks.ts";
import { DEFAULT_APPROVAL_NOTE } from "../../../plugins/opencode/src/lib/plan-first.ts";
import { TASK_SCHEMA } from "../../../plugins/opencode/src/lib/task-options.ts";
import { spawnJobProcess } from "../../promise-api/jobs.ts";
import { upsertJob } from "../../../plugins/opencode/src/lib/state.ts";
import { createJobRecord } from "../../../plugins/opencode/src/lib/tracked-jobs.ts";
import { field, usageError } from "../../support.ts";
import { type V2Fixture } from "../../v2-fixture.mjs";
import { serveFake, useWorkspace } from "./helpers.ts";

const SESSION = "ses_fixture";
const BASE = { taskText: "Do it", agentName: "build", isWrite: true, resumeSessionId: null, model: null } as const;

afterEach(() => {
  for (const hook of listJobHooks()) if (hook.id.startsWith("hard-")) unregisterJobHook(hook.id);
});

async function runJob(workspace: string, request: JobRequest, fields: Record<string, unknown> = {}): Promise<string> {
  const job = createJobRecord(workspace, "task", { request, ...fields });
  await runTaskPromise(workspace, job.id, request);
  return job.id;
}

const prompts = (server: V2Fixture): string[] =>
  server.calls.filter((call) => call.path === `/api/session/${SESSION}/prompt`).map((call) => String(field(call.body, "text")));

describe("task option validators", () => {
  const parse = async (workspace: string, ...argv: string[]) => {
    await loadExtensions();
    return commandContext(["--cwd", workspace, ...argv], { ...TASK_SCHEMA }, "task");
  };

  it("names the flag that conflicts with the build agent, and refuses retries for a read-only agent", async (t) => {
    const workspace = useWorkspace(t);
    await assert.rejects(parse(workspace, "--plan-first", "--agent", "plan", "x"), usageError(/--plan-first builds with the build agent; leave out --agent plan/));
    await assert.rejects(parse(workspace, "--approve", "--resume-job", "x", "--agent", "explore"), usageError(/--approve builds with the build agent; leave out --agent explore/));
    await assert.rejects(parse(workspace, "--plan-first", "--approve", "x"), usageError(/not both/));
    await assert.rejects(parse(workspace, "--approve", "x"), usageError(/--approve needs --resume-job/));
    await assert.rejects(parse(workspace, "--agent", "plan", "--verify", "true", "--verify-retries", "1", "x"), usageError(/plan agent is read-only/));
    const plain = await parse(workspace, "--plan-first", "--agent", "build", "x");
    assert.equal(plain.options["plan-first"], true);
    const noRetries = await parse(workspace, "--agent", "plan", "--verify", "true", "--verify-retries", "0", "x");
    assert.equal(noRetries.options["verify-retries"], "0");
  });

  it("gives an approval without text the default note, unless it has a prompt file or text", async (t) => {
    const workspace = useWorkspace(t);
    const bare = await parse(workspace, "--approve", "--resume-job", "task-x");
    assert.deepEqual(bare.positional, [DEFAULT_APPROVAL_NOTE]);
    const withText = await parse(workspace, "--approve", "--resume-job", "task-x", "ship it");
    assert.deepEqual(withText.positional, ["ship it"]);
    const file = path.join(workspace, "notes.txt");
    fs.writeFileSync(file, "notes");
    const withFile = await parse(workspace, "--approve", "--resume-job", "task-x", "--prompt-file", file);
    assert.deepEqual(withFile.positional, []);
  });

  it("makes the folder the caller named absolute for the verify command", async (t) => {
    const workspace = useWorkspace(t);
    const sub = path.join(workspace, "sub");
    fs.mkdirSync(sub);
    const parsed = await parse(workspace, "--verify", "true", "--workspace", sub, "x");
    assert.equal(parsed.options["workspace"], sub);
  });

  it("lets a revision inherit the flags of the plan it revises, but not over its own", async (t) => {
    const workspace = useWorkspace(t);
    const folder = path.join(workspace, "pkg");
    fs.mkdirSync(folder);
    const plan = createJobRecord(workspace, "task", {
      status: "completed", opencodeSessionId: SESSION, planApproval: { status: "pending", approvedBy: null },
      request: { flags: { verify: "npm test", "max-cost": "2", cwd: folder, nested: { a: 1 }, list: ["a", "b"], numbered: 5 } },
    });
    const revised = await parse(workspace, "--plan-first", "--resume-job", plan.id, "--verify", "own", "fewer files");
    assert.equal(revised.options["verify"], "own");
    assert.equal(revised.options["max-cost"], "2");
    assert.equal(revised.options["cwd"], folder);
    assert.deepEqual(revised.options["list"], ["a", "b"]);
    assert.equal("nested" in revised.options, false, "an object is not a command-line value");
    assert.equal("numbered" in revised.options, false);

    upsertJob(workspace, { id: plan.id, planApproval: { status: "approved", approvedBy: "task-b" } });
    const approved = await parse(workspace, "--plan-first", "--resume-job", plan.id, "again");
    assert.equal("max-cost" in approved.options, false, "only a pending plan lends its flags");
    const unknown = await parse(workspace, "--plan-first", "--resume-job", "task-nowhere", "x");
    assert.equal("verify" in unknown.options, false);
  });
});

describe("plan-first and approve runs", () => {
  it("plans read-only with the plan agent, then a revision supersedes the earlier plan", async (t) => {
    const workspace = useWorkspace(t);
    const server = await serveFake(t);
    await loadExtensions();
    const first = await runJob(workspace, { ...BASE, flags: { "plan-first": true } });
    const stored = findJob(workspace, first);
    assert.deepEqual([stored?.status, stored?.agent, field(stored, "planApproval", "status")], ["completed", "plan", "pending"]);
    assert.match(prompts(server)[0] ?? "", /^Plan first\./);

    const second = await runJob(workspace, { ...BASE, taskText: "fewer files", resumeSessionId: SESSION, flags: { "plan-first": true } });
    assert.match(prompts(server)[1] ?? "", /Revise your plan above/);
    assert.deepEqual(field(findJob(workspace, first), "planApproval"), { status: "superseded", approvedBy: null, supersededBy: second });
    assert.equal(findJob(workspace, second)?.parentJobId, first);
    assert.equal(field(findJob(workspace, second), "planApproval", "status"), "pending");
  });

  it("builds an approved plan: the prompt, the reservation and the link to the plan", async (t) => {
    const workspace = useWorkspace(t);
    const server = await serveFake(t);
    await loadExtensions();
    const plan = await runJob(workspace, { ...BASE, flags: { "plan-first": true } }, { opencodeSessionId: SESSION });
    const builder = await runJob(workspace, { ...BASE, taskText: "ship it", resumeSessionId: SESSION, flags: { approve: true, "resume-job": plan } });
    assert.match(prompts(server).at(-1) ?? "", /The plan above is approved\.[\s\S]*Notes from the reviewer:\nship it/);
    assert.deepEqual([field(findJob(workspace, plan), "planApproval", "status"), field(findJob(workspace, plan), "planApproval", "approvedBy")], ["approved", builder]);
    assert.equal(findJob(workspace, builder)?.parentJobId, plan);
  });

  it("builds even when the plan reference matches nothing, and does not mark any plan", async (t) => {
    const workspace = useWorkspace(t);
    await serveFake(t);
    await loadExtensions();
    const builder = await runJob(workspace, { ...BASE, resumeSessionId: SESSION, flags: { approve: true, "resume-job": "task-nowhere" } });
    assert.equal(findJob(workspace, builder)?.status, "completed");
    assert.equal(findJob(workspace, builder)?.parentJobId ?? null, null);
  });

  it("leaves a plan that failed in the planning state, so it cannot be approved", async (t) => {
    const workspace = useWorkspace(t);
    await serveFake(t, { outcome: "failed" });
    await loadExtensions();
    const request: JobRequest = { ...BASE, flags: { "plan-first": true } };
    const job = createJobRecord(workspace, "task", { request });
    await assert.rejects(runTaskPromise(workspace, job.id, request));
    assert.equal(findJob(workspace, job.id)?.status, "failed");
    assert.equal(field(findJob(workspace, job.id), "planApproval", "status"), "planning");
  });

  it("does not run verify in the plan phase", async (t) => {
    const workspace = useWorkspace(t);
    await serveFake(t);
    await loadExtensions();
    const plan = await runJob(workspace, { ...BASE, flags: { "plan-first": true, verify: "exit 1" } });
    assert.equal(findJob(workspace, plan)?.status, "completed");
    assert.equal(field(findJob(workspace, plan), "verify") ?? null, null);
  });
});

describe("verify runs", () => {
  it("records a passing verify and a failing one that is retried with the configured verify model", async (t) => {
    const workspace = useWorkspace(t);
    const server = await serveFake(t, { onPrompt: (text, request) => {
      if (/Verification failed/.test(text) && request.directory) fs.writeFileSync(path.join(request.directory, "marker"), "ok");
    } });
    await loadExtensions();
    setConfigValue(GLOBAL_SCOPE, ["commandModels", "verify"], "vendor/requested");
    const passing = await runJob(workspace, { ...BASE, flags: { verify: "exit 0" } });
    assert.deepEqual(field(findJob(workspace, passing), "verify", "passed"), true);
    assert.equal(field(findJob(workspace, passing), "verify", "attempts"), 1);

    const marker = path.join(workspace, "marker");
    const failing = await runJob(workspace, { ...BASE, flags: { verify: `test -f "${marker.replaceAll("\\", "/")}"`, "verify-retries": "1", cwd: workspace } }, { workspace });
    assert.equal(findJob(workspace, failing)?.status, "completed", "the fix-up wrote the marker, so the second run passes");
    assert.equal(field(findJob(workspace, failing), "verify", "passed"), true);
    assert.equal(field(findJob(workspace, failing), "verify", "attempts"), 2);
    assert.ok(prompts(server).some((text) => /Verification failed: .* \(retry 1 of 1\)/.test(text)));
    assert.ok(server.calls.some((call) => call.path === `/api/session/${SESSION}/model` && field(call.body, "model", "id") === "requested"), "the verify model is used for the fix-up");
  });

  it("sends progress to the onProgress hooks during the fix-up turn", async (t) => {
    const workspace = useWorkspace(t);
    await serveFake(t);
    await loadExtensions();
    let seen = 0;
    registerJobHook({ id: "hard-progress", onProgress: () => void (seen += 1) });
    const job = createJobRecord(workspace, "task", { request: { ...BASE, flags: { verify: "exit 3", "verify-retries": "1" } } });
    await assert.rejects(runTaskPromise(workspace, job.id, { ...BASE, flags: { verify: "exit 3", "verify-retries": "1" } }));
    assert.ok(seen > 0, "the hook saw progress");
    assert.equal(field(findJob(workspace, job.id), "verify", "attempts"), 2);
  });
});

describe("the task runner", () => {
  it("maps a watchdog's stop reason to its failure", () => {
    assert.equal(abortFailure(new JobAbortError("budget: spent $1")).constructor.name, "BudgetExceededError");
    assert.equal(abortFailure(new JobAbortError("size: 900 files")).constructor.name, "SizeExceededError");
    assert.equal(abortFailure(new JobAbortError("timeout: 60s")).constructor.name, "TimeoutExceededError");
    assert.equal(abortFailure(new JobAbortError("a hook said stop")).constructor.name, "CommandFailedError");
    assert.equal(abortFailure(new JobAbortError("a hook said stop")).message, "a hook said stop");
  });

  it("rejects a job whose request does not decode", async (t) => {
    const workspace = useWorkspace(t);
    await serveFake(t);
    const job = createJobRecord(workspace, "task", {});
    await assert.rejects(runTaskPromise(workspace, job.id, { taskText: 5 }), /has no valid request/);
  });

  it("does not complete a job that was cancelled while it ran", async (t) => {
    const workspace = useWorkspace(t);
    const job = createJobRecord(workspace, "task", { request: BASE });
    await serveFake(t, { onPrompt: () => {
      upsertJob(workspace, { id: job.id, status: "cancelled" });
    } });
    await assert.rejects(runTaskPromise(workspace, job.id, BASE), /was cancelled before it finished/);
    assert.equal(findJob(workspace, job.id)?.status, "cancelled");
  });

  it("refuses to start a job that was cancelled before it started", async (t) => {
    const workspace = useWorkspace(t);
    await serveFake(t);
    const job = createJobRecord(workspace, "task", { request: BASE, status: "cancelled" });
    await assert.rejects(runTaskPromise(workspace, job.id, BASE), /was cancelled before it started/);
    assert.equal(findJob(workspace, job.id)?.status, "cancelled");
  });

  it("stops a run when the caller aborts it", async (t) => {
    const workspace = useWorkspace(t);
    await serveFake(t, { stall: true, outcome: "succeeded" });
    const job = createJobRecord(workspace, "task", { request: BASE });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 400);
    await assert.rejects(runTaskPromise(workspace, job.id, BASE, controller.signal));
    assert.notEqual(findJob(workspace, job.id)?.status, "completed");
  });

  it("fails a worker that cannot start and records why", async (t) => {
    const workspace = useWorkspace(t);
    const missing = path.join(workspace, "no-such-folder");
    const job = createJobRecord(missing, "task", { status: "pending" });
    await assert.rejects(spawnJobProcess(missing, job.id, "task-worker"), (error: unknown) => error instanceof CompanionError && error.exitCode === EXIT.FAILED && /Worker did not start/.test(error.message));
    const stored = findJob(missing, job.id);
    assert.equal(stored?.status, "failed");
    assert.match(stored?.errorMessage ?? "", /Worker did not start/);
  });
});
