import "./fast-env.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Effect, Exit } from "effect";
import { WorktreeConflictError } from "../../../plugins/opencode/src/core/errors.ts";
import { Inbox, InboxWithDeps } from "../../../plugins/opencode/src/core/services/Inbox.ts";
import { JobHealer, JobHealerLive } from "../../../plugins/opencode/src/core/services/JobHealer.ts";
import { Worktree, WorktreeLive } from "../../../plugins/opencode/src/core/services/Worktree.ts";
import { Settings, SettingsLive } from "../../../plugins/opencode/src/core/services/Settings.ts";
import { ReviewGate, ReviewGateLive } from "../../../plugins/opencode/src/core/services/ReviewGate.ts";
import { runCommand } from "../../../plugins/opencode/src/lib/process.ts";
import { findJob } from "../../../plugins/opencode/src/lib/job-control.ts";
import { createJobRecord } from "../../../plugins/opencode/src/lib/tracked-jobs.ts";
import { permissionItem, formItem } from "../../../plugins/opencode/src/lib/inbox.ts";
import { serveV2 } from "../../v2-fixture.mjs";
import { isolatedData, tempDir, withEnv } from "./harness.ts";

async function repo(t: TestContext): Promise<string> {
  isolatedData(t);
  const dir = fs.realpathSync(tempDir(t, "hard-core-wt-repo"));
  const git = (...args: string[]) => runCommand("git", args, { cwd: dir });
  for (const args of [["init", "-q"], ["config", "user.email", "t@t"], ["config", "user.name", "T"], ["config", "core.autocrlf", "false"]]) await git(...args);
  fs.writeFileSync(path.join(dir, "a.txt"), "one\ntwo\nthree\n");
  await git("add", ".");
  await git("commit", "-q", "-m", "init");
  return dir;
}

const onWorktree = <A, E>(f: (service: Worktree["Service"]) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    return yield* f(yield* Worktree);
  }).pipe(Effect.provide(WorktreeLive));

test("a clean job worktree applies through the service and is then discarded without a leftover", async (t) => {
  const dir = await repo(t);
  const result = await Effect.runPromise(onWorktree((service) => Effect.gen(function* () {
    const worktree = yield* service.acquire(dir, "task-svc-1", "HEAD", "keep").pipe(Effect.scoped);
    assert.equal(yield* service.present(worktree), true);
    assert.equal(yield* service.exists(dir, worktree), true);
    fs.writeFileSync(path.join(worktree.path, "a.txt"), "one\nTWO\nthree\n");
    const diff = yield* service.diff(dir, worktree);
    assert.deepEqual(diff.files, ["a.txt"]);
    const applied = yield* service.apply(dir, worktree);
    const discarded = yield* service.discard(dir, worktree);
    return { applied, discarded, present: yield* service.present(worktree), exists: yield* service.exists(dir, worktree) };
  })));
  assert.equal(result.applied.applied, true);
  assert.deepEqual(result.discarded, { leftover: null });
  assert.deepEqual([result.present, result.exists], [false, false]);
  assert.equal(fs.readFileSync(path.join(dir, "a.txt"), "utf8"), "one\nTWO\nthree\n");
});

test("a conflicting apply fails with the conflicting files and writes nothing", async (t) => {
  const dir = await repo(t);
  const exit = await Effect.runPromiseExit(onWorktree((service) => Effect.gen(function* () {
    const worktree = yield* service.acquire(dir, "task-svc-2", "HEAD", "keep").pipe(Effect.scoped);
    fs.writeFileSync(path.join(worktree.path, "a.txt"), "one\nfrom job\nthree\n");
    fs.writeFileSync(path.join(dir, "a.txt"), "one\nfrom user\nthree\n");
    return yield* service.apply(dir, worktree);
  })));
  assert.ok(Exit.isFailure(exit));
  const failure = Exit.isFailure(exit) ? exit.cause.reasons.find((reason) => reason._tag === "Fail") : undefined;
  assert.ok(failure && failure._tag === "Fail" && failure.error instanceof WorktreeConflictError);
  assert.deepEqual(failure.error.conflicts, ["a.txt"]);
  assert.match(failure.error.message, /Conflicts in a\.txt; nothing was applied\./);
  assert.equal(fs.readFileSync(path.join(dir, "a.txt"), "utf8"), "one\nfrom user\nthree\n");
});

test("a scope that closes with a conflict keeps the worktree and a failed scope discards it", async (t) => {
  const dir = await repo(t);
  const kept = await Effect.runPromise(onWorktree((service) => Effect.gen(function* () {
    const worktree = yield* Effect.scoped(Effect.gen(function* () {
      const created = yield* service.acquire(dir, "task-svc-3", "HEAD", "apply");
      fs.writeFileSync(path.join(created.path, "a.txt"), "one\nfrom job\nthree\n");
      fs.writeFileSync(path.join(dir, "a.txt"), "one\nfrom user\nthree\n");
      return created;
    }));
    return yield* service.present(worktree);
  })));
  assert.equal(kept, true, "conflicts leave the worktree in place");

  const failed = await Effect.runPromise(onWorktree((service) => Effect.gen(function* () {
    let path = "";
    yield* Effect.scoped(Effect.gen(function* () {
      const created = yield* service.acquire(dir, "task-svc-4", "HEAD", "apply");
      path = created.path;
      return yield* Effect.fail("boom");
    })).pipe(Effect.ignore);
    return fs.existsSync(path);
  })));
  assert.equal(failed, false, "a failed scope discards the worktree");
});

test("a discard outside a repository or of a missing worktree succeeds with no leftover", async (t) => {
  const dir = await repo(t);
  const worktree = { path: path.join(dir, "no-such-worktree"), branch: "opencode/none", base: "HEAD" };
  const broken = await Effect.runPromise(onWorktree((service) => service.discard(path.join(dir, "not-a-repo"), worktree)));
  assert.deepEqual(broken, { leftover: null });
});

test("pin, unpin, patch and ignore pass through to git", async (t) => {
  const dir = await repo(t);
  fs.writeFileSync(path.join(dir, ".gitignore"), "skip.log\n");
  fs.writeFileSync(path.join(dir, "skip.log"), "x");
  const head = (await runCommand("git", ["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
  const tree = (await runCommand("git", ["rev-parse", "HEAD^{tree}"], { cwd: dir })).stdout.trim();
  const result = await Effect.runPromise(onWorktree((service) => Effect.gen(function* () {
    yield* service.pin(dir, "task-pin", { before: tree, after: tree });
    yield* service.unpin(dir, ["task-pin"]);
    const empty = yield* service.patch(dir, tree, tree);
    const ignored = yield* service.ignored(dir, ["skip.log", "a.txt"]);
    const noPatch = yield* service.applyPatch(dir, { files: [], patch: "" });
    return { empty, ignored, noPatch, head };
  })));
  assert.deepEqual(result.ignored, ["skip.log"]);
  assert.deepEqual(result.empty.files, []);
  assert.equal(result.noPatch.conflicts.length, 0);
});

test("Settings and ReviewGate layers expose their services", async (t) => {
  isolatedData(t);
  const dir = tempDir(t, "hard-core-settings");
  const config = await Effect.runPromise(Effect.gen(function* () {
    return (yield* Settings).get(dir);
  }).pipe(Effect.provide(SettingsLive)));
  assert.equal(typeof config, "object");
  const gate = await Effect.runPromise(Effect.gen(function* () {
    return yield* ReviewGate;
  }).pipe(Effect.provide(ReviewGateLive)));
  assert.equal(typeof gate, "object");
});

test("Inbox lists what a session waits on, replies to it and saves the items on the job", async (t) => {
  isolatedData(t);
  const workspace = tempDir(t, "hard-core-inbox-ws");
  const form = {
    id: "frm_color", sessionID: "ses_fixture", title: "Questions", metadata: { kind: "question" },
    fields: [{ key: "q0", type: "string", title: "Color", options: [{ value: "Red", label: "Red" }], custom: false }],
  };
  const permission = { id: "per_shell", sessionID: "ses_fixture", action: "shell", resources: ["npm test"], save: [] };
  const server = await serveV2(t, { waiting: { forms: [form], permissions: [permission] } });
  withEnv(t, { OPENCODE_SERVER_URL: server.baseUrl, OPENCODE_SERVER_PASSWORD: "fixture" });
  const job = createJobRecord(workspace, "task", { status: "running", opencodeSessionId: server.sessionID });

  await Effect.runPromise(Effect.gen(function* () {
    const inbox = yield* Inbox;
    const pending = yield* inbox.pending(workspace, server.sessionID);
    assert.deepEqual(pending.items.map((item) => item.id).sort(), ["frm_color", "per_shell"]);
    assert.equal(yield* inbox.save(workspace, job.id, pending.items), true);
    assert.equal(findJob(workspace, job.id)?.status, "waiting-input");
    yield* pending.send("per_shell", { decision: "once", message: undefined, summary: "ok" });
    yield* pending.send("frm_color", { answer: { q0: "Red" }, summary: "red" });
    assert.equal(yield* inbox.save(workspace, job.id, [], ["per_shell", "frm_color"]), true);
    assert.equal(findJob(workspace, job.id)?.status, "running");
    assert.equal(yield* inbox.save(workspace, "task-unknown", []), false);
  }).pipe(Effect.provide(InboxWithDeps)));
  assert.equal(server.waiting.permissions.length + server.waiting.forms.length, 0);
  assert.ok(permissionItem(permission).id === "per_shell" && formItem(form).id === "frm_color");
});

test("Inbox.pending fails with an OpenCode error when no service runs", async (t) => {
  isolatedData(t);
  withEnv(t, { OPENCODE_SERVER_URL: "http://127.0.0.1:1", OPENCODE_SERVER_PASSWORD: undefined });
  const exit = await Effect.runPromiseExit(Effect.gen(function* () {
    return yield* (yield* Inbox).pending(tempDir(t), "ses_none");
  }).pipe(Effect.provide(InboxWithDeps)));
  assert.ok(Exit.isFailure(exit));
});

test("JobHealer reports nothing to heal for a workspace without stuck jobs", async (t) => {
  isolatedData(t);
  const workspace = tempDir(t, "hard-core-heal-ws");
  const done = createJobRecord(workspace, "task", { status: "completed" });
  const layer = JobHealerLive;
  await Effect.runPromise(Effect.gen(function* () {
    const healer = yield* JobHealer;
    assert.deepEqual(yield* healer.healable(workspace, () => true), []);
    yield* healer.heal(workspace);
    yield* healer.heal(workspace, [done.id]);
    assert.deepEqual(yield* healer.healEach(workspace, [], { dryRun: true }), []);
  }).pipe(Effect.provide(layer)));
  assert.equal(findJob(workspace, done.id)?.status, "completed");
});

test("JobHealer.healEach leaves a job alone when its server cannot be reached", async (t) => {
  isolatedData(t);
  const workspace = tempDir(t, "hard-core-heal-fail");
  withEnv(t, { OPENCODE_SERVER_URL: "http://127.0.0.1:1", OPENCODE_SERVER_PASSWORD: undefined });
  const stuck = createJobRecord(workspace, "task", { status: "running", opencodeSessionId: "ses_gone" });
  const stored = findJob(workspace, stuck.id);
  assert.ok(stored);
  const exit = await Effect.runPromiseExit(Effect.gen(function* () {
    return yield* (yield* JobHealer).healEach(workspace, [stored], { dryRun: true });
  }).pipe(Effect.provide(JobHealerLive)));
  assert.deepEqual(exit, Exit.succeed([]));
});
