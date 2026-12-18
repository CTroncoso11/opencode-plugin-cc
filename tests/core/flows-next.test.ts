import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it, type TestContext } from "node:test";
import { Effect, Layer } from "effect";
import { TestConsole } from "effect/testing";
import { cleanupTmpDir, createTmpDir } from "../helpers.mjs";
import { useDataDir } from "../support.ts";
import { fanoutSplit } from "../../plugins/opencode/src/core/commands/fanout-split.ts";
import { flow } from "../../plugins/opencode/src/core/commands/flow.ts";
import { tdd } from "../../plugins/opencode/src/core/commands/tdd.ts";
import { MAX_WAIT_ROUNDS } from "../../plugins/opencode/src/core/flow-task.ts";
import { EXIT } from "../../plugins/opencode/src/lib/errors.ts";
import type { VerifyRun } from "../../plugins/opencode/src/core/domain/verify.ts";
import { FlowHost, type JobChange } from "../../plugins/opencode/src/core/services/FlowHost.ts";
import { Workspace } from "../../plugins/opencode/src/core/services/Workspace.ts";
import type { CompanionFailure } from "../../plugins/opencode/src/core/errors.ts";
import type { CommandResult } from "../../plugins/opencode/src/core/services/Process.ts";

const REPO = "/work/repo";
const CHANGE: JobChange = { path: "/work/wt", stat: " a.ts | 2 +-", patch: "diff --git a/a.ts b/a.ts\n+x" };

interface Task {
  readonly ok?: boolean;
  readonly text?: string;
  /** Rounds that answer "still running" before the result. */
  readonly running?: number;
}

interface Script {
  readonly tasks?: ReadonlyArray<Task>;
  readonly change?: JobChange | null;
  readonly verifies?: ReadonlyArray<VerifyRun>;
  readonly apply?: CommandResult;
  readonly fanout?: CommandResult;
  readonly startFails?: boolean;
}

interface Call {
  readonly subcommand: string;
  readonly args: ReadonlyArray<string>;
  readonly input: string | undefined;
}

const result = (exitCode: number, stdout = "", stderr = ""): CommandResult => ({ exitCode, stdout, stderr });
const verifyRun = (passed: boolean, output = ""): VerifyRun => ({ passed, exitCode: passed ? 0 : 1, timedOut: false, output });

/** A host that answers companion calls from a script and records them. */
function makeHost(script: Script) {
  const calls: Call[] = [];
  const verified: string[] = [];
  const waits = new Map<string, number>();
  let started = 0;
  let verifyIndex = 0;
  const layer = Layer.succeed(FlowHost, {
    run: (subcommand, args, options) => Effect.sync(() => {
      calls.push({ subcommand, args, input: options.input });
      if (subcommand === "task") {
        if (script.startFails) return result(EXIT.FAILED, "", "no server");
        started += 1;
        return result(EXIT.OK, `OpenCode task started in background: task-${started}\nWorkspace: ${REPO}\n`);
      }
      if (subcommand === "wait-and-result") {
        const id = args[0] ?? "";
        const task = script.tasks?.[Number(id.replace("task-", "")) - 1] ?? {};
        const rounds = waits.get(id) ?? 0;
        waits.set(id, rounds + 1);
        if (rounds < (task.running ?? 0)) return result(EXIT.RUNNING);
        return result(task.ok === false ? EXIT.FAILED : EXIT.OK, task.text ?? "done");
      }
      if (subcommand === "apply") return script.apply ?? result(EXIT.OK, "Applied 1 file");
      if (subcommand === "fanout") return script.fanout ?? result(EXIT.OK, "## Job: fanout-1");
      return result(EXIT.FAILED, "", `unexpected ${subcommand}`);
    }),
    change: () => Effect.succeed(script.change === undefined ? CHANGE : script.change),
    verify: (command, cwd) => Effect.sync(() => {
      verified.push(`${command} @ ${cwd}`);
      return script.verifies?.[verifyIndex++] ?? verifyRun(true);
    }),
  });
  return { layer, calls, verified, tasks: () => calls.filter((call) => call.subcommand === "task") };
}

const workspaceLayer = Layer.succeed(Workspace, { resolve: (cwd) => Effect.succeed(cwd ?? REPO) });

interface Outcome {
  readonly code: number | null;
  readonly failure: string | null;
  readonly stdout: string;
  readonly stderr: string;
}

async function runCommand(
  program: (argv: ReadonlyArray<string>) => Effect.Effect<number, CompanionFailure, Workspace | FlowHost>,
  argv: ReadonlyArray<string>,
  host: ReturnType<typeof makeHost>,
): Promise<Outcome> {
  return Effect.runPromise(Effect.gen(function* () {
    const exit = yield* Effect.exit(program(argv));
    const stdout = (yield* TestConsole.logLines).join("\n");
    const stderr = (yield* TestConsole.errorLines).join("\n");
    return exit._tag === "Success"
      ? { code: exit.value, failure: null, stdout, stderr }
      : { code: null, failure: JSON.stringify(exit.cause), stdout, stderr };
  }).pipe(Effect.provide(Layer.mergeAll(host.layer, workspaceLayer, TestConsole.layer))));
}

function useDirs(t: TestContext): string {
  useDataDir(t, createTmpDir("opencode-flows-next"));
  const dir = createTmpDir("opencode-flows-next-files");
  t.after(() => cleanupTmpDir(dir));
  return dir;
}

const FLOW = [
  "name: demo", "task: Add a login form", "verify: npm test", "model: p/base", "steps:",
  "  - step: plan", "    budget: { cost: 0.25, steps: 20 }",
  "  - step: implement", "    model: p/big", "    retries: 3", "    budget: { cost: 1.5, timeout: 600 }",
  "  - step: verify", "    command: npm run verify", "  - step: review", "    model: q/other", "    prompt: Look at security.", "  - step: apply", "    keep: true",
].join("\n");

const flowFile = (dir: string, text = FLOW): string => {
  const file = `${dir}/demo.yml`;
  fs.writeFileSync(file, text);
  return file;
};

describe("flow run", () => {
  it("runs every step with its own model and budget, and applies at the end", async (t) => {
    const dir = useDirs(t);
    const host = makeHost({ tasks: [{ text: "1. edit a.ts" }, { text: "built" }, { text: "no problems\nVERDICT: PASS" }] });
    const out = await runCommand(flow, ["run", flowFile(dir)], host);

    assert.equal(out.code, EXIT.OK, out.failure ?? out.stderr);
    assert.match(out.stdout, /^Flow demo: passed/);
    assert.match(out.stdout, /1\. plan \(p\/base\): ok/);
    assert.match(out.stdout, /2\. implement \(p\/big\): ok.*\[task-2\]/);
    assert.match(out.stdout, /3\. verify \(p\/base\): ok.*`npm run verify` passed/);
    assert.match(out.stdout, /5\. apply \(p\/base\): ok/);
    assert.doesNotMatch(out.stdout, /apply task-2 or discard/);

    const [plan, build, review] = host.tasks();
    assert.deepEqual(plan?.args.slice(0, 5), ["--background", "--unattended", "--prompt-file", "-", "--agent"]);
    assert.ok(plan?.args.join(" ").includes("--agent plan --model p/base --title flow plan --max-cost 0.25 --max-steps 20"));
    assert.match(plan?.input ?? "", /Plan this task[\s\S]*Add a login form/);
    assert.ok(build?.args.join(" ").includes("--agent build --model p/big"));
    assert.ok(build?.args.join(" ").endsWith("--isolate --verify npm test --verify-retries 3 --max-cost 1.5 --timeout 600"));
    assert.match(build?.input ?? "", /Plan to follow:\n1\. edit a\.ts/);
    assert.ok(review?.args.join(" ").includes("--agent plan --model q/other"));
    assert.match(review?.input ?? "", /Review focus:\nLook at security\.[\s\S]*diff --git a\/a\.ts/);
    assert.deepEqual(host.verified, ["npm run verify @ /work/wt"]);
    assert.deepEqual(host.calls.at(-1), { subcommand: "apply", args: ["task-2", "--keep"], input: undefined });
  });

  it("stops at a review that blocks, skips the rest and tells how to apply or discard", async (t) => {
    const dir = useDirs(t);
    const host = makeHost({ tasks: [{}, {}, { text: "bug in a.ts:3\nVERDICT: FAIL" }] });
    const out = await runCommand(flow, ["run", flowFile(dir), "--json"], host);
    assert.equal(out.code, EXIT.FAILED);
    const report = JSON.parse(out.stdout) as { ok: boolean; steps: Array<{ step: string; status: string }>; applied: boolean };
    assert.equal(report.ok, false);
    assert.deepEqual(report.steps.map((step) => `${step.step}:${step.status}`), ["plan:passed", "implement:passed", "verify:passed", "review:failed", "apply:skipped"]);
    assert.equal(host.calls.some((call) => call.subcommand === "apply"), false);

    const text = await runCommand(flow, ["run", flowFile(dir)], makeHost({ tasks: [{}, {}, { text: "looks fine" }] }));
    assert.match(text.stdout, /4\. review \(q\/other\): FAILED.*the review gave no VERDICT line/);
    assert.match(text.stdout, /5\. apply \(p\/base\): skipped - an earlier step failed/);
    assert.match(text.stdout, /apply task-2 or discard task-2/);
  });

  it("does not run the verify command again when the build already passed it", async (t) => {
    const dir = useDirs(t);
    const host = makeHost({ tasks: [{}, {}, { text: "VERDICT: PASS" }] });
    const out = await runCommand(flow, ["run", flowFile(dir, FLOW.replace("    command: npm run verify\n", ""))], host);
    assert.match(out.stdout, /3\. verify.*`npm test` already passed in the build/);
    assert.deepEqual(host.verified, []);
  });

  it("fails the flow when the build, the verify command or the apply fails", async (t) => {
    const dir = useDirs(t);
    const build = await runCommand(flow, ["run", flowFile(dir)], makeHost({ tasks: [{}, { ok: false }] }));
    assert.match(build.stdout, /2\. implement \(p\/big\): FAILED.*the build job failed \(exit 1\)/);
    assert.match(build.stdout, /3\. verify.*skipped/);

    const verify = await runCommand(flow, ["run", flowFile(dir)], makeHost({ verifies: [verifyRun(false, "FAIL a.test.ts\nexpected 1")] }));
    assert.match(verify.stdout, /3\. verify.*FAILED.*`npm run verify` failed: expected 1/);

    const gone = await runCommand(flow, ["run", flowFile(dir)], makeHost({ change: null }));
    assert.match(gone.stdout, /3\. verify.*the build left no worktree to check/);

    const apply = await runCommand(flow, ["run", flowFile(dir)], makeHost({ tasks: [{}, {}, { text: "VERDICT: PASS" }], apply: result(EXIT.FAILED, "", "Nothing was applied: a.ts conflicts") }));
    assert.equal(apply.code, EXIT.FAILED);
    assert.match(apply.stdout, /5\. apply.*FAILED.*Nothing was applied: a\.ts conflicts/);

    const nothing = await runCommand(flow, ["run", flowFile(dir)], makeHost({ change: { ...CHANGE, patch: "" } }));
    assert.match(nothing.stdout, /3\. verify.*ok/);
    assert.match(nothing.stdout, /4\. review.*the build changed nothing to review/);
  });

  it("waits again while the job runs and fails a task that never finishes or never starts", async (t) => {
    const dir = useDirs(t);
    const file = flowFile(dir, "task: x\nsteps:\n  - step: implement\n");
    const slow = makeHost({ tasks: [{ running: 3 }] });
    assert.equal((await runCommand(flow, ["run", file], slow)).code, EXIT.OK);
    assert.equal(slow.calls.filter((call) => call.subcommand === "wait-and-result").length, 4);

    const never = makeHost({ tasks: [{ running: MAX_WAIT_ROUNDS + 5 }] });
    const stuck = await runCommand(flow, ["run", file], never);
    assert.match(stuck.stdout, new RegExp(`still runs after ${MAX_WAIT_ROUNDS} waits`));
    assert.equal(never.calls.filter((call) => call.subcommand === "wait-and-result").length, MAX_WAIT_ROUNDS);

    const noStart = await runCommand(flow, ["run", file], makeHost({ startFails: true }));
    assert.match(noStart.stdout, /The task did not start: no server/);
  });

  it("prints the plan for validate and --dry-run without running anything, and checks its arguments", async (t) => {
    const dir = useDirs(t);
    const host = makeHost({});
    const dry = await runCommand(flow, ["run", flowFile(dir), "--dry-run"], host);
    assert.equal(dry.code, EXIT.OK);
    assert.match(dry.stdout, /Flow demo: 5 steps[\s\S]*2\. implement \(model p\/big, --max-cost 1\.5 --timeout 600\)[\s\S]*3\. verify \(model p\/base, command npm run verify\)/);
    const json = await runCommand(flow, ["validate", flowFile(dir), "--json"], host);
    assert.equal((JSON.parse(json.stdout) as { steps: unknown[] }).steps.length, 5);
    assert.equal(host.calls.length, 0);

    assert.match((await runCommand(flow, [], host)).failure ?? "", /Usage: flow run\|validate/);
    assert.match((await runCommand(flow, ["run"], host)).failure ?? "", /Usage: flow/);
    assert.match((await runCommand(flow, ["run", `${dir}/missing.yml`], host)).failure ?? "", /Cannot read flow file/);
    assert.match((await runCommand(flow, ["run", flowFile(dir, "task: x\nsteps: []")], host)).failure ?? "", /Invalid flow file/);
  });
});

describe("tdd", () => {
  const VERIFY = ["--verify", "npm test"];
  const TEST_CHANGE: JobChange = { ...CHANGE, patch: "diff --git a/tests/a.test.ts b/tests/a.test.ts\n+x" };
  const tddHost = (script: Script) => makeHost({ change: TEST_CHANGE, ...script });

  it("needs the tests to fail first, then the code to pass them in the same session", async () => {
    const host = tddHost({ tasks: [{}, {}], verifies: [verifyRun(false, "1 failing: login()"), verifyRun(true)] });
    const out = await runCommand(tdd, [...VERIFY, "--test-model", "t/m", "--model", "c/m", "--max-cost", "1", "Add login"], host);
    assert.equal(out.code, EXIT.OK, out.failure ?? out.stderr);
    assert.match(out.stdout, /^TDD passed: tests failed first and pass now/);
    assert.match(out.stdout, /apply task-2 or discard task-2/);

    const [red, green] = host.tasks();
    assert.ok(red?.args.join(" ").includes("--agent build --model t/m --title tdd red --isolate --max-cost 1"));
    assert.match(red?.input ?? "", /red phase[\s\S]*Add login[\s\S]*Do not write any production code/);
    assert.ok(green?.args.join(" ").includes("--model c/m --title tdd green --resume-job task-1 --verify npm test --verify-retries 2 --max-cost 1"));
    assert.match(green?.input ?? "", /Green phase[\s\S]*1 failing: login\(\)/);
    assert.deepEqual(host.verified, ["npm test @ /work/wt", "npm test @ /work/wt"]);
  });

  it("applies with --apply and reports the result as JSON", async () => {
    const host = tddHost({ tasks: [{}, {}], verifies: [verifyRun(false), verifyRun(true)] });
    const out = await runCommand(tdd, [...VERIFY, "--apply", "--json", "--verify-retries", "4", "x"], host);
    assert.deepEqual(JSON.parse(out.stdout), { ok: true, phase: "done", jobId: "task-2", applied: true, message: "tests failed first and pass now; applied" });
    assert.ok(host.tasks()[1]?.args.includes("4"));

    const bad = tddHost({ tasks: [{}, {}], verifies: [verifyRun(false), verifyRun(true)], apply: result(EXIT.FAILED, "", "conflict in a.ts") });
    const refused = await runCommand(tdd, [...VERIFY, "--apply", "x"], bad);
    assert.equal(refused.code, EXIT.FAILED);
    assert.match(refused.stdout, /failed in the green phase: apply failed: conflict in a\.ts/);
  });

  it("fails in the red phase when the tests pass at once, are missing or the job fails", async () => {
    const passing = tddHost({ tasks: [{}], verifies: [verifyRun(true)] });
    const pass = await runCommand(tdd, [...VERIFY, "x"], passing);
    assert.equal(pass.code, EXIT.FAILED);
    assert.match(pass.stdout, /failed in the red phase: the tests pass before any code exists/);
    assert.equal(passing.tasks().length, 1, "no green phase");

    const none = await runCommand(tdd, [...VERIFY, "x"], tddHost({ tasks: [{}], change: null }));
    assert.match(none.stdout, /red phase: OpenCode wrote no tests/);
    const failedJob = await runCommand(tdd, [...VERIFY, "x"], tddHost({ tasks: [{ ok: false }] }));
    assert.match(failedJob.stdout, /red phase: the test-writing job failed \(exit 1\)/);
  });

  it("fails in the green phase when the code job fails or the tests still fail", async () => {
    const jobFails = await runCommand(tdd, [...VERIFY, "x"], tddHost({ tasks: [{}, { ok: false }], verifies: [verifyRun(false)] }));
    assert.match(jobFails.stdout, /green phase: the code job failed/);
    const stillFailing = await runCommand(tdd, [...VERIFY, "x"], tddHost({ tasks: [{}, {}], verifies: [verifyRun(false), verifyRun(false)] }));
    assert.equal(stillFailing.code, EXIT.FAILED);
    assert.match(stillFailing.stdout, /green phase: the tests still fail after the code/);
  });

  it("fails in the red phase when OpenCode changed production code", async () => {
    const stub: JobChange = { ...CHANGE, patch: "diff --git a/tests/a.test.ts b/tests/a.test.ts\n+x\ndiff --git a/src/a.ts b/src/a.ts\n+y" };
    const host = tddHost({ tasks: [{}], change: stub, verifies: [verifyRun(false)] });
    const out = await runCommand(tdd, [...VERIFY, "x"], host);
    assert.equal(out.code, EXIT.FAILED);
    assert.match(out.stdout, /red phase: the red phase changed files that are not tests: src\/a\.ts/);
    assert.equal(host.tasks().length, 1, "no green phase");
  });

  it("checks its arguments", async () => {
    const host = tddHost({});
    assert.match((await runCommand(tdd, ["x"], host)).failure ?? "", /tdd needs --verify/);
    assert.match((await runCommand(tdd, [...VERIFY], host)).failure ?? "", /No task text/);
    assert.match((await runCommand(tdd, [...VERIFY, "--verify-retries", "0", "x"], host)).failure ?? "", /--verify-retries must be a whole number/);
    assert.equal(host.calls.length, 0);
  });
});

describe("fanout-split", () => {
  const PLAN = (a: string, b: string): string =>
    `\`\`\`json\n${JSON.stringify({ tasks: [{ title: "A", prompt: "do a", files: [a] }, { prompt: "do b", files: [b] }] })}\n\`\`\``;

  it("asks the planner for disjoint file sets and starts one fanout over them", async () => {
    const host = makeHost({ tasks: [{ text: PLAN("src/a.ts", "src/b.ts") }], fanout: result(EXIT.OK, "## Job: fanout-9\n") });
    const out = await runCommand(fanoutSplit, ["--model", "c/m", "--planner-model", "p/m", "--verify", "npm test", "--apply", "--title", "Split", "--max-cost", "2", "Rework the parser"], host);
    assert.equal(out.code, EXIT.OK, out.failure ?? out.stderr);
    assert.match(out.stdout, /## Job: fanout-9/);

    const [planner] = host.tasks();
    assert.ok(planner?.args.join(" ").includes("--agent plan --model p/m"));
    assert.match(planner?.input ?? "", /Rework the parser[\s\S]*at most 6 tasks/);
    const fanout = host.calls.find((call) => call.subcommand === "fanout");
    assert.deepEqual(fanout?.args, ["--tasks-file", "-", "--title", "Split", "--verify", "npm test", "--apply", "--max-cost", "2"]);
    const tasks = JSON.parse(fanout?.input ?? "[]") as Array<{ title: string; prompt: string; model: string }>;
    assert.deepEqual(tasks.map((task) => [task.title, task.model]), [["A", "c/m"], ["Part 2", "c/m"]]);
    assert.match(tasks[0]?.prompt ?? "", /do a\n\nChange only these files: src\/a\.ts/);
  });

  it("sends a refused plan back to the planner once, then gives up", async () => {
    const retry = makeHost({ tasks: [{ text: PLAN("a.ts", "./a.ts") }, { text: PLAN("a.ts", "b.ts") }] });
    const out = await runCommand(fanoutSplit, ["--background", "goal"], retry);
    assert.equal(out.code, EXIT.OK);
    assert.match(retry.tasks()[1]?.input ?? "", /Your last plan was refused: These files are in more than one task: a\.ts/);
    assert.ok(retry.calls.find((call) => call.subcommand === "fanout")?.args.includes("--background"));

    const hopeless = makeHost({ tasks: [{ text: "no idea" }, { text: PLAN("x", "x") }] });
    const failed = await runCommand(fanoutSplit, ["goal"], hopeless);
    assert.match(failed.failure ?? "", /no usable split after 2 tries: These files are in more than one task: x/);
    assert.equal(hopeless.calls.some((call) => call.subcommand === "fanout"), false);

    const planner = await runCommand(fanoutSplit, ["goal"], makeHost({ tasks: [{ ok: false }] }));
    assert.match(planner.failure ?? "", /planner job task-1 failed/);
  });

  it("prints the split for --dry-run, passes the fanout exit code on and checks its arguments", async () => {
    const dry = makeHost({ tasks: [{ text: PLAN("a", "b") }] });
    const out = await runCommand(fanoutSplit, ["--dry-run", "--max-tasks", "2", "goal"], dry);
    assert.match(out.stdout, /Split into 2 tasks:\n1\. A: a\n2\. Part 2: b/);
    assert.equal(dry.calls.some((call) => call.subcommand === "fanout"), false);
    const json = await runCommand(fanoutSplit, ["--dry-run", "--json", "goal"], makeHost({ tasks: [{ text: PLAN("a", "b") }] }));
    assert.equal((JSON.parse(json.stdout) as { tasks: unknown[] }).tasks.length, 2);

    const conflict = await runCommand(fanoutSplit, ["goal"], makeHost({ tasks: [{ text: PLAN("a", "b") }], fanout: result(EXIT.FAILED, "", "2 of 2 tasks did not complete") }));
    assert.equal(conflict.code, EXIT.FAILED);
    assert.match(conflict.stderr, /did not complete/);
    const tooMany = await runCommand(fanoutSplit, ["--max-tasks", "1", "goal"], makeHost({ tasks: [{ text: PLAN("a", "b") }, { text: PLAN("a", "b") }] }));
    assert.match(tooMany.failure ?? "", /at most 1/);

    assert.match((await runCommand(fanoutSplit, [], makeHost({}))).failure ?? "", /No goal/);
    assert.match((await runCommand(fanoutSplit, ["--max-tasks", "x", "goal"], makeHost({}))).failure ?? "", /--max-tasks must be/);
  });
});
