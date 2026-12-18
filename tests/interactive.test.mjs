import assert from "node:assert/strict";
import path from "node:path";
import { describe, it, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { cli, serveV2 } from "./v2-fixture.mjs";
import {
  formItem, permissionItem, readPendingInput, pickInboxItem, permissionDecision, formAnswer,
  describeInboxItem, renderInbox, waitingInputLines,
} from "../plugins/opencode/scripts/lib/inbox.mjs";
import { renderStatus } from "../plugins/opencode/scripts/lib/render.mjs";
import { runCommand } from "../plugins/opencode/scripts/lib/process.mjs";
import { createTmpDir, cleanupTmpDir } from "./helpers.mjs";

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
    assert.deepEqual(question.fields[0].options[0], { value: "Red", label: "Red", description: "Warm" });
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
    assert.throws(() => pickInboxItem(items, "zzz"), /No waiting item matches --item zzz/);
  });

  it("parses permission decisions", () => {
    assert.deepEqual(permissionDecision("yes"), { decision: "once", message: undefined });
    assert.deepEqual(permissionDecision("Always."), { decision: "always", message: undefined });
    assert.deepEqual(permissionDecision("no, use the fixture instead"), { decision: "reject", message: "use the fixture instead" });
    assert.deepEqual(permissionDecision("not now", true), { decision: "reject", message: "not now" });
    assert.throws(() => permissionDecision("maybe"), /once, always or reject/);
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
    assert.throws(() => formAnswer(retries, "4"), /Options: 3, 1, 2\./);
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
    assert.throws(() => formAnswer(question, "green"), /not an option for Color. Options: 1\) Red, 2\) Blue/);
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
    assert.throws(() => formAnswer(several, "plain text"), /3 fields \(tags, ok, count\); answer each with --field/);
    assert.throws(() => formAnswer(several, "", ["count=2.5"]), /count needs a whole number/);
    assert.throws(() => formAnswer(several, "", ["nope=1"]), /No field "nope"/);
  });

  it("renders the waiting items in reports and status", () => {
    const job = {
      id: "task-1", type: "task", status: "waiting-input", elapsed: "3s",
      inbox: [permissionItem(shellPermission()), formItem(colorForm())],
    };
    assert.deepEqual(describeInboxItem(job.inbox[1]), [
      "- Question `frm_color`: Color: Red or blue?",
      "  Options: 1) Red - Warm; 2) Blue",
    ]);
    const report = renderInbox(job);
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

async function waitForStatus(run, jobID, status) {
  for (let i = 0; i < 200; i++) {
    const view = JSON.parse((await run("status", jobID, "--json")).stdout).job;
    if (view.status === status) return view;
    await delay(25);
  }
  throw new Error(`job ${jobID} never reached ${status}`);
}

test("a background task relays questions and permission requests until answer replies", async (t) => {
  const { baseUrl, calls, waiting } = await serveV2(t, { waiting: { forms: [colorForm()], permissions: [shellPermission()] } });
  const run = cli(t, baseUrl, relayEnv);
  const started = await run("task", "--background", "Ask before you act");
  assert.equal(started.exitCode, 0, started.stderr);
  const jobID = started.stdout.match(/background: (\S+)/)[1];

  const view = await waitForStatus(run, jobID, "waiting-input");
  assert.equal(view.phase, "waiting-input");
  assert.deepEqual(view.inbox.map((item) => item.id), ["per_shell", "frm_color"]);
  const permissions = calls.filter((c) => c.method === "PATCH").at(-1).body.permissions;
  assert.ok(permissions.some((p) => p.action === "question" && p.effect === "allow"));
  assert.equal(permissions.some((p) => p.action === "question" && p.effect === "deny"), false);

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
  assert.deepEqual(calls.find((c) => c.path.endsWith("/permission/per_shell/reply")).body, { decision: "once" });

  const second = await run("answer", jobID, "--json", "2");
  assert.equal(second.exitCode, 0, second.stderr);
  const reply = JSON.parse(second.stdout);
  assert.deepEqual(reply.reply, { answer: { q0: "Blue" } });
  assert.deepEqual(reply.remaining, []);
  assert.deepEqual(calls.find((c) => c.path.endsWith("/form/frm_color/reply")).body, { answer: { q0: "Blue" } });

  const done = await run("wait-and-result", jobID, "--max-wait", "10");
  assert.equal(done.exitCode, 0, done.stderr);
  assert.match(done.stdout, /Final V2 output/);
  assert.doesNotMatch(done.stdout, /Waiting for Input/);
  const finished = JSON.parse((await run("status", jobID, "--json")).stdout).job;
  assert.deepEqual(finished.inbox, []);

  const late = await run("answer", jobID, "once");
  assert.equal(late.exitCode, 1);
  assert.match(late.stderr, /is completed; nothing waits for an answer/);
});

test("answer --reject dismisses a question and --no-questions keeps them denied", async (t) => {
  const { baseUrl, calls } = await serveV2(t, { waiting: { forms: [colorForm()], permissions: [] } });
  const run = cli(t, baseUrl, relayEnv);
  const jobID = (await run("task", "--background", "Ask")).stdout.match(/background: (\S+)/)[1];
  await waitForStatus(run, jobID, "waiting-input");
  const dismissed = await run("answer", jobID, "--reject", "decide yourself");
  assert.equal(dismissed.exitCode, 0, dismissed.stderr);
  assert.match(dismissed.stdout, /dismissed \(decide yourself\)/);
  assert.match(dismissed.stdout, /ends OpenCode's current step[\s\S]*followup /, "a dismissed question is not reported as a run that goes on");
  assert.doesNotMatch(dismissed.stdout, /OpenCode continues/);
  const cancel = calls.find((c) => c.method === "DELETE" && c.path.endsWith("/form/frm_color"));
  assert.equal(cancel.query.get("message"), "decide yourself");
  assert.equal((await run("wait-and-result", jobID, "--max-wait", "10")).exitCode, 0);

  const plain = await serveV2(t);
  const plainRun = cli(t, plain.baseUrl);
  const quiet = (await plainRun("task", "--background", "--no-questions", "Do it")).stdout.match(/background: (\S+)/)[1];
  assert.equal((await plainRun("wait-and-result", quiet, "--max-wait", "10")).exitCode, 0);
  const rules = plain.calls.filter((c) => c.method === "PATCH").at(-1).body.permissions;
  assert.ok(rules.some((p) => p.action === "question" && p.effect === "deny"));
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
  const jobID = (await run("task", "--background", "--unattended", "Read external files")).stdout.match(/background: (\S+)/)[1];
  const failed = await run("wait-and-result", jobID, "--max-wait", "10");
  assert.equal(failed.exitCode, 1, failed.stderr);
  assert.match(failed.stdout, /needs permission for external_directory/);
  const rules = calls.filter((c) => c.method === "PATCH").at(-1).body.permissions;
  assert.ok(rules.some((p) => p.action === "question" && p.effect === "deny"));
});

test("cancel clears the inbox, and result without an ID shows a waiting job", async (t) => {
  const { baseUrl } = await serveV2(t, { waiting: { forms: [colorForm()], permissions: [] } });
  const run = cli(t, baseUrl, relayEnv);
  const jobID = (await run("task", "--background", "Ask")).stdout.match(/background: (\S+)/)[1];
  await waitForStatus(run, jobID, "waiting-input");
  const latest = await run("result");
  assert.equal(latest.exitCode, 5, latest.stderr);
  assert.match(latest.stdout, new RegExp(`## Job: ${jobID}`));
  assert.equal((await run("cancel", jobID)).exitCode, 0);
  const view = JSON.parse((await run("status", jobID, "--json")).stdout).job;
  assert.equal(view.status, "cancelled");
  assert.deepEqual(view.inbox, []);
});

test("the stop hook tells Claude that a job waits for an answer", async (t) => {
  const workspace = createTmpDir();
  t.after(() => cleanupTmpDir(workspace));
  const env = { ...process.env, OPENCODE_COMPANION_DATA: workspace };
  const state = await import("../plugins/opencode/scripts/lib/state.mjs");
  const previous = process.env.OPENCODE_COMPANION_DATA;
  process.env.OPENCODE_COMPANION_DATA = workspace;
  try {
    state.upsertJob(workspace, { id: "task-wait", type: "task", status: "waiting-input", sessionId: "claude-session", inbox: [permissionItem(shellPermission())] });
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_COMPANION_DATA;
    else process.env.OPENCODE_COMPANION_DATA = previous;
  }
  const script = path.resolve("plugins/opencode/scripts/stop-review-gate-hook.mjs");
  const result = await runCommand(process.execPath, [script], {
    cwd: workspace, env, input: JSON.stringify({ cwd: workspace, session_id: "claude-session" }),
  });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stderr, /task-wait is waiting for an answer\. .*\/opencode:answer task-wait <answer>/);
});

test("saveInbox ignores answered items and jobs that are no longer active", async (t) => {
  const data = createTmpDir();
  t.after(() => cleanupTmpDir(data));
  const previous = process.env.OPENCODE_COMPANION_DATA;
  process.env.OPENCODE_COMPANION_DATA = data;
  t.after(() => {
    if (previous === undefined) delete process.env.OPENCODE_COMPANION_DATA;
    else process.env.OPENCODE_COMPANION_DATA = previous;
  });
  const state = await import("../plugins/opencode/scripts/lib/state.mjs");
  const { findJob } = await import("../plugins/opencode/scripts/lib/job-control.mjs");
  const { saveInbox } = await import("../plugins/opencode/scripts/lib/inbox-state.mjs");
  const workspace = data;
  const question = formItem(colorForm());
  state.upsertJob(workspace, { id: "task-race", type: "task", status: "running" });

  assert.equal(saveInbox(workspace, "task-race", [question]), true);
  assert.equal(findJob(workspace, "task-race").status, "waiting-input");
  assert.equal(saveInbox(workspace, "task-race", [question]), false, "an unchanged inbox is not saved again");

  assert.equal(saveInbox(workspace, "task-race", [], { answered: [question.id] }), true);
  assert.equal(saveInbox(workspace, "task-race", [question]), false, "a stale poll cannot bring the answered item back");
  assert.equal(findJob(workspace, "task-race").status, "running");

  state.upsertJob(workspace, { id: "task-race", status: "completed" });
  assert.equal(saveInbox(workspace, "task-race", [], { answered: ["frm_other"] }), false);
  assert.equal(findJob(workspace, "task-race").status, "completed");
});

test("the stop hook names every waiting job, also behind a running one", async (t) => {
  const workspace = createTmpDir();
  t.after(() => cleanupTmpDir(workspace));
  const env = { ...process.env, OPENCODE_COMPANION_DATA: workspace };
  const state = await import("../plugins/opencode/scripts/lib/state.mjs");
  const previous = process.env.OPENCODE_COMPANION_DATA;
  process.env.OPENCODE_COMPANION_DATA = workspace;
  try {
    state.upsertJob(workspace, { id: "task-run", type: "task", status: "running", sessionId: "claude-session" });
    state.upsertJob(workspace, { id: "task-ask", type: "task", status: "waiting-input", sessionId: "claude-session", inbox: [permissionItem(shellPermission())] });
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_COMPANION_DATA;
    else process.env.OPENCODE_COMPANION_DATA = previous;
  }
  const script = path.resolve("plugins/opencode/scripts/stop-review-gate-hook.mjs");
  const result = await runCommand(process.execPath, [script], {
    cwd: workspace, env, input: JSON.stringify({ cwd: workspace, session_id: "claude-session" }),
  });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stderr, /task-ask is waiting for an answer\./);
  assert.match(result.stderr, /task-run is still running\./);
});
