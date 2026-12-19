import assert from "node:assert/strict";
import path from "node:path";
import { describe, it, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Effect } from "effect";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { cli, serveV2, type CliRunner, type RecordedCall } from "./v2-fixture.mjs";
import { formItem, permissionItem, pickInboxItem, permissionDecision, formAnswer, describeInboxItem, renderInbox, waitingInputLines, type InboxItem } from "../plugins/opencode/src/lib/inbox.ts";
import { readPendingInput } from "./promise-api/opencode.ts";
import { saveInbox } from "../plugins/opencode/src/lib/inbox-state.ts";
import { findJob } from "../plugins/opencode/src/lib/job-control.ts";
import { renderStatus } from "../plugins/opencode/src/lib/render.ts";
import { runCommand } from "./promise-api/process.ts";
import { upsertJob } from "../plugins/opencode/src/lib/state.ts";
import { Inbox, InboxWithDeps } from "../plugins/opencode/src/core/services/Inbox.ts";
import { createTmpDir } from "./helpers.mjs";
import { callWhere, field, jsonField, records, usageError, useDataDir, waitFor } from "./support.ts";

const colorForm = () => ({
  id: "frm_color", sessionID: "ses_fixture", title: "Questions",
  metadata: { kind: "question", tool: { messageID: "msg_tool", id: "call_1" } },
  fields: [{
    key: "q0", type: "string", title: "Color", description: "Red or blue?", custom: false,
    options: [{ value: "Red", label: "Red", description: "Warm" }, { value: "Blue", label: "Blue" }],
  }],
});
const shellPermission = () => ({ id: "per_shell", sessionID: "ses_fixture", action: "shell", resources: ["npm test"], save: ["npm *"] });

describe("inbox items", () => {
  it("normalizes forms and permission requests", () => {
    const question = formItem(colorForm());
    assert.equal(question.kind, "question");
    assert.deepEqual(question.fields[0]?.options[0], { value: "Red", label: "Red", description: "Warm" });
    assert.equal(formItem({ ...colorForm(), metadata: {} }).kind, "form");
    assert.equal(formItem({ ...colorForm(), fields: [{ key: "x", type: "string", hidden: true }] }).fields.length, 0);
    assert.deepEqual(permissionItem(shellPermission()), {
      id: "per_shell", kind: "permission", action: "shell", resources: ["npm test"], save: ["npm *"], message: null,
    });
  });

  it("reads permissions first, then forms", async (t) => {
    const { client } = await serveV2(t, { waiting: { forms: [colorForm()], permissions: [shellPermission()] } });
    const items = await readPendingInput(client, "ses_fixture");
    assert.deepEqual(items.map((item) => item.id), ["per_shell", "frm_color"]);
  });

  it("picks an item by ID or prefix", () => {
    const items = [permissionItem(shellPermission()), formItem(colorForm())];
    assert.equal(pickInboxItem(items).id, "per_shell");
    assert.equal(pickInboxItem(items, "frm").id, "frm_color");
    assert.throws(() => pickInboxItem(items, "zzz"), usageError(/No waiting item matches --item zzz/));
  });

  it("parses permission decisions", () => {
    assert.deepEqual(permissionDecision("yes"), { decision: "once", message: undefined });
    assert.deepEqual(permissionDecision("Always."), { decision: "always", message: undefined });
    assert.deepEqual(permissionDecision("no, use the fixture instead"), { decision: "reject", message: "use the fixture instead" });
    assert.deepEqual(permissionDecision("not now", true), { decision: "reject", message: "not now" });
    assert.throws(() => permissionDecision("maybe"), usageError(/once, always or reject/));
    assert.deepEqual(permissionDecision("allow always"), { decision: "always", message: undefined });
    assert.deepEqual(permissionDecision("yes always, for this repo"), { decision: "always", message: "for this repo" });
    assert.deepEqual(permissionDecision("allow once"), { decision: "once", message: undefined });
    assert.deepEqual(permissionDecision("yes do it"), { decision: "once", message: "do it" });
    assert.deepEqual(permissionDecision("no always"), { decision: "reject", message: "always" });
  });

  it("matches an option by its value or label before its number", () => {
    const retries = formItem({
      ...colorForm(),
      fields: [{ key: "q0", type: "string", title: "How many retries?", options: ["3", "1", "2"].map((value) => ({ value, label: value })) }],
    });
    assert.deepEqual(formAnswer(retries, "1"), { q0: "1" });
    assert.deepEqual(formAnswer(retries, "3"), { q0: "3" });
    assert.throws(() => formAnswer(retries, "4"), usageError(/Options: 3, 1, 2\./));
    assert.deepEqual(describeInboxItem(retries), ["- Question `frm_color`: How many retries?", "  Options: 3; 1; 2"]);
    const multi = formItem({
      ...colorForm(),
      fields: [{ key: "q0", type: "multiselect", options: ["10", "1"].map((value) => ({ value, label: value })) }],
    });
    assert.deepEqual(formAnswer(multi, "1, 10"), { q0: ["1", "10"] });
  });

  it("turns answer text into typed form values", () => {
    const question = formItem(colorForm());
    assert.deepEqual(formAnswer(question, "2"), { q0: "Blue" });
    assert.deepEqual(formAnswer(question, "red"), { q0: "Red" });
    assert.throws(() => formAnswer(question, "green"), usageError(/not an option for Color. Options: 1\) Red, 2\) Blue/));
    const custom = formItem({ ...colorForm(), fields: [{ ...colorForm().fields[0], custom: true }] });
    assert.deepEqual(formAnswer(custom, "green"), { q0: "green" });

    const several = formItem({
      ...colorForm(),
      fields: [
        { key: "tags", type: "multiselect", options: [{ value: "a", label: "Alpha" }, { value: "b", label: "Beta" }] },
        { key: "ok", type: "boolean" },
        { key: "count", type: "integer" },
      ],
    });
    assert.deepEqual(formAnswer(several, "", ["tags=Alpha, 2", "ok=yes", "3=4"]), { tags: ["a", "b"], ok: true, count: 4 });
    assert.deepEqual(formAnswer(several, '{"ok": false, "count": 2}'), { ok: false, count: 2 });
    assert.throws(() => formAnswer(several, "plain text"), usageError(/3 fields \(tags, ok, count\); answer each with --field/));
    assert.throws(() => formAnswer(several, "", ["count=2.5"]), usageError(/count needs a whole number/));
    assert.throws(() => formAnswer(several, "", ["nope=1"]), usageError(/No field "nope"/));
  });

  it("renders the waiting items in reports and status", () => {
    const inbox: InboxItem[] = [permissionItem(shellPermission()), formItem(colorForm())];
    const job = { id: "task-1", type: "task", status: "waiting-input", elapsed: "3s", inbox };
    assert.deepEqual(describeInboxItem(formItem(colorForm())), [
      "- Question `frm_color`: Color: Red or blue?",
      "  Options: 1) Red - Warm; 2) Blue",
    ]);
    const report = renderInbox(job) ?? "";
    assert.match(report, /^### Waiting for Input/);
    assert.match(report, /- Permission `per_shell`: shell npm test\n {2}Reply: once, always \(saves npm \*\) or reject/);
    assert.match(report, /\/opencode:answer task-1 <answer>/);
    assert.equal(renderInbox({ ...job, status: "running" }), null);
    assert.deepEqual(waitingInputLines({ ...job, inbox: [] }), []);

    const status = renderStatus({ running: [{ ...job, breadcrumb: "running — question", progressPreview: "log" }], latestFinished: null, recent: [] });
    assert.match(status, /\*\*task-1\*\* \(task\) — waiting for input — 3s/);
    assert.match(status, /\n {2}- Question `frm_color`/);
    assert.doesNotMatch(status, /> log/);
  });
});

// Time spent waiting for an answer counts toward the prompt timeout; keep it
// well above the time a loaded test machine needs for the answer calls.
const relayEnv = { OPENCODE_PROMPT_TIMEOUT_MS: "120000" };

const backgroundJobId = (stdout: string): string => {
  const id = /background: (\S+)/.exec(stdout)?.[1];
  assert.ok(id, `no background job ID in: ${stdout}`);
  return id;
};

async function waitForStatus(run: CliRunner, jobID: string, status: string): Promise<unknown> {
  for (let i = 0; i < 200; i++) {
    const view = jsonField((await run("status", jobID, "--json")).stdout, "job");
    if (field(view, "status") === status) return view;
    await delay(25);
  }
  throw new Error(`job ${jobID} never reached ${status}`);
}

/** The permission rules of the last session update. */
const lastRules = (calls: ReadonlyArray<RecordedCall>) => records(field(calls.filter((c) => c.method === "PATCH").at(-1)?.body, "permissions"));

test("a background task relays questions and permission requests until answer replies", async (t) => {
  const { baseUrl, calls, waiting } = await serveV2(t, { waiting: { forms: [colorForm()], permissions: [shellPermission()] } });
  const run = cli(t, baseUrl, relayEnv);
  const started = await run("task", "--background", "Ask before you act");
  assert.equal(started.exitCode, 0, started.stderr);
  const jobID = backgroundJobId(started.stdout);

  const view = await waitForStatus(run, jobID, "waiting-input");
  assert.equal(field(view, "phase"), "waiting-input");
  assert.deepEqual(records(field(view, "inbox")).map((item) => item["id"]), ["per_shell", "frm_color"]);
  const permissions = lastRules(calls);
  assert.ok(permissions.some((p) => p["action"] === "question" && p["effect"] === "allow"));
  assert.equal(permissions.some((p) => p["action"] === "question" && p["effect"] === "deny"), false);

  const paused = await run("wait-and-result", jobID, "--max-wait", "10");
  assert.equal(paused.exitCode, 5, paused.stderr);
  assert.match(paused.stdout, /- \*\*Status\*\*: waiting-input/);
  assert.match(paused.stdout, /### Waiting for Input/);
  assert.doesNotMatch(paused.stdout, /### Output/);
  assert.match(paused.stderr, /is waiting for input; reply with answer/);
  assert.equal((await run("result", jobID)).exitCode, 5);
  assert.match((await run("status")).stdout, /waiting for input/);

  const bad = await run("answer", jobID, "--item", "frm", "green");
  assert.equal(bad.exitCode, 3);
  assert.match(bad.stderr, /not an option for Color/);
  assert.equal(waiting.forms.length, 1, "a bad answer sends nothing");

  const first = await run("answer", jobID, "once");
  assert.equal(first.exitCode, 0, first.stderr);
  assert.match(first.stdout, /Answered permission per_shell of job \S+: once\./);
  assert.match(first.stdout, /Still waiting:\n- Question `frm_color`/);
  assert.deepEqual(callWhere(calls, (c) => c.path.endsWith("/permission/per_shell/reply")).body, { decision: "once" });

  const second = await run("answer", jobID, "--json", "2");
  assert.equal(second.exitCode, 0, second.stderr);
  assert.deepEqual(jsonField(second.stdout, "reply"), { answer: { q0: "Blue" } });
  assert.deepEqual(jsonField(second.stdout, "remaining"), []);
  assert.deepEqual(callWhere(calls, (c) => c.path.endsWith("/form/frm_color/reply")).body, { answer: { q0: "Blue" } });

  const done = await run("wait-and-result", jobID, "--max-wait", "10");
  assert.equal(done.exitCode, 0, done.stderr);
  assert.match(done.stdout, /Final V2 output/);
  assert.doesNotMatch(done.stdout, /Waiting for Input/);
  assert.deepEqual(jsonField((await run("status", jobID, "--json")).stdout, "job", "inbox"), []);

  const late = await run("answer", jobID, "once");
  assert.equal(late.exitCode, 1);
  assert.match(late.stderr, /is completed; nothing waits for an answer/);
});

test("answer --reject dismisses a question and --no-questions keeps them denied", async (t) => {
  const { baseUrl, calls } = await serveV2(t, { waiting: { forms: [colorForm()], permissions: [] } });
  const run = cli(t, baseUrl, relayEnv);
  const jobID = backgroundJobId((await run("task", "--background", "Ask")).stdout);
  await waitForStatus(run, jobID, "waiting-input");
  const dismissed = await run("answer", jobID, "--reject", "decide yourself");
  assert.equal(dismissed.exitCode, 0, dismissed.stderr);
  assert.match(dismissed.stdout, /dismissed \(decide yourself\)/);
  assert.match(dismissed.stdout, /ends OpenCode's current step[\s\S]*followup /, "a dismissed question is not reported as a run that goes on");
  assert.doesNotMatch(dismissed.stdout, /OpenCode continues/);
  const cancel = callWhere(calls, (c) => c.method === "DELETE" && c.path.endsWith("/form/frm_color"));
  assert.equal(cancel.query.get("message"), "decide yourself");
  assert.equal((await run("wait-and-result", jobID, "--max-wait", "10")).exitCode, 0);

  const plain = await serveV2(t);
  const plainRun = cli(t, plain.baseUrl);
  const quiet = backgroundJobId((await plainRun("task", "--background", "--no-questions", "Do it")).stdout);
  assert.equal((await plainRun("wait-and-result", quiet, "--max-wait", "10")).exitCode, 0);
  assert.ok(lastRules(plain.calls).some((p) => p["action"] === "question" && p["effect"] === "deny"));
});

test("answer checks its arguments and the job", async (t) => {
  const { baseUrl } = await serveV2(t);
  const run = cli(t, baseUrl);
  assert.equal((await run("answer")).exitCode, 3);
  const noText = await run("answer", "task-x");
  assert.equal(noText.exitCode, 3);
  assert.match(noText.stderr, /Give the answer text/);
  assert.equal((await run("answer", "task-missing", "yes")).exitCode, 4);
});

test("a foreground task still fails fast on a permission request and points to --background", async (t) => {
  const { baseUrl } = await serveV2(t, { permission: true });
  const failed = await cli(t, baseUrl)("task", "Read external files");
  assert.equal(failed.exitCode, 1);
  assert.match(failed.stdout, /needs permission for external_directory/);
  assert.match(failed.stdout, /run the task with --background \(without --unattended\) to answer it/);
});

test("a background task with --unattended fails fast on a permission request and denies questions", async (t) => {
  const { baseUrl, calls } = await serveV2(t, { permission: true });
  const run = cli(t, baseUrl);
  const jobID = backgroundJobId((await run("task", "--background", "--unattended", "Read external files")).stdout);
  const failed = await run("wait-and-result", jobID, "--max-wait", "10");
  assert.equal(failed.exitCode, 1, failed.stderr);
  assert.match(failed.stdout, /needs permission for external_directory/);
  assert.ok(lastRules(calls).some((p) => p["action"] === "question" && p["effect"] === "deny"));
});

test("cancel clears the inbox, and result without an ID shows a waiting job", async (t) => {
  const { baseUrl } = await serveV2(t, { waiting: { forms: [colorForm()], permissions: [] } });
  const run = cli(t, baseUrl, relayEnv);
  const jobID = backgroundJobId((await run("task", "--background", "Ask")).stdout);
  await waitForStatus(run, jobID, "waiting-input");
  const latest = await run("result");
  assert.equal(latest.exitCode, 5, latest.stderr);
  assert.match(latest.stdout, new RegExp(`## Job: ${jobID}`));
  assert.equal((await run("cancel", jobID)).exitCode, 0);
  const view = jsonField((await run("status", jobID, "--json")).stdout, "job");
  assert.equal(field(view, "status"), "cancelled");
  assert.deepEqual(field(view, "inbox"), []);
});

/** Store jobs in a fresh data directory, then run the Stop hook there. */
async function stopHookWith(t: TestContext, jobs: ReadonlyArray<{ readonly id: string } & Record<string, unknown>>) {
  const workspace = createTmpDir();
  useDataDir(t, workspace);
  for (const job of jobs) upsertJob(workspace, job);
  const script = path.resolve("plugins/opencode/src/stop-review-gate-hook.ts");
  return runCommand(process.execPath, [script], {
    cwd: workspace, env: { ...process.env }, input: JSON.stringify({ cwd: workspace, session_id: "claude-session" }),
  });
}

test("the stop hook tells Claude that a job waits for an answer", async (t) => {
  const result = await stopHookWith(t, [
    { id: "task-wait", type: "task", status: "waiting-input", sessionId: "claude-session", inbox: [permissionItem(shellPermission())] },
  ]);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stderr, /task-wait is waiting for an answer\. .*\/opencode:answer task-wait <answer>/);
});

/** saveInbox of src/lib, and Inbox.save of the Effect core on the same files. */
const SAVERS = {
  "saveInbox": async (workspace: string, jobId: string, items: ReadonlyArray<InboxItem>, answered?: ReadonlyArray<string>) =>
    saveInbox(workspace, jobId, items, answered ? { answered } : {}),
  "Inbox.save": (workspace: string, jobId: string, items: ReadonlyArray<InboxItem>, answered?: ReadonlyArray<string>) =>
    Effect.runPromise(Effect.gen(function* () {
      return yield* (yield* Inbox).save(workspace, jobId, items, answered);
    }).pipe(Effect.provide(InboxWithDeps))),
};

for (const [name, save] of Object.entries(SAVERS)) {
  test(`${name} ignores answered items and jobs that are no longer active`, async (t) => {
    const workspace = createTmpDir();
    useDataDir(t, workspace);
    const question = formItem(colorForm());
    upsertJob(workspace, { id: "task-race", type: "task", status: "running" });

    assert.equal(await save(workspace, "task-race", [question]), true);
    assert.equal(findJob(workspace, "task-race")?.status, "waiting-input");
    assert.equal(await save(workspace, "task-race", [question]), false, "an unchanged inbox is not saved again");

    assert.equal(await save(workspace, "task-race", [], [question.id]), true);
    assert.equal(await save(workspace, "task-race", [question]), false, "a stale poll cannot bring the answered item back");
    assert.equal(findJob(workspace, "task-race")?.status, "running");

    upsertJob(workspace, { id: "task-race", status: "completed" });
    assert.equal(await save(workspace, "task-race", [], ["frm_other"]), false);
    assert.equal(findJob(workspace, "task-race")?.status, "completed");
  });
}

test("the stop hook names every waiting job, also behind a running one", async (t) => {
  const result = await stopHookWith(t, [
    { id: "task-run", type: "task", status: "running", sessionId: "claude-session" },
    { id: "task-ask", type: "task", status: "waiting-input", sessionId: "claude-session", inbox: [permissionItem(shellPermission())] },
  ]);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stderr, /task-ask is waiting for an answer\./);
  assert.match(result.stderr, /task-run is still running\./);
});

test("a background task that waits for input sends a waiting notification once", async (t) => {
  const { baseUrl } = await serveV2(t, { waiting: { forms: [colorForm()], permissions: [] } });
  const bodies: string[] = [];
  const hook = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      bodies.push(Buffer.concat(chunks).toString("utf8"));
      response.end("ok");
    });
  });
  await new Promise<void>((resolve) => hook.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => hook.close(() => resolve())));
  const run = cli(t, baseUrl, relayEnv);
  const url = `http://127.0.0.1:${(hook.address() as AddressInfo).port}/hook`;
  assert.equal((await run("config", "--set", `notifications.discord=${url}`)).exitCode, 0);
  assert.equal((await run("config", "--set", "notifications.minSeconds=0")).exitCode, 0);
  assert.equal((await run("config", "--set", "notifications.events=waiting")).exitCode, 0);
  const jobID = backgroundJobId((await run("task", "--background", "Ask before you act")).stdout);
  await waitForStatus(run, jobID, "waiting-input");
  await waitFor("the waiting notification", () => bodies.length >= 1);
  assert.match(bodies[0] ?? "", /OpenCode job waits for input/);
  assert.match(bodies[0] ?? "", /waits for input: Questions/);
  assert.equal(bodies.length, 1);
});
