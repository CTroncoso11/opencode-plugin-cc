import { callHookPromise } from "../../../plugins/opencode/src/core/job-hooks.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { makeRepo, write } from "./repo-fixture.ts";
import { createNonRepoDir } from "../../helpers.mjs";
import { commandSchema, type ParsedOptions } from "../../../plugins/opencode/src/lib/args.ts";
import { CompanionError, EXIT } from "../../../plugins/opencode/src/lib/errors.ts";
import { createJobContext, listJobHooks, type JobContext, type RunResult } from "../../../plugins/opencode/src/lib/job-hooks.ts";
import "../../../plugins/opencode/src/lib/job-hooks/safety.ts";
import { TASK_COMMANDS } from "../../../plugins/opencode/src/lib/job-hooks/safety.ts";
import { findJob } from "../../../plugins/opencode/src/lib/job-control.ts";
import type { CompanionClient } from "../../../plugins/opencode/src/lib/opencode-server.ts";
import { permissionRules, type PermissionRule } from "../../../plugins/opencode/src/lib/path-rules.ts";
import { loadState, saveState, retainJobsWhen, upsertJob, type JobData } from "../../../plugins/opencode/src/lib/state.ts";
import { createJobWorktree, pinSnapshots } from "../../../plugins/opencode/src/lib/worktree.ts";
import { readJob } from "../../../plugins/opencode/src/lib/job-control.ts";

const AWS_KEY = ["AKIA", "IOSFODNN7EXAMPLQ"].join("");

interface FakeServer {
  readonly client: CompanionClient;
  readonly permissionWrites: PermissionRule[][];
  permissions: PermissionRule[];
}

function fakeServer(snapshotFiles: ReadonlyArray<string> | null = null, permissions: PermissionRule[] = [], failures: { getSession?: Error; setSessionPermissions?: Error } = {}): FakeServer {
  const server: FakeServer = { permissionWrites: [], permissions, client: undefined as unknown as CompanionClient };
  const partial = {
    getSession: async () => {
      if (failures.getSession) throw failures.getSession;
      return { permissions: server.permissions };
    },
    setSessionPermissions: async (_id: string, next: PermissionRule[]) => {
      if (failures.setSessionPermissions) throw failures.setSessionPermissions;
      server.permissionWrites.push(next);
      server.permissions = next;
    },
    getMessagePage: async () => ({ data: snapshotFiles ? [{ type: "assistant", snapshot: { files: snapshotFiles }, time: { created: 1 } }] : [] }),
  };
  const strict = new Proxy(partial, {
    get: (target, name): unknown => {
      if (name in target) return Reflect.get(target, name);
      if (typeof name === "symbol" || name === "then") return undefined;
      return () => {
        throw new Error(`the safety hook called a client method the test does not model: ${name}`);
      };
    },
  });
  return Object.assign(server, { client: strict as unknown as CompanionClient });
}

const hook = (() => {
  const found = listJobHooks().find((h) => h.id === "safety");
  assert.ok(found?.onBeforePrompt && found.onAfterRun);
  const { onBeforePrompt, onAfterRun } = found;
  return {
    before: (ctx: JobContext) => callHookPromise(() => onBeforePrompt(ctx)),
    after: (ctx: JobContext, result: RunResult) => callHookPromise(() => onAfterRun(ctx, result)),
  };
})();

interface ContextOptions {
  readonly flags?: Record<string, unknown>;
  readonly isWrite?: boolean;
  readonly sessionId?: string;
  readonly directory?: string;
  readonly prompt?: string;
}

function contextFor(workspace: string, job: JobData, server: FakeServer, { flags = {}, isWrite = true, sessionId = "ses_1", directory, prompt = "do work" }: ContextOptions = {}): { ctx: JobContext; logs: string[] } {
  const logs: string[] = [];
  upsertJob(workspace, job);
  const ctx = createJobContext({
    job: readJob(job), workspace, ...(directory ? { directory } : {}), client: server.client, sessionId,
    options: { taskText: prompt, isWrite, flags }, log: (m) => logs.push(m),
  });
  ctx.prompt = prompt;
  return { ctx, logs };
}

const editRulesOf = (workspace: string, id: string): PermissionRule[] => {
  const rules = (findJob(workspace, id)?.["editRules"] as { rules?: unknown } | undefined)?.rules;
  return permissionRules(rules);
};

describe("task option validation", () => {
  const validate = (command: string, options: ParsedOptions, positional: string[], workspace = "/ws"): void => {
    for (const validator of commandSchema(command).validators) validator(options, positional, workspace);
  };

  it("registers the safety options on every task command", () => {
    for (const command of TASK_COMMANDS) {
      const schema = commandSchema(command);
      for (const option of ["isolate", "allow-protected", "allow-secrets"]) assert.ok(schema.booleanOptions.includes(option), `${command} ${option}`);
      assert.ok(schema.listOptions.includes("allow-path"));
    }
  });

  it("rejects secrets in the prompt unless allowed, and bad or plan-agent allow paths", () => {
    for (const command of TASK_COMMANDS) {
      assert.throws(() => validate(command, {}, [`use ${AWS_KEY}`]), (e: unknown) => e instanceof CompanionError && e.exitCode === EXIT.USAGE);
      assert.doesNotThrow(() => validate(command, { "allow-secrets": true }, [`use ${AWS_KEY}`]));
      assert.doesNotThrow(() => validate(command, {}, ["clean prompt"]));
      assert.throws(() => validate(command, { "allow-path": ["../x"] }, ["x"]), /must not contain/);
      assert.throws(() => validate(command, { "allow-path": ["src/"], agent: "plan" }, ["x"]), /plan agent makes none/);
      assert.doesNotThrow(() => validate(command, { "allow-path": ["src/"], agent: "build" }, ["x"]));
      assert.doesNotThrow(() => validate(command, { "allow-path": "not-a-list" }, ["x"]));
    }
  });

  it("scans the prompt read from --prompt-file", (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hard-prompt-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "prompt.txt");
    fs.writeFileSync(file, `deploy with ${AWS_KEY}`);
    assert.throws(() => validate("task", { "prompt-file": file }, []), /AWS access key/);
  });
});

describe("onBeforePrompt", () => {
  it("blocks a prompt with secrets before touching the server", async (t) => {
    const { repo } = await makeRepo(t);
    const server = fakeServer();
    const { ctx } = contextFor(repo, { id: "j1" }, server, { prompt: `use ${AWS_KEY}` });
    await assert.rejects(async () => hook.before(ctx), /contains secrets/);
    assert.deepEqual(server.permissionWrites, []);
  });

  it("lets --allow-secrets through", async (t) => {
    const { repo } = await makeRepo(t);
    const server = fakeServer();
    const { ctx } = contextFor(repo, { id: "j2" }, server, { prompt: `use ${AWS_KEY}`, flags: { "allow-secrets": true, "allow-protected": true } });
    await hook.before(ctx);
  });

  it("sets protected-path rules on a write task and records them on the job", async (t) => {
    const { repo } = await makeRepo(t);
    const server = fakeServer();
    const { ctx, logs } = contextFor(repo, { id: "j3" }, server);
    await hook.before(ctx);
    assert.equal(server.permissionWrites.length, 1);
    assert.ok(server.permissionWrites[0]?.some((r) => r.resource === ".env*" && r.effect === "deny"));
    const stored = findJob(repo, "j3")?.["editRules"] as { allow: string[]; allowProtected: boolean; rules: unknown[] };
    assert.deepEqual(stored.allow, []);
    assert.equal(stored.allowProtected, false);
    assert.ok(stored.rules.length > 0);
    assert.ok(logs.includes("Edit rules: any path; protected paths denied"));
  });

  it("limits edits to --allow-path and keeps the server's own rules between scope and guard", async (t) => {
    const { repo } = await makeRepo(t);
    const own: PermissionRule = { action: "edit", resource: "private/*", effect: "deny" };
    const server = fakeServer(null, [own]);
    const { ctx, logs } = contextFor(repo, { id: "j4" }, server, { flags: { "allow-path": ["src/"] } });
    await hook.before(ctx);
    const written = server.permissionWrites[0] ?? [];
    assert.deepEqual(written[0], { action: "edit", resource: "*", effect: "deny" });
    assert.ok(written.some((r) => r.resource === "private/*"));
    assert.equal(written.at(-1)?.effect, "deny");
    assert.ok(logs.some((l) => l.includes("only src/")));
  });

  it("writes no rules with --allow-protected, and says protected paths are allowed", async (t) => {
    const { repo } = await makeRepo(t);
    const server = fakeServer();
    const { ctx, logs } = contextFor(repo, { id: "j5" }, server, { flags: { "allow-protected": true } });
    await hook.before(ctx);
    assert.deepEqual(server.permissionWrites, []);
    assert.ok(logs.includes("Edit rules: any path; protected paths allowed"));
  });

  it("does not touch a read-only task, and records nothing", async (t) => {
    const { repo } = await makeRepo(t);
    const server = fakeServer();
    const { ctx, logs } = contextFor(repo, { id: "j6" }, server, { isWrite: false });
    await hook.before(ctx);
    assert.deepEqual(server.permissionWrites, []);
    assert.equal(findJob(repo, "j6")?.["editRules"], undefined);
    assert.deepEqual(logs, []);
  });

  it("removes an earlier run's rules from a resumed session when this run sets none", async (t) => {
    const { repo } = await makeRepo(t);
    const earlier: PermissionRule = { action: "edit", resource: "old/*", effect: "allow" };
    upsertJob(repo, { id: "prev", opencodeSessionId: "ses_r", editRules: { allow: [], allowProtected: false, rules: [earlier] } });
    const server = fakeServer(null, [earlier]);
    const { ctx } = contextFor(repo, { id: "j7" }, server, { sessionId: "ses_r", isWrite: false });
    await hook.before(ctx);
    assert.deepEqual(server.permissionWrites, [[]]);
  });

  it("refuses to run unguarded when the session rules cannot be read", async (t) => {
    const { repo } = await makeRepo(t);
    const server = fakeServer(null, [], { getSession: new Error("server gone") });
    const { ctx } = contextFor(repo, { id: "f1" }, server);
    await assert.rejects(async () => hook.before(ctx), /server gone/);
    assert.deepEqual(server.permissionWrites, []);
    assert.equal(findJob(repo, "f1")?.["editRules"], undefined);
  });

  it("refuses to run unguarded when the session rules cannot be written", async (t) => {
    const { repo } = await makeRepo(t);
    const server = fakeServer(null, [], { setSessionPermissions: new Error("permission write rejected") });
    const { ctx, logs } = contextFor(repo, { id: "f2" }, server, { flags: { "allow-path": ["src/"] } });
    await assert.rejects(async () => hook.before(ctx), /permission write rejected/);
    assert.deepEqual(server.permissionWrites, []);
    assert.equal(findJob(repo, "f2")?.["editRules"], undefined);
    assert.deepEqual(logs, []);
  });

  it("sweeps snapshots of forgotten jobs, and survives a failing sweep", async (t) => {
    const { repo, git } = await makeRepo(t);
    const head = (await git("rev-parse", "HEAD")).trim();
    await pinSnapshots(repo, "forgotten", { base: head });
    const { ctx } = contextFor(repo, { id: "j8" }, fakeServer(), { flags: { "allow-protected": true } });
    await hook.before(ctx);
    assert.equal((await git("for-each-ref", "refs/opencode/")).includes("forgotten"), false);

    const outside = createNonRepoDir(t, "hard-safety-nogit");
    const second = contextFor(outside, { id: "j9" }, fakeServer(), { flags: { "allow-protected": true } });
    await assert.doesNotReject(async () => hook.before(second.ctx));
  });
});

describe("onAfterRun", () => {
  const result = { ok: true };

  it("records an isolated job's diff and flags files outside the allow-path rules", async (t) => {
    const { repo } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "ar1");
    write(wt.path, "src/a.ts", "a\n");
    write(wt.path, "other/b.ts", "b\n");
    const rules = [{ action: "edit", resource: "*", effect: "deny" }, { action: "edit", resource: "src/*", effect: "allow" }];
    const { ctx, logs } = contextFor(repo, { id: "ar1", worktree: wt, editRules: { allow: ["src/"], allowProtected: false, rules } }, fakeServer(), { directory: wt.path });
    await hook.after(ctx, result);
    const job = findJob(repo, "ar1");
    assert.deepEqual((job?.["isolation"] as { files: string[] }).files.sort(), ["other/b.ts", "src/a.ts"]);
    assert.deepEqual(job?.["editViolations"], ["other/b.ts"]);
    assert.ok(logs.some((l) => l.startsWith("Files changed outside the edit rules: other/b.ts")));
  });

  it("uses the files OpenCode reported for an in-place job, and ignores allowed ones", async (t) => {
    const { repo, git } = await makeRepo(t);
    const before = (await git("rev-parse", "HEAD^{tree}")).trim();
    const rules = [{ action: "edit", resource: ".env", effect: "deny" }];
    const { ctx } = contextFor(repo, { id: "ar2", opencodeSessionId: "ses_1", worktreeBefore: before, editRules: { allow: [], allowProtected: false, rules } }, fakeServer([".env", "ok.ts"]));
    write(repo, ".env", "S=1\n");
    await hook.after(ctx, result);
    const job = findJob(repo, "ar2");
    assert.deepEqual(job?.["editedFiles"], [".env", "ok.ts"]);
    assert.deepEqual(job?.["editViolations"], [".env"]);
    assert.ok(job?.["worktreeAfter"]);
  });

  it("falls back to the stored git file list, and flags nothing when every file is allowed", async (t) => {
    const { repo } = await makeRepo(t);
    const { ctx } = contextFor(repo, { id: "ar3", filesChanged: { files: [".env"], source: "git" } }, fakeServer());
    await hook.after(ctx, result);
    assert.equal(findJob(repo, "ar3")?.["editViolations"], undefined);
    const rules = [{ action: "edit", resource: ".env", effect: "deny" }];
    const second = contextFor(repo, { id: "ar4", filesChanged: { files: [".env"], source: "git" }, editRules: { allow: [], allowProtected: false, rules } }, fakeServer());
    await hook.after(second.ctx, result);
    assert.deepEqual(findJob(repo, "ar4")?.["editViolations"], [".env"]);
    const mixed = contextFor(repo, { id: "ar6", filesChanged: { files: [".env", 3], source: "git" }, editRules: { allow: [], allowProtected: false, rules } }, fakeServer());
    await hook.after(mixed.ctx, result);
    assert.equal(findJob(repo, "ar6")?.["editViolations"], undefined);
  });

  it("flags nothing and records no files when OpenCode reports no snapshot files for an in-place job", async (t) => {
    const { repo, git } = await makeRepo(t);
    const before = (await git("rev-parse", "HEAD^{tree}")).trim();
    const rules = [{ action: "edit", resource: ".env", effect: "deny" }];
    const { ctx } = contextFor(repo, { id: "ar7", opencodeSessionId: "ses_1", worktreeBefore: before, editRules: { allow: [], allowProtected: false, rules } }, fakeServer([]));
    await hook.after(ctx, result);
    const job = findJob(repo, "ar7");
    assert.equal(job?.["editViolations"], undefined);
    assert.ok(job?.["worktreeAfter"]);
  });

  it("never fails the run when recording fails", async (t: TestContext) => {
    const { repo } = await makeRepo(t);
    const wt = { path: path.join(repo, "x"), branch: "b", base: "0".repeat(40) };
    fs.mkdirSync(wt.path);
    const { ctx, logs } = contextFor(repo, { id: "ar5", worktree: wt }, fakeServer());
    await assert.doesNotReject(async () => hook.after(ctx, result));
    assert.ok(logs.some((l) => l.startsWith("Could not record the job's changes for undo/apply:")));
  });
});

describe("job retention", () => {
  it("keeps jobs with a pending worktree when the job list is pruned", async (t) => {
    const { repo } = await makeRepo(t);
    const wt = { path: "/x/wt", branch: "opencode/k", base: "b" };
    const jobs: JobData[] = [
      { id: "pending", status: "completed", worktree: wt },
      { id: "applied", status: "completed", worktree: wt, isolation: { state: "applied" } },
    ];
    saveState(repo, { jobs });
    retainJobsWhen(() => false);
    assert.deepEqual(loadState(repo).jobs?.map((j) => j.id).sort(), ["applied", "pending"]);
  });
});
