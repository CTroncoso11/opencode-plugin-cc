import "./fast-env.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { runCoreCommand, type CoreCommand } from "../../../plugins/opencode/src/core/main.ts";
import { setCommandName } from "../../../plugins/opencode/src/lib/command-name.ts";
import { EXIT } from "../../../plugins/opencode/src/lib/errors.ts";
import { runCommand } from "../../../plugins/opencode/src/lib/process.ts";
import { createJobWorktree, diffJobWorktree } from "../../../plugins/opencode/src/lib/worktree.ts";
import { findJob } from "../../../plugins/opencode/src/lib/job-control.ts";
import { upsertJob } from "../../../plugins/opencode/src/lib/state.ts";
import { createJobRecord } from "../../../plugins/opencode/src/lib/tracked-jobs.ts";
import { serveV2 } from "../../v2-fixture.mjs";
import { captureConsole, isolatedData, tempDir, withEnv } from "./harness.ts";

function repo(t: TestContext): string {
  const dir = tempDir(t, "hard-core-registry");
  spawnSync("git", ["init", "-q"], { cwd: dir });
  return dir;
}

async function command(name: CoreCommand, dir: string, args: string[]) {
  setCommandName(name);
  const out = await captureConsole(() => runCoreCommand(name, [...args, "--cwd", dir]));
  return { code: out.value, text: out.out.join("\n"), err: out.err.join("\n") };
}

async function setup(t: TestContext) {
  isolatedData(t);
  const workspace = repo(t);
  const server = await serveV2(t);
  withEnv(t, { OPENCODE_SERVER_URL: server.baseUrl, OPENCODE_SERVER_PASSWORD: "fixture" });
  return { workspace, server };
}

test("cancel with no active job says so and succeeds", async (t) => {
  const { workspace } = await setup(t);
  const out = await command("cancel", workspace, []);
  assert.deepEqual([out.code, out.text], [EXIT.OK, "No active job to cancel."]);
});

test("cancel without an ID refuses to guess between two running jobs", async (t) => {
  const { workspace } = await setup(t);
  createJobRecord(workspace, "task", { status: "running" });
  createJobRecord(workspace, "task", { status: "running" });
  const out = await command("cancel", workspace, []);
  assert.equal(out.code, EXIT.USAGE);
  assert.match(out.err, /More than one job is running\. Pass the job ID to cancel\./);
});

test("cancel without an ID cancels the only running job", async (t) => {
  const { workspace, server } = await setup(t);
  const job = createJobRecord(workspace, "task", { status: "running", opencodeSessionId: server.sessionID });
  const out = await command("cancel", workspace, []);
  assert.deepEqual([out.code, out.text], [EXIT.OK, `Cancelled job: ${job.id}`]);
  assert.equal(findJob(workspace, job.id)?.status, "cancelled");
});

test("cancel of a finished job reports it and changes nothing", async (t) => {
  const { workspace } = await setup(t);
  const job = createJobRecord(workspace, "task", { status: "completed" });
  const out = await command("cancel", workspace, [job.id]);
  assert.deepEqual([out.code, out.text], [EXIT.OK, `Job ${job.id} is already completed; nothing to cancel.`]);
  assert.equal(findJob(workspace, job.id)?.status, "completed");
});

test("cancel of an unknown job exits with not found", async (t) => {
  const { workspace } = await setup(t);
  const out = await command("cancel", workspace, ["task-unknown-id"]);
  assert.equal(out.code, EXIT.NOT_FOUND);
  assert.match(out.err, /task-unknown-id/);
});

test("cancelling a finished fanout cancels its running children and says where the worktrees are", async (t) => {
  const { workspace } = await setup(t);
  const child = createJobRecord(workspace, "task", { status: "running" });
  const parent = createJobRecord(workspace, "fanout", { status: "completed" });
  upsertJob(workspace, { id: child.id, parentJobId: parent.id, worktree: { path: `${workspace}/wt`, branch: "opencode/child", base: "HEAD" } });
  upsertJob(workspace, { id: parent.id, parallel: { children: [{ jobId: child.id }] } });
  const out = await command("cancel", workspace, [parent.id]);
  assert.equal(out.code, EXIT.OK);
  assert.match(out.text, new RegExp(`Job ${parent.id} is already completed\\. Cancelled its child jobs: ${child.id}`));
  assert.equal(findJob(workspace, child.id)?.status, "cancelled");
  assert.match(out.text, new RegExp(`The worktrees of 1 child job\\(s\\) are kept\\. Remove them with: fanout discard ${parent.id}`));
});

test("queue add, list, remove and clear keep the queue file in step", async (t) => {
  const { workspace } = await setup(t);
  assert.match((await command("queue", workspace, [])).text, /The OpenCode queue is empty\./);

  const first = await command("queue", workspace, ["add", "first", "task", "--title", "First"]);
  assert.equal(first.code, EXIT.OK);
  assert.match(first.text, /Queued \S+ \(position 1\): First/);
  const second = await command("queue", workspace, ["add", "second task"]);
  assert.match(second.text, /\(position 2\)/);
  const firstId = /Queued (\S+)/.exec(first.text)?.[1] ?? "";

  const listed = await command("queue", workspace, ["list", "--json"]);
  const parsed: unknown = JSON.parse(listed.text);
  assert.ok(typeof parsed === "object" && parsed !== null && "items" in parsed && Array.isArray(parsed.items));
  assert.equal(parsed.items.length, 2);
  assert.match((await command("queue", workspace, ["list"])).text, /\| 1 \| \S+ \| queued \| First \| - \|/);

  assert.equal((await command("queue", workspace, ["remove"])).code, EXIT.USAGE);
  assert.equal((await command("queue", workspace, ["remove", "nope"])).code, EXIT.NOT_FOUND);
  assert.match((await command("queue", workspace, ["remove", firstId])).text, /^Removed /);

  assert.match((await command("queue", workspace, ["clear"])).text, /Removed 0 item\(s\) from the queue \(finished items only/);
  assert.match((await command("queue", workspace, ["clear", "--all"])).text, /Removed 1 item\(s\) from the queue\.$/);
  assert.equal((await command("queue", workspace, ["add"])).code, EXIT.USAGE);
  assert.equal((await command("queue", workspace, ["bogus"])).code, EXIT.USAGE);
});

async function gitRepo(t: TestContext): Promise<string> {
  const dir = fs.realpathSync(tempDir(t, "hard-core-iso"));
  const git = (...args: string[]) => runCommand("git", args, { cwd: dir });
  for (const args of [["init", "-q"], ["config", "user.email", "t@t"], ["config", "user.name", "T"], ["config", "core.autocrlf", "false"]]) await git(...args);
  fs.writeFileSync(path.join(dir, "a.txt"), "one\ntwo\nthree\n");
  await git("add", ".");
  await git("commit", "-q", "-m", "init");
  return dir;
}

async function isolatedJob(workspace: string, edit: string) {
  const record = createJobRecord(workspace, "task", { status: "completed" });
  const worktree = await createJobWorktree(workspace, record.id);
  fs.writeFileSync(path.join(worktree.path, "a.txt"), edit);
  const diff = await diffJobWorktree(workspace, worktree);
  upsertJob(workspace, {
    id: record.id, worktree, isolation: { state: "pending", files: diff.files, tree: diff.tree, base: worktree.base, at: new Date().toISOString() },
  });
  return { id: record.id, worktree };
}

test("apply moves an isolated job's change into the workspace and removes its worktree", async (t) => {
  await setup(t);
  const workspace = await gitRepo(t);
  const { id, worktree } = await isolatedJob(workspace, "one\nTWO\nthree\n");
  const out = await command("apply", workspace, [id]);
  assert.equal(out.code, EXIT.OK, out.err);
  assert.match(out.text, new RegExp(`^Applied 1 file from job ${id} to .*; the worktree was removed\\.\\n- a\\.txt$`));
  assert.equal(fs.readFileSync(path.join(workspace, "a.txt"), "utf8"), "one\nTWO\nthree\n");
  assert.equal(fs.existsSync(worktree.path), false);
});

test("apply with a conflicting workspace edit exits 1, writes nothing and keeps the worktree", async (t) => {
  await setup(t);
  const workspace = await gitRepo(t);
  const { id, worktree } = await isolatedJob(workspace, "one\nfrom job\nthree\n");
  fs.writeFileSync(path.join(workspace, "a.txt"), "one\nfrom user\nthree\n");
  const out = await command("apply", workspace, [id]);
  assert.equal(out.code, EXIT.FAILED);
  assert.match(out.text, /Nothing was applied: these files conflict with the workspace\./);
  assert.equal(fs.readFileSync(path.join(workspace, "a.txt"), "utf8"), "one\nfrom user\nthree\n");
  assert.equal(fs.existsSync(worktree.path), true);
});

test("discard drops an isolated job's worktree and branch and leaves the workspace alone", async (t) => {
  await setup(t);
  const workspace = await gitRepo(t);
  const { id, worktree } = await isolatedJob(workspace, "one\nTWO\nthree\n");
  const out = await command("discard", workspace, [id, "--json"]);
  assert.equal(out.code, EXIT.OK, out.err);
  const report: unknown = JSON.parse(out.text);
  assert.ok(typeof report === "object" && report !== null && "action" in report && report.action === "discard");
  assert.equal(fs.existsSync(worktree.path), false);
  assert.equal(fs.readFileSync(path.join(workspace, "a.txt"), "utf8"), "one\ntwo\nthree\n");
});

test("apply and discard refuse a job that did not run isolated, and undo needs a finished job", async (t) => {
  const { workspace } = await setup(t);
  const done = createJobRecord(workspace, "task", { status: "completed" });
  for (const name of ["apply", "discard"] as const) {
    const out = await command(name, workspace, [done.id]);
    assert.equal(out.code, EXIT.USAGE);
    assert.match(out.err, new RegExp(`Job ${done.id} did not run isolated; use undo to revert its changes\\.`));
  }
  const running = createJobRecord(workspace, "task", { status: "running" });
  const undone = await command("undo", workspace, [running.id]);
  assert.notEqual(undone.code, EXIT.OK);
});

test("task-resume-candidate reports the newest completed task session of this Claude session", async (t) => {
  const { workspace } = await setup(t);
  assert.equal((await command("task-resume-candidate", workspace, [])).text, "No resumable session.");
  const none: unknown = JSON.parse((await command("task-resume-candidate", workspace, ["--json"])).text);
  assert.deepEqual(none, { available: false, jobId: null, opencodeSessionId: null });
  withEnv(t, { CLAUDE_SESSION_ID: "claude-1" });
  const job = createJobRecord(workspace, "task", { status: "completed", opencodeSessionId: "ses_resume" });
  upsertJob(workspace, { id: job.id, sessionId: "claude-1" });
  const found: unknown = JSON.parse((await command("task-resume-candidate", workspace, ["--json"])).text);
  assert.deepEqual(found, { available: true, jobId: job.id, opencodeSessionId: "ses_resume" });
  assert.equal((await command("task-resume-candidate", workspace, [])).text, "Resumable session: ses_resume");
});
