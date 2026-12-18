import "./server-env.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { Effect, Exit, Layer } from "effect";
import { TestClock, TestConsole } from "effect/testing";
import { approve } from "../../../plugins/opencode/src/core/commands/approve.ts";
import { bestOf, candidateRefs, distinctCandidates, isFollowUp, layer as bestOfLayer } from "../../../plugins/opencode/src/core/commands/best-of.ts";
import { fanout, layer as fanoutLayer, parseTasksFile, readTasks } from "../../../plugins/opencode/src/core/commands/fanout.ts";
import { layer as approveLayer } from "../../../plugins/opencode/src/core/approval.ts";
import { setCommandName } from "../../../plugins/opencode/src/lib/command-name.ts";
import { EXIT } from "../../../plugins/opencode/src/lib/errors.ts";
import { findJob, workspaceJobs } from "../../../plugins/opencode/src/lib/job-control.ts";
import { upsertJob } from "../../../plugins/opencode/src/lib/state.ts";
import { createJobRecord } from "../../../plugins/opencode/src/lib/tracked-jobs.ts";
import { field, usageError } from "../../support.ts";
import { child, entry, parentWith, serveFake, useRepo, useWorkspace } from "./helpers.ts";
import { exec, failureOf, flowsWorld, type Executed } from "./run.ts";


describe("fanout task files", () => {
  it("reads plain text blocks split by --- lines, with surrounding blanks and a leading BOM dropped", () => {
    assert.deepEqual(parseTasksFile("one\ntwo\n---\n\n three \n----\n\n"), [{ prompt: "one\ntwo" }, { prompt: "three" }]);
    assert.deepEqual(parseTasksFile("[ui] fix the button"), [{ prompt: "[ui] fix the button" }]);
  });

  it("reads JSON lists of strings and objects, and refuses everything else", () => {
    assert.deepEqual(parseTasksFile(JSON.stringify([" a ", { prompt: " b ", title: "T", model: "x/y", agent: "plan" }])), [
      { prompt: "a" }, { prompt: "b", title: "T", model: "x/y", agent: "plan" },
    ]);
    assert.throws(() => parseTasksFile("{\"prompt\": \"x\"}"), usageError(/must be a list of prompts/));
    assert.throws(() => parseTasksFile("[{}]"), usageError(/Task 1 in the tasks file needs a "prompt" string/));
    assert.throws(() => parseTasksFile("[1]", { json: true }), usageError(/needs a "prompt" string/));
    assert.throws(() => parseTasksFile("[{\"prompt\":\"x\",\"title\":5}]"), usageError(/Task 1: "title" must be a string/));
    assert.throws(() => parseTasksFile("[{\"prompt\":\"x\",\"model\":[]}]"), usageError(/"model" must be a string/));
    assert.throws(() => parseTasksFile("[{\"prompt\":"), usageError(/The tasks file is not valid JSON/));
    assert.throws(() => parseTasksFile("not json", { json: true }), usageError(/not valid JSON/));
    assert.deepEqual(parseTasksFile("[\"x\"]", { json: true }), [{ prompt: "x" }]);
  });

  it("collects tasks from --task, --prompt-file and --tasks-file, and enforces the limits", (t) => {
    const workspace = useWorkspace(t);
    const write = (name: string, text: string): string => {
      const file = path.join(workspace, name);
      fs.writeFileSync(file, text);
      return file;
    };
    const tasks = readTasks({ task: [" a "], "prompt-file": write("p.txt", "\uFEFFfrom file"), "tasks-file": write("t.json", "\uFEFF[\"x\", \"y\"]") });
    assert.deepEqual(tasks.map((task) => task.prompt), ["a", "from file", "x", "y"]);
    assert.deepEqual(readTasks({ "tasks-file": write("blocks.md", "one\n---\ntwo") }).map((task) => task.prompt), ["one", "two"]);

    assert.throws(() => readTasks({}), usageError(/No tasks\. Pass --task/));
    assert.throws(() => readTasks({ task: "a" }), usageError(/No tasks/));
    assert.throws(() => readTasks({ "tasks-file": path.join(workspace, "missing.json") }), usageError(/Cannot read tasks file .*missing\.json: ENOENT/));
    assert.throws(() => readTasks({ task: ["a", "  "] }), usageError(/Task 2 has no prompt/));
    assert.throws(() => readTasks({ "tasks-file": write("empty.json", "[\"\"]") }), usageError(/Task 1 has no prompt/));
    assert.throws(() => readTasks({ task: Array.from({ length: 17 }, (_, i) => `t${i}`) }), usageError(/At most 16 tasks per fanout; got 17/));
    assert.equal(readTasks({ task: Array.from({ length: 16 }, (_, i) => `t${i}`) }).length, 16);
  });
});

describe("fanout command errors", () => {
  const run = (...argv: string[]) => {
    setCommandName("fanout");
    return exec(fanout(argv), flowsWorld().layer);
  };
  const failure = async (...argv: string[]): Promise<string> => failureOf((await run(...argv)).exit)?.message ?? "";

  it("refuses an unknown action, no tasks, a bad concurrency and a bad --max-wait", async (t) => {
    const repo = await useRepo(t);
    assert.match(await failure("frob", "--cwd", repo), /Unknown action "frob"\. Pass tasks with --task/);
    assert.match(await failure("--cwd", repo), /No tasks/);
    for (const bad of ["0", "-1", "1.5", "many"]) {
      assert.match(await failure("--task", "x", "--concurrency", bad, "--cwd", repo), /--concurrency must be a whole number of 1 or more/, bad);
    }
    assert.match(await failure("--task", "x", "--max-wait", "0", "--cwd", repo), /--max-wait/);
    assert.match(await failure("--task", "x", "--isolate", "--cwd", repo), /already runs each task in its own git worktree/);
  });

  it("refuses a folder that is not a repository or a ref that is not a commit, and an unknown model", async (t) => {
    const plain = useWorkspace(t);
    assert.match(await failure("--task", "x", "--cwd", plain), /is not a git repository/);
    const repo = await useRepo(t);
    assert.match(await failure("--task", "x", "--base", "no-such-ref", "--cwd", repo), /"no-such-ref" is not a commit/);
    await serveFake(t);
    const exit = (await run("--task", "x", "--model", "vendor/not-a-model", "--cwd", repo)).exit;
    assert.ok(Exit.isFailure(exit));
    assert.deepEqual(workspaceJobs(repo), [], "no job is created for an unknown model");
  });

  it("refuses a task with a secret before any job exists, and an unknown --model for one task of a file", async (t) => {
    const repo = await useRepo(t);
    await serveFake(t);
    const secret = "sk-" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6";
    const message = await failure("--task", `use the key ${secret}`, "--cwd", repo);
    assert.match(message, /Task 1|secret/i);
    assert.deepEqual(workspaceJobs(repo), []);
    const file = path.join(repo, "tasks.json");
    fs.writeFileSync(file, JSON.stringify([{ prompt: "ok" }, { prompt: "bad", model: "vendor/not-a-model" }]));
    assert.ok(Exit.isFailure((await run("--tasks-file", file, "--cwd", repo)).exit));
    assert.deepEqual(workspaceJobs(repo), []);
  });
});

describe("best-of helpers", () => {
  it("tells a follow-up from a prompt", () => {
    assert.equal(isFollowUp([], {}), false);
    assert.equal(isFollowUp(["fix", "the", "bug"], {}), false);
    assert.equal(isFollowUp(["pick", "best-of-1", "2"], {}), true);
    assert.equal(isFollowUp(["diff", "best-of-1"], { "prompt-file": "p.md" }), false);
    assert.equal(isFollowUp(["pick", "best-of-1", "2,3"], { models: ["a,b"] }), true);
    assert.equal(isFollowUp(["pick", "the", "best", "option"], { models: ["a,b"] }), false);
    assert.equal(isFollowUp(["pick"], { models: ["a,b"] }), false);
    assert.equal(isFollowUp(["discard", "a b"], { models: ["a,b"] }), false);
  });

  it("takes two to five different models from repeated and comma-separated values", () => {
    assert.deepEqual(candidateRefs(["a/b,c/d", " e/f ", "a/b"]), ["a/b", "c/d", "e/f"]);
    assert.deepEqual(candidateRefs(["a/b", "c/d", ",,"]), ["a/b", "c/d"]);
    for (const bad of [undefined, [], ["a/b"], ["a/b", "a/b"], ["a", "b", "c", "d", "e", "f"]]) {
      assert.throws(() => candidateRefs(bad), usageError(/best-of needs 2 to 5 different models/));
    }
    assert.equal(candidateRefs(["a", "b", "c", "d", "e"]).length, 5);
  });

  it("refuses two candidates that resolve to the same model, and counts the agent default as one", () => {
    const spec = (label: string, model: string | null) => ({ label, request: { model } });
    assert.equal(distinctCandidates([spec("a", "x/y"), spec("b", "x/z")]).length, 2);
    assert.throws(() => distinctCandidates([spec("cheap", "x/y"), spec("x/y", "x/y")]), usageError(/"cheap" and "x\/y" are the same model \(x\/y\)/));
    assert.throws(() => distinctCandidates([spec("a", null), spec("b", null)]), usageError(/same model \(agent default\)/));
  });
});

describe("best-of command", () => {
  const run = (...argv: string[]) => {
    setCommandName("best-of");
    return exec(bestOf(argv), Layer.mergeAll(bestOfLayer, flowsWorld().layer));
  };
  const failure = async (...argv: string[]): Promise<string> => failureOf((await run(...argv)).exit)?.message ?? "";

  it("refuses a missing prompt, a bad model list and a folder that is not a repository", async (t) => {
    const repo = await useRepo(t);
    assert.match(await failure("--models", "a/b,c/d", "--cwd", repo), /No task text/);
    assert.match(await failure("--models", "a/b", "do it", "--cwd", repo), /best-of needs 2 to 5 different models/);
    const plain = useWorkspace(t);
    assert.match(await failure("--models", "a/b,c/d", "do it", "--cwd", plain), /is not a git repository/);
    assert.match(await failure("--models", "a/b,c/d", "do it", "--base", "nope", "--cwd", repo), /"nope" is not a commit/);
    assert.match(await failure("--models", "a/b,c/d", "--max-wait", "x", "do it", "--cwd", repo), /--max-wait/);
  });

  it("refuses unknown models after checking the server", async (t) => {
    const repo = await useRepo(t);
    await serveFake(t);
    assert.ok(Exit.isFailure((await run("--models", "vendor/nope,vendor/requested", "do it", "--cwd", repo)).exit));
    assert.deepEqual(workspaceJobs(repo), []);
  });
});

describe("best-of pick, discard and diff", () => {
  const follow = (layerBehavior: Parameters<typeof flowsWorld>[0], ...argv: string[]) => {
    setCommandName("best-of");
    const world = flowsWorld(layerBehavior);
    return { world, result: exec(bestOf(argv), Layer.mergeAll(bestOfLayer, world.layer)) };
  };
  const failureMessage = async (executed: Promise<Executed<number>>): Promise<string> => failureOf((await executed).exit)?.message ?? "";

  it("asks for exactly one candidate that completed and still has a worktree", async (t) => {
    const workspace = useWorkspace(t);
    const ok = child(t, workspace, 1);
    const failed = child(t, workspace, 2, { status: "failed" }, "failed");
    const gone = entry({ n: 3, jobId: "task-gone", status: "completed", files: ["a"] });
    const parent = parentWith(workspace, "best-of", [ok, failed, gone]);
    const pick = (...words: string[]) => follow({}, "pick", parent.id, ...words, "--cwd", workspace).result;
    assert.match(await failureMessage(pick()), /Pick one candidate: best-of pick best-of-\S+ <n>/);
    assert.match(await failureMessage(pick("1", "2")), /Pick one candidate/);
    assert.match(await failureMessage(pick("9")), /No entry 9/);
    assert.match(await failureMessage(pick("2")), /Candidate 2 did not complete \(failed\)/);
    assert.match(await failureMessage(pick("3")), /Candidate 3 has no worktree any more/);
  });

  it("applies the chosen candidate, marks it picked and removes every worktree", async (t) => {
    const workspace = useWorkspace(t);
    const first = child(t, workspace, 1);
    const second = child(t, workspace, 2);
    const parent = parentWith(workspace, "best-of", [first, second]);
    const { world, result } = follow({}, "pick", parent.id, "2", "--cwd", workspace);
    const executed = await result;
    assert.ok(Exit.isSuccess(executed.exit));
    assert.equal(executed.exit.value, EXIT.OK);
    assert.deepEqual(world.calls.applied, [second.worktree?.path]);
    assert.deepEqual([...world.calls.discarded].sort(), [first.worktree?.path, second.worktree?.path].sort());
    assert.match(executed.stdout.join("\n"), /Applied candidate 2[\s\S]*The other candidates' worktrees were removed\./);
    const children = field(findJob(workspace, parent.id), "parallel", "children");
    assert.ok(Array.isArray(children));
    assert.equal(field(children[1], "picked"), true);
    assert.equal(field(children[1], "applied"), true);
    assert.equal(field(children[0], "discarded"), true);
  });

  it("keeps every worktree when the chosen candidate conflicts, and exits with 1", async (t) => {
    const workspace = useWorkspace(t);
    const first = child(t, workspace, 1);
    const second = child(t, workspace, 2);
    const parent = parentWith(workspace, "best-of", [first, second]);
    const { world, result } = follow({ conflicts: { [first.worktree?.path ?? ""]: ["a.txt"] } }, "pick", parent.id, "1", "--cwd", workspace);
    const executed = await result;
    assert.ok(Exit.isSuccess(executed.exit));
    assert.equal(executed.exit.value, EXIT.FAILED);
    assert.deepEqual(world.calls.discarded, []);
    assert.match(executed.stdout.join("\n"), /Conflict in candidate 1 .*a\.txt/);
    assert.doesNotMatch(executed.stdout.join("\n"), /worktrees were removed/);
  });

  it("says when the chosen candidate changed no files", async (t) => {
    const workspace = useWorkspace(t);
    const first = child(t, workspace, 1, { files: [] });
    const parent = parentWith(workspace, "best-of", [first]);
    const { result } = follow({ diff: { files: [], stat: "" } }, "pick", parent.id, "1", "--cwd", workspace);
    const text = (await result).stdout.join("\n");
    assert.match(text, /Candidate 1 changed no files; nothing to apply\./);
    assert.match(text, /The other candidates' worktrees were removed\./);
  });

  it("discards and shows diffs through the shared follow-up", async (t) => {
    const workspace = useWorkspace(t);
    const first = child(t, workspace, 1);
    const parent = parentWith(workspace, "best-of", [first]);
    const diff = await follow({}, "diff", parent.id, "--cwd", workspace).result;
    assert.match(diff.stdout.join("\n"), /# 1\. t1/);
    const discarded = await follow({}, "discard", parent.id, "--cwd", workspace).result;
    assert.deepEqual(discarded.stdout, ["Discarded candidate 1."]);
    assert.match(await failureMessage(follow({}, "diff", "task-nope", "--cwd", workspace).result), /No job|matches|not found/i);
  });

  it("says when no worktree is left to diff, and refuses an applied entry whose folder is gone", async (t) => {
    const workspace = useWorkspace(t);
    const gone = child(t, workspace, 1);
    const applied = child(t, workspace, 2, { applied: true });
    for (const folder of [gone, applied]) fs.rmSync(folder.worktree?.path ?? "", { recursive: true, force: true });
    const parent = parentWith(workspace, "best-of", [gone, applied]);
    const diff = (n: string) => follow({}, "diff", parent.id, n, "--cwd", workspace).result;
    assert.deepEqual((await diff("1")).stdout, ["No entry has a worktree any more."]);
    assert.equal(
      await failureMessage(diff("2")),
      `Entry 2 (${applied.jobId}) has no worktree any more; it was applied.`,
    );
  });
});

describe("approve command", () => {
  const run = (...argv: string[]) => {
    setCommandName("approve");
    return Effect.runPromise(Effect.gen(function* () {
      const exit = yield* Effect.exit(approve(argv));
      return { exit, stdout: (yield* TestConsole.logLines).map(String) };
    }).pipe(Effect.provide(Layer.mergeAll(approveLayer, TestConsole.layer, TestClock.layer()))));
  };

  it("needs the id of a plan, and refuses a bad --max-wait or --verify-retries", async (t) => {
    const workspace = useWorkspace(t);
    assert.match(failureOf((await run("--cwd", workspace)).exit)?.message ?? "", /approve needs the ID of a --plan-first task/);
    assert.match(failureOf((await run("--max-wait", "5", "--cwd", workspace, "task-x")).exit)?.message ?? "", /--max-wait needs --wait/);
    assert.match(failureOf((await run("--verify-retries", "99", "--cwd", workspace, "task-x")).exit)?.message ?? "", /from 0 to 10/);
    assert.match(failureOf((await run("--wait", "--background", "--cwd", workspace, "task-x")).exit)?.message ?? "", /Use only one of --background and --wait/);
  });

  it("refuses jobs that are not finished plans, naming why", async (t) => {
    const workspace = useWorkspace(t);
    const running = createJobRecord(workspace, "task", { status: "running", planApproval: { status: "planning", approvedBy: null }, opencodeSessionId: "ses_fixture" });
    const message = failureOf((await run("--cwd", workspace, running.id)).exit)?.message ?? "";
    assert.match(message, /is still running; wait for its plan before approving it/);
    upsertJob(workspace, { id: running.id, status: "completed", planApproval: { status: "approved", approvedBy: "task-b" } });
    createJobRecord(workspace, "task", { status: "running", id: "task-b" });
    assert.match(failureOf((await run("--cwd", workspace, running.id)).exit)?.message ?? "", /already approved/);
  });
});

