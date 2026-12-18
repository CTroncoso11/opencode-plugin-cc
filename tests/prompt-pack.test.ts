import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, describe, it, type TestContext } from "node:test";
import { cleanupTmpDir, createGitRepo, createTmpDir } from "./helpers.mjs";
import { field, usageError } from "./support.ts";
import type { V2Options, cli as Cli, serveV2 as ServeV2 } from "./v2-fixture.mjs";

let dataDir: string;
let serveV2: typeof ServeV2;
let cli: typeof Cli;

const load = async () => ({
  ...await import("../plugins/opencode/src/lib/task-runner.ts"),
  ...await import("../plugins/opencode/src/lib/model-routing.ts"),
  ...await import("../plugins/opencode/src/lib/tracked-jobs.ts"),
  ...await import("../plugins/opencode/src/lib/job-control.ts"),
  ...await import("../plugins/opencode/src/lib/config.ts"),
  ...await import("../plugins/opencode/src/lib/state.ts"),
  ...await import("../plugins/opencode/src/lib/cli.ts"),
  ...await import("../plugins/opencode/src/lib/task-options.ts"),
  ...await import("../plugins/opencode/src/lib/queue.ts"),
  ...await import("../plugins/opencode/src/lib/job-hooks/prompt.ts"),
});
let lib: Awaited<ReturnType<typeof load>>;

const ENV_KEYS = [
  "OPENCODE_COMPANION_DATA", "OPENCODE_SERVER_URL", "OPENCODE_SERVER_PASSWORD", "OPENCODE_SERVER_USERNAME",
  "OPENCODE_COMPLETION_POLL_MS", "OPENCODE_PROMPT_TIMEOUT_MS",
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

before(async () => {
  dataDir = createTmpDir("opencode-prompt-pack");
  process.env["OPENCODE_COMPANION_DATA"] = dataDir;
  process.env["OPENCODE_SERVER_PASSWORD"] = "fixture";
  process.env["OPENCODE_SERVER_USERNAME"] = "opencode";
  process.env["OPENCODE_COMPLETION_POLL_MS"] = "10";
  process.env["OPENCODE_PROMPT_TIMEOUT_MS"] = "5000";
  ({ serveV2, cli } = await import("./v2-fixture.mjs"));
  const { loadExtensions } = await import("../plugins/opencode/src/lib/extensions.ts");
  await loadExtensions();
  lib = await load();
});

after(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  cleanupTmpDir(dataDir);
});

type Flags = Record<string, unknown>;

const request = (flags: Flags, fields: Flags = {}) =>
  ({ taskText: "Explain the build", agentName: "build", isWrite: true, resumeSessionId: null, model: null, flags, ...fields });

async function fixture(t: TestContext, options: V2Options = {}) {
  const prompts: string[] = [];
  const server = await serveV2(t, { ...options, onPrompt: (text) => void prompts.push(text) });
  process.env["OPENCODE_SERVER_URL"] = server.baseUrl;
  return { server, prompts };
}

async function runJob(workspace: string, req: ReturnType<typeof request>, fields: Flags = {}) {
  const job = lib.createJobRecord(workspace, "task", { request: req, ...fields });
  const error: unknown = await lib.runTask(workspace, job.id, req).then(() => null, (err: unknown) => err);
  return { job: lib.findJob(workspace, job.id), error, id: job.id };
}

const packOf = (job: unknown): Flags => {
  const pack: unknown = job && typeof job === "object" ? Reflect.get(job, "promptPack") : undefined;
  return pack && typeof pack === "object" ? { ...pack } : {};
};

describe("prompt pack options", () => {
  it("--topic resumes the newest finished task of the topic", async (t) => {
    const workspace = await createGitRepo(t);
    lib.upsertJob(workspace, {
      id: "task-old", type: "task", status: "completed", opencodeSessionId: "ses_old", completedAt: new Date().toISOString(), promptPack: { topic: "auth" },
    });
    const sticky = await lib.commandContext(["--cwd", workspace, "--topic", "auth", "Next step"], lib.TASK_SCHEMA, "task");
    assert.equal(sticky.options["resume-job"], "task-old");
    assert.equal(sticky.options["sticky-job"], "task-old");
    const explicit = await lib.commandContext(["--cwd", workspace, "--topic", "auth", "--resume-job", "task-x", "Next step"], lib.TASK_SCHEMA, "task");
    assert.equal(explicit.options["resume-job"], "task-x");
    assert.equal(explicit.options["sticky-job"], undefined);
    const fresh = await lib.commandContext(["--cwd", workspace, "--topic", "auth", "--fresh", "Next step"], lib.TASK_SCHEMA, "task");
    assert.equal(fresh.options["resume-job"], undefined);
    const other = await lib.commandContext(["--cwd", workspace, "--topic", "billing", "Next step"], lib.TASK_SCHEMA, "task");
    assert.equal(other.options["resume-job"], undefined);
  });

  it("--redact-secrets redacts the prompt before the safety check and the job record", async (t) => {
    const workspace = await createGitRepo(t);
    const context = await lib.commandContext(["--cwd", workspace, "--redact-secrets", "use", "AKIAABCDEFGHIJKLMNOP"], lib.TASK_SCHEMA, "task");
    assert.deepEqual(context.positional, ["use [REDACTED AWS access key]"]);
    await assert.rejects(lib.commandContext(["--cwd", workspace, "use", "AKIAABCDEFGHIJKLMNOP"], lib.TASK_SCHEMA, "task"), usageError(/secrets/));
    await assert.rejects(lib.commandContext(["--cwd", workspace, "--redact-secrets", "--allow-secrets", "x"], lib.TASK_SCHEMA, "task"), usageError(/only one/));
  });

  it("--verify-related and --verify-full need --verify, and not both", async (t) => {
    const workspace = await createGitRepo(t);
    await assert.rejects(lib.commandContext(["--cwd", workspace, "--verify-related", "x"], lib.TASK_SCHEMA, "task"), usageError(/needs --verify/));
    await assert.rejects(
      lib.commandContext(["--cwd", workspace, "--verify", "npm test", "--verify-related", "--verify-full", "x"], lib.TASK_SCHEMA, "task"),
      usageError(/only one/),
    );
  });

  it("verify-related needs --since and a command, and runs the full command when nothing changed", async (t) => {
    const workspace = await createGitRepo(t);
    const { server } = await fixture(t);
    const run = cli(t, server.baseUrl);
    const missing = await run("verify-related", "--cwd", workspace);
    assert.equal(missing.exitCode, 3, missing.stderr);
    const head = await run.exec({ cwd: workspace }, "verify-related", "--cwd", workspace, "--since", "HEAD", "--", "node -e \"console.log('ran')\"");
    assert.equal(head.exitCode, 0, head.stderr);
    assert.match(head.stderr, /\[verify-related\] full verify \(no changed files found\)/);
    assert.match(head.stdout, /ran/);
  });

  it("quotes verify-related words for the shell", () => {
    assert.equal(lib.shellWord("plain/path.ts", true), "plain/path.ts");
    assert.equal(lib.shellWord("it's here", true), `'it'\\''s here'`);
    assert.equal(lib.shellWord('a "b"', false), '"a ""b"""');
    const command = lib.relatedVerifyCommand({ command: "npm test", since: "abc", directory: "/wt", workspace: "/ws" });
    assert.match(command, /verify-related --since abc --cwd \/wt --index \/ws -- .npm test.$/);
  });
});

describe("prompt pack runs", () => {
  it("records the topic, trims the prompt to prompt.maxChars and redacts attachments", async (t) => {
    const workspace = await createGitRepo(t);
    lib.setConfigValue(workspace, "prompt.maxChars", 1_000);
    const secret = path.join(workspace, "notes.txt");
    fs.writeFileSync(secret, "token=ghp_abcdefghijklmnopqrstuvwxyz0123456789AB\n");
    const { server, prompts } = await fixture(t);
    const log = Array.from({ length: 200 }, (_, i) => `ERROR step ${i} failed`).join("\n");
    const { job, error } = await runJob(workspace, request({ topic: "build", file: [secret] }, { taskText: `Fix it.\n${log}\nThanks.` }));
    assert.equal(error, null);
    assert.equal(prompts.length, 1);
    assert.ok((prompts[0] ?? "").length <= 1_000);
    assert.ok(prompts[0]?.startsWith("Fix it."));
    const pack = packOf(job);
    assert.equal(pack["topic"], "build");
    assert.equal(pack["redacted"], 1);
    assert.ok(Number(pack["trimmedChars"]) > 0);
    const sent = JSON.stringify(server.calls.find((call) => call.path.endsWith("/prompt"))?.body ?? {});
    assert.match(sent, /notes\.txt/);
    assert.ok(!sent.includes(pathToFileURL(secret).href), sent);
    assert.equal(fs.existsSync(path.join(path.dirname(lib.jobDataPath(workspace, job?.id ?? "")), `${job?.id}-attachments`)), false);
  });

  it("reuses the result of an identical read-only task: no second prompt", async (t) => {
    const workspace = await createGitRepo(t);
    lib.setConfigValue(workspace, "cache.resultTtlMs", 60_000);
    const { prompts } = await fixture(t, { text: "The build uses bun." });
    const readOnly = request({}, { agentName: "plan", isWrite: false });
    const first = lib.createJobRecord(workspace, "task", { request: readOnly });
    assert.deepEqual(await lib.runRoutedTask(workspace, first.id, readOnly), { jobId: first.id, ok: true });
    const second = lib.createJobRecord(workspace, "task", { request: readOnly });
    assert.deepEqual(await lib.runRoutedTask(workspace, second.id, readOnly), { jobId: second.id, ok: true });
    assert.equal(prompts.length, 1);
    const reused = lib.findJob(workspace, second.id);
    assert.equal(reused?.status, "completed");
    assert.equal(packOf(reused)["reusedFrom"], first.id);
    const data: unknown = JSON.parse(fs.readFileSync(lib.jobDataPath(workspace, second.id), "utf8"));
    assert.match(String(field(data, "rendered")), /The build uses bun/);

    fs.writeFileSync(path.join(workspace, "new.txt"), "changed tree");
    const third = lib.createJobRecord(workspace, "task", { request: readOnly });
    await lib.runRoutedTask(workspace, third.id, { ...readOnly, flags: { "no-reuse": true } });
    assert.equal(prompts.length, 2);
  });

  it("does not reuse a result when an attached file outside the git tree changed", async (t) => {
    const workspace = await createGitRepo(t);
    lib.setConfigValue(workspace, "cache.resultTtlMs", 60_000);
    const { prompts } = await fixture(t, { text: "Done." });
    const note = path.join(workspace, "ignored.log");
    fs.writeFileSync(path.join(workspace, ".gitignore"), "ignored.log\n");
    fs.writeFileSync(note, "one");
    const withFile = request({ file: [note] }, { agentName: "plan", isWrite: false });
    for (const content of ["one", "one", "two"]) {
      fs.writeFileSync(note, content);
      const job = lib.createJobRecord(workspace, "task", { request: withFile });
      await lib.runRoutedTask(workspace, job.id, withFile);
    }
    assert.equal(prompts.length, 2);
  });

  it("--verify-related runs the verify command through verify-related after the run", async (t) => {
    const workspace = await createGitRepo(t);
    await fixture(t);
    const { job, error } = await runJob(workspace, request({ verify: "node -e \"process.exit(0)\"", "verify-related": true }));
    assert.equal(error, null);
    const verify = job?.["verify"];
    assert.ok(verify && typeof verify === "object");
    assert.match(String(Reflect.get(verify, "cmd")), /verify-related --since \w+/);
    assert.equal(Reflect.get(verify, "passed"), true);
    assert.match(String(Reflect.get(verify, "output")), /full verify \(no changed files found\)/);
  });

  it("hands a finished queued task's session to the next small queued task", async (t) => {
    const workspace = await createGitRepo(t);
    lib.setConfigValue(workspace, "batch.enabled", true);
    const { server } = await fixture(t);
    const runner = lib.createJobRecord(workspace, "queue", { request: {} });
    const item = (id: string, taskText: string) =>
      ({ id, title: id, request: { taskText, flags: {} }, status: "queued", jobId: null, addedAt: new Date().toISOString(), startedAt: null, finishedAt: null });
    fs.mkdirSync(path.dirname(lib.queueFile(workspace)), { recursive: true });
    fs.writeFileSync(lib.queueFile(workspace), JSON.stringify({ runner: runner.id, items: [item("q2", "fix another typo")] }));
    const { error } = await runJob(workspace, request({}, { taskText: "fix a typo" }), { parentJobId: runner.id });
    assert.equal(error, null);
    const next = lib.readQueue(workspace).items[0];
    assert.equal(next?.request["resumeSessionId"], server.sessionID);
    assert.deepEqual(next?.request["batch"], { sessionId: server.sessionID, index: 1 });
  });
});
