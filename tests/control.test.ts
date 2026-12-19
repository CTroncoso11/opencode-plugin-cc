import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { before, test, type TestContext } from "node:test";
import { Effect, Stream } from "effect";
import { createGitRepo, createTmpDir } from "./helpers.mjs";
import { useDataDir } from "./support.ts";
import type { serveV2 as ServeV2 } from "./v2-fixture.mjs";
import { controlOf } from "../plugins/opencode/src/core/domain/control.ts";
import { StepEvent } from "../plugins/opencode/src/core/domain/step-events.ts";
import type { JobContext } from "../plugins/opencode/src/core/domain/hooks.ts";
import { OpenCode, OpenCodeLive } from "../plugins/opencode/src/core/services/OpenCode.ts";
import type { CompanionClient, SubscribeInput } from "../plugins/opencode/src/lib/opencode-server.ts";

const load = async () => ({
  ...await import("../plugins/opencode/src/lib/args.ts"),
  ...await import("../plugins/opencode/src/lib/job-hooks.ts"),
  ...await import("../plugins/opencode/src/lib/step-hooks.ts"),
  ...await import("../plugins/opencode/src/lib/state.ts"),
  ...await import("../plugins/opencode/src/lib/config.ts"),
  ...await import("../plugins/opencode/src/lib/git.ts"),
  ...await import("../plugins/opencode/src/lib/render.ts"),
  ...await import("../plugins/opencode/src/core/commands/history.ts"),
  ...await import("./promise-api/jobs.ts"),
  ...await import("./promise-api/git.ts"),
});
let lib: Awaited<ReturnType<typeof load>>;
let serveV2: typeof ServeV2;

before(async () => {
  process.env["OPENCODE_SERVER_PASSWORD"] = "fixture";
  process.env["OPENCODE_SERVER_USERNAME"] = "opencode";
  ({ serveV2 } = await import("./v2-fixture.mjs"));
  lib = await load();
  await import("../plugins/opencode/src/lib/job-hooks/control.ts");
  await import("../plugins/opencode/src/lib/report-sections/control.ts");
});

const SESSION = "ses_fixture";

interface Setup {
  readonly ctx: JobContext;
  readonly repo: string;
  readonly logged: string[];
  readonly server: Awaited<ReturnType<typeof ServeV2>>;
}

interface SetupOptions {
  readonly flags?: Record<string, string>;
  readonly relay?: boolean;
  /** A git repository and a write run; snapshots need it, and it is slow on some machines. */
  readonly git?: boolean;
}

async function setup(t: TestContext, { flags = {}, relay = false, git = false }: SetupOptions = {}): Promise<Setup> {
  useDataDir(t, createTmpDir("control-data"));
  const repo = git ? await createGitRepo(t) : createTmpDir("control-workspace");
  if (!git) t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const server = await serveV2(t);
  const id = `task-control-${Math.random().toString(36).slice(2, 8)}`;
  const worktreeBefore = git ? await lib.snapshotWorktree(repo) : null;
  lib.upsertJob(repo, { id, type: "task", status: "running", worktreeBefore, createdAt: new Date().toISOString() });
  const logged: string[] = [];
  const ctx = lib.createJobContext({
    job: { id }, workspace: repo, client: server.client, sessionId: SESSION,
    options: { taskText: "x", agentName: "build", isWrite: git, flags }, log: (line) => void logged.push(line),
  });
  if (relay) ctx.promptOptions = { relayInput: true };
  return { ctx, repo, logged, server };
}

const base = (ctx: JobContext) => ({ jobId: ctx.job.id, sessionId: SESSION });

async function send(ctx: JobContext, events: ReadonlyArray<StepEvent>): Promise<void> {
  for (const event of events) await lib.runStepHooks(event, ctx);
}

const stepEvents = (ctx: JobContext, step: number, at: number, finish = "tool-calls"): StepEvent[] => [
  StepEvent.StepStarted({ ...base(ctx), step, at, model: "p/m" }),
  StepEvent.ToolCalled({ ...base(ctx), step, at: at + 10, callId: `c${step}`, tool: "write", input: { step } }),
  StepEvent.ToolEnded({ ...base(ctx), step, at: at + 210, callId: `c${step}`, tool: "write", ok: true, durationMs: 200 }),
  StepEvent.StepEnded({
    ...base(ctx), step, at: at + 1000, durationMs: 1000, finish,
    tokens: { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, costUSD: 0.01,
  }),
];

const stored = (ctx: JobContext) => {
  const job = lib.loadState(ctx.workspace).jobs?.find((entry) => entry.id === ctx.job.id);
  assert.ok(job);
  return job;
};

const captured = async <A>(program: Effect.Effect<A, unknown>): Promise<{ value: A; out: string }> => {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  try {
    return { value: await Effect.runPromise(program), out: lines.join("\n") };
  } finally {
    console.log = original;
  }
};

test("the timeline keeps each step's snapshot, tools and files; history shows the diffs and rolls back", async (t) => {
  const { ctx, repo } = await setup(t, { git: true });
  await send(ctx, [StepEvent.RunStarted({ ...base(ctx), at: 1000 })]);
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  await send(ctx, [...stepEvents(ctx, 1, 1000), StepEvent.FilesChanged({ ...base(ctx), step: 1, at: 2000, files: ["a.txt"] })]);
  fs.writeFileSync(path.join(repo, "b.txt"), "two\n");
  await send(ctx, [
    ...stepEvents(ctx, 2, 3000, "stop"), StepEvent.FilesChanged({ ...base(ctx), step: 2, at: 4000, files: ["b.txt"] }),
    StepEvent.RunEnded({ ...base(ctx), at: 4100, ok: true, durationMs: 3100 }),
  ]);

  const control = controlOf(stored(ctx));
  assert.deepEqual(control.timeline?.map((entry) => [entry.step, entry.tools, entry.files, typeof entry.snapshot]), [
    [1, ["write"], ["a.txt"], "string"], [2, ["write"], ["b.txt"], "string"],
  ]);
  assert.deepEqual(control.time, { totalMs: 3100, waitingMs: 0, modelMs: 1600, toolsMs: 400, verifyMs: 0 });

  const listed = await captured(lib.history([ctx.job.id, "--cwd", repo]).pipe(Effect.provide(lib.layer)));
  assert.match(listed.out, /Step 1 .*write\n\s+a\.txt \| 1 \+/);
  assert.match(listed.out, /Step 2 .*write\n\s+b\.txt \| 1 \+/);
  const patch = await captured(lib.history([ctx.job.id, "--patch", "--cwd", repo]).pipe(Effect.provide(lib.layer)));
  assert.match(patch.out, /\+two/);

  lib.upsertJob(repo, { id: ctx.job.id, status: "completed", completedAt: new Date().toISOString() });

  const bad = await Effect.runPromiseExit(lib.history([ctx.job.id, "--rollback", "7", "--cwd", repo]).pipe(Effect.provide(lib.layer)));
  assert.equal(bad._tag, "Failure");
  const dry = await captured(lib.history([ctx.job.id, "--rollback", "1", "--dry-run", "--cwd", repo]).pipe(Effect.provide(lib.layer)));
  assert.match(dry.out, /would restore 1 file\.\n- b\.txt/);
  assert.equal(fs.existsSync(path.join(repo, "b.txt")), true);

  const rolled = await captured(lib.history([ctx.job.id, "--rollback", "1", "--cwd", repo]).pipe(Effect.provide(lib.layer)));
  assert.equal(rolled.value, 0);
  assert.equal(fs.existsSync(path.join(repo, "b.txt")), false);
  assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "one\n");
  assert.equal(controlOf(stored(ctx)).rolledBackTo, 1);

  await captured(lib.history([ctx.job.id, "--rollback", "0", "--cwd", repo]).pipe(Effect.provide(lib.layer)));
  assert.equal(fs.existsSync(path.join(repo, "a.txt")), false);
  const same = await captured(lib.history([ctx.job.id, "--rollback", "0", "--cwd", repo]).pipe(Effect.provide(lib.layer)));
  assert.match(same.out, /already at step 0/);
  await captured(lib.history([ctx.job.id, "--rollback", "2", "--cwd", repo]).pipe(Effect.provide(lib.layer)));
  assert.equal(fs.readFileSync(path.join(repo, "b.txt"), "utf8"), "two\n", "a later step can be restored again");
  assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "one\n");

  const json = await captured(lib.history([ctx.job.id, "--json", "--cwd", repo]).pipe(Effect.provide(lib.layer)));
  const parsed: unknown = JSON.parse(json.out);
  assert.ok(typeof parsed === "object" && parsed !== null && "steps" in parsed && Array.isArray(parsed.steps));
  assert.equal(parsed.steps.length, 2);
});

test("a rollback that would overwrite later edits changes nothing and fails", async (t) => {
  const { ctx, repo } = await setup(t, { git: true });
  await send(ctx, [StepEvent.RunStarted({ ...base(ctx), at: 1000 })]);
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  await send(ctx, [...stepEvents(ctx, 1, 1000), StepEvent.FilesChanged({ ...base(ctx), step: 1, at: 2000, files: ["a.txt"] })]);
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n");
  await send(ctx, [
    ...stepEvents(ctx, 2, 3000, "stop"), StepEvent.FilesChanged({ ...base(ctx), step: 2, at: 4000, files: ["a.txt"] }),
    StepEvent.RunEnded({ ...base(ctx), at: 4100, ok: true, durationMs: 3100 }),
  ]);
  lib.upsertJob(repo, { id: ctx.job.id, status: "completed", completedAt: new Date().toISOString() });
  fs.writeFileSync(path.join(repo, "a.txt"), "edited later\n");
  const result = await captured(lib.history([ctx.job.id, "--rollback", "1", "--cwd", repo]).pipe(Effect.provide(lib.layer)));
  assert.equal(result.value, 1);
  assert.match(result.out, /Nothing was rolled back/);
  assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "edited later\n");
  assert.equal(controlOf(stored(ctx)).rolledBackTo, undefined);
});

test("history needs a job and says when a job has no timeline", async (t) => {
  const { ctx, repo } = await setup(t);
  const missing = await Effect.runPromiseExit(lib.history(["--cwd", repo]).pipe(Effect.provide(lib.layer)));
  assert.equal(missing._tag, "Failure");
  const empty = await captured(lib.history([ctx.job.id, "--cwd", repo]).pipe(Effect.provide(lib.layer)));
  assert.match(empty.out, /has no step timeline/);
});

test("a checkpoint stops a run nobody can answer, with the followup to continue", async (t) => {
  const { ctx } = await setup(t, { flags: { "checkpoint-every": "2" } });
  await send(ctx, [StepEvent.RunStarted({ ...base(ctx), at: 1000 }), ...stepEvents(ctx, 1, 1000)]);
  assert.equal(ctx.signal.aborted, false);
  await send(ctx, stepEvents(ctx, 2, 3000));
  assert.equal(ctx.signal.aborted, true);
  assert.match(ctx.stopReason ?? "", /Checkpoint after step 2.*followup/);
  assert.equal(controlOf(stored(ctx)).checkpoints, 1);
});

test("a checkpoint of a relayed run holds the next tool call in the inbox, then lifts after the answer", async (t) => {
  const { ctx, server, logged } = await setup(t, { flags: { "checkpoint-every": "1" }, relay: true });
  await send(ctx, [StepEvent.RunStarted({ ...base(ctx), at: 1000 }), ...stepEvents(ctx, 1, 1000)]);
  const updates = () => server.calls.filter((call) => call.method === "PATCH" || /update|permission/.test(call.path));
  const gated = (await ctx.client.getSession(SESSION)).permissions ?? [];
  assert.deepEqual(gated.at(-1), { action: "*", resource: "*", effect: "ask" });
  assert.equal(controlOf(stored(ctx)).pause?.state, "waiting");
  assert.match(logged.join("\n"), /\[checkpoint\] Paused after step 1/);
  assert.ok(updates().length > 0);

  await send(ctx, [
    StepEvent.StepStarted({ ...base(ctx), step: 2, at: 2100, model: "p/m" }),
    StepEvent.ToolCalled({ ...base(ctx), step: 2, at: 2200, callId: "late", tool: "write", input: {} }),
    StepEvent.ToolEnded({ ...base(ctx), step: 2, at: 2300, callId: "late", tool: "write", ok: true, durationMs: 100 }),
  ]);
  const restored = (await ctx.client.getSession(SESSION)).permissions ?? [];
  assert.equal(restored.some((rule) => rule.action === "*"), false);
  assert.equal(controlOf(stored(ctx)).pause?.state, "continued");
  assert.equal(ctx.signal.aborted, false);
});

test("a repeated tool call stalls the run with a hand-off hint; abort stops it", async (t) => {
  const { ctx, logged } = await setup(t);
  lib.setConfigValue(ctx.workspace, ["stall", "repeatLimit"], 3);
  const call = (i: number) => StepEvent.ToolCalled({ ...base(ctx), step: 1, at: 1000 + i, callId: `r${i}`, tool: "read", input: { file: "x" } });
  await send(ctx, [StepEvent.RunStarted({ ...base(ctx), at: 1000 }), call(1), call(2)]);
  assert.equal(controlOf(stored(ctx)).stall ?? null, null);
  await send(ctx, [call(3)]);
  const stall = controlOf(stored(ctx)).stall;
  assert.equal(stall?.reason, "repeat");
  assert.match(stall?.handoff ?? "", /Claude subagent.*\/opencode:result/);
  assert.match(logged.join("\n"), /\[stall\] Stalled: the same read call ran 3 times/);
  assert.equal(ctx.signal.aborted, false, "warn is the default action");

  const second = await setup(t, { flags: { "stall-steps": "2" }, git: true });
  lib.setConfigValue(second.ctx.workspace, ["stall", "action"], "abort");
  await send(second.ctx, [StepEvent.RunStarted({ ...base(second.ctx), at: 1000 }), ...stepEvents(second.ctx, 1, 1000), ...stepEvents(second.ctx, 2, 3000)]);
  assert.equal(second.ctx.signal.aborted, false);
  await send(second.ctx, [StepEvent.StepStarted({ ...base(second.ctx), step: 3, at: 5000, model: null })]);
  assert.equal(second.ctx.signal.aborted, true);
  assert.match(second.ctx.stopReason ?? "", /2 steps in a row changed no file.*Claude subagent/);
});

test("a run with no step event for stall.idleMs stalls on the next progress check; waiting time is counted", async (t) => {
  const { ctx } = await setup(t);
  lib.setConfigValue(ctx.workspace, ["stall", "idleMs"], 1000);
  const old = Date.now() - 5000;
  await send(ctx, [StepEvent.RunStarted({ ...base(ctx), at: old })]);
  lib.upsertJob(ctx.workspace, { id: ctx.job.id, status: "waiting-input" });
  const snapshot = { terminal: false, running: true, outcome: undefined, completed: 0, message: undefined, text: "", finish: undefined, error: undefined, lastUpdatedAt: 0 };
  await lib.runJobHooks("onProgress", ctx, snapshot);
  assert.equal(controlOf(stored(ctx)).stall ?? null, null, "a job that waits for an answer is not stalled");
  lib.upsertJob(ctx.workspace, { id: ctx.job.id, status: "running" });
  await lib.runJobHooks("onProgress", ctx, snapshot);
  assert.equal(controlOf(stored(ctx)).stall?.reason, "idle");
  await send(ctx, [StepEvent.RunEnded({ ...base(ctx), at: Date.now(), ok: true, durationMs: 5000 })]);
  assert.ok((controlOf(stored(ctx)).time?.waitingMs ?? -1) >= 0);
  await send(ctx, stepEvents(ctx, 9, Date.now()));
  assert.equal(controlOf(stored(ctx)).timeline?.length ?? 0, 0, "events after the run ended are ignored");
});

test("the report shows the time breakdown, the steps, the stall and the pause", () => {
  const job = {
    id: "task-r", type: "task", status: "completed",
    control: {
      time: { totalMs: 61_000, waitingMs: 20_000, modelMs: 30_000, toolsMs: 11_000, verifyMs: 4000 },
      timeline: [{ step: 1, at: 1, durationMs: 1, model: null, tools: [], files: [], snapshot: null, tokens: 0, costUSD: 0 }],
      stall: { reason: "idle", step: 1, at: 1, message: "Stalled: no progress for 300s", handoff: "Hand it over." },
      pause: { reason: "checkpoint", step: 1, at: 1, state: "continued" },
      rolledBackTo: 0,
    },
  };
  const section = lib.listReportSections().find((entry) => entry.id === "control");
  assert.ok(section);
  const text = String(section.render(job));
  assert.match(text, /\*\*Time\*\*: 1m 5s \(model 30s, tools 11s, waiting 20s, verify 4s\)/);
  assert.match(text, /\*\*Steps\*\*: 1 \(each step's diff: \/opencode:history task-r\)/);
  assert.match(text, /\*\*Stall\*\*: Stalled: no progress for 300s at step 1\. Hand it over\./);
  assert.match(text, /\*\*Paused\*\*: checkpoint after step 1 \(continued\)/);
  assert.match(text, /\*\*Rolled back to\*\*: step 0/);
  assert.equal(section.render({ id: "task-none" }), null);
});

test("--checkpoint-every and --stall-steps need whole numbers", () => {
  const full = lib.commandSchema("task", {});
  const check = (args: string[]) => {
    const { options, positional } = lib.parseArgs(args, full);
    for (const validate of full.validators) validate(options, positional, "/w");
    return options;
  };
  assert.equal(check(["--checkpoint-every", "3", "--stall-steps", "4", "x"])["checkpoint-every"], "3");
  for (const flag of ["--checkpoint-every", "--stall-steps"]) {
    assert.throws(() => check([flag, "0", "x"]), new RegExp(`${flag} needs a whole number`));
    assert.throws(() => check([flag, "two", "x"]), new RegExp(`${flag} needs a whole number`));
  }
});

test("the session event stream closes its server connection when it ends", async (t) => {
  const server = await serveV2(t, { events: true });
  const signals: AbortSignal[] = [];
  const subscribe = server.client.subscribeEvents;
  assert.ok(subscribe);
  const client: CompanionClient = {
    ...server.client,
    subscribeEvents: (options: SubscribeInput) => {
      if (options?.signal) signals.push(options.signal);
      return subscribe(options);
    },
  };
  const program = Effect.gen(function* () {
    const events = (yield* OpenCode).sessionEvents(client, SESSION, ["session.idle"]);
    yield* Stream.runDrain(events.pipe(Stream.interruptWhen(Effect.sync(() => server.emit({ type: "session.idle", data: { sessionID: SESSION } })))));
  });
  await Effect.runPromise(program.pipe(Effect.provide(OpenCodeLive)));
  assert.equal(signals.length, 1);
  assert.equal(signals[0]?.aborted, true);
});
