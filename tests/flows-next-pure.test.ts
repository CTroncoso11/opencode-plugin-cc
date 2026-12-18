import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Effect, Exit } from "effect";
import { usageError } from "./support.ts";
import { parseYaml } from "../plugins/opencode/src/lib/yaml-lite.ts";
import { budgetFlags, checkFlow, parseFlow, type FlowFile } from "../plugins/opencode/src/core/domain/flow.ts";
import { lastLabel } from "../plugins/opencode/src/core/flow-task.ts";
import { fanoutTasks } from "../plugins/opencode/src/core/commands/fanout-split.ts";
import { describePlan } from "../plugins/opencode/src/core/commands/flow.ts";
import { describeRanking, judgeable } from "../plugins/opencode/src/core/commands/judge.ts";
import { DEFAULT_WEIGHTS, parseRubricScores, parseWeights, rankCandidates, type Candidate } from "../plugins/opencode/src/core/domain/judge.ts";
import { nonTestPaths } from "../plugins/opencode/src/core/domain/tdd.ts";
import { jsonBlock, normalizePath, overlappingFiles, parseSplitPlan } from "../plugins/opencode/src/core/domain/split.ts";
import { implementPrompt, reviewPrompt, scopedPrompt } from "../plugins/opencode/src/core/domain/flow-prompts.ts";
import type { ParallelEntry } from "../plugins/opencode/src/core/domain/parallel.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<Exit.Exit<A, E>> => Effect.runPromiseExit(effect);
const failureMessage = async <A>(effect: Effect.Effect<A, { readonly message: string }>): Promise<string> =>
  (await Effect.runPromise(Effect.flip(effect))).message;

describe("yaml-lite", () => {
  it("reads maps, lists, scalars, flow collections, comments and block scalars", () => {
    const parsed = parseYaml([
      "# a flow", "name: login # trailing", 'quoted: "a: b # not a comment"', "single: 'it''s'", "count: 3", "ratio: 0.5", "yes: true", "nothing: ~",
      "task: |", "  line one", "", "  line two", "folded: >-", "  one", "  two", "",
      "inline: { cost: 0.5, steps: 10 }", "tags: [a, 'b c', 3]", "steps:", "  - step: plan", "    model: a/b", "  - step: verify", "    command: npm run test:unit",
      "list:", "- x", "- y",
    ].join("\n"));
    assert.deepEqual(parsed, {
      name: "login", quoted: "a: b # not a comment", single: "it's", count: 3, ratio: 0.5, yes: true, nothing: null,
      task: "line one\n\nline two\n", folded: "one two",
      inline: { cost: 0.5, steps: 10 }, tags: ["a", "b c", 3],
      steps: [{ step: "plan", model: "a/b" }, { step: "verify", command: "npm run test:unit" }], list: ["x", "y"],
    });
  });

  it("reads nested lists and empty documents", () => {
    assert.deepEqual(parseYaml("a:\n  b:\n    - 1\n    -\n      c: 2\n"), { a: { b: [1, { c: 2 }] } });
    assert.equal(parseYaml("# only a comment\n\n"), null);
    assert.equal(parseYaml("just text"), "just text");
    assert.deepEqual(parseYaml("---\nk: v\r\nl: w\r\n"), { k: "v", l: "w" });
  });

  it("names the line of a syntax error", () => {
    assert.throws(() => parseYaml("a: 1\na: 2"), usageError(/line 2: duplicate key "a"/));
    assert.throws(() => parseYaml("a:\n\tb: 1"), usageError(/line 2: indent with spaces/));
    assert.throws(() => parseYaml('a: "open'), usageError(/line 1: unterminated string/));
    assert.throws(() => parseYaml("a: [1, 2"), usageError(/unterminated \[ list/));
    assert.throws(() => parseYaml("a: 1\n  - b"), usageError(/line 2/));
  });
});

const FLOW = [
  "name: demo", "task: Add a login form", "verify: npm test", "model: p/base", "steps:",
  "  - step: plan", "    budget: { cost: 0.25, steps: 20 }",
  "  - step: implement", "    model: p/big", "    retries: 3", "    budget: { cost: 1.5, timeout: 600, files: 12, lines: 400 }",
  "  - step: verify", "  - step: review", "    model: q/other", "    prompt: Look at security.", "  - step: apply", "    keep: true",
].join("\n");

describe("flow files", () => {
  it("parses steps with their own model and budget, and turns budgets into task flags", async () => {
    const flow = await Effect.runPromise(parseFlow(FLOW));
    assert.deepEqual(flow.steps.map((step) => step.step), ["plan", "implement", "verify", "review", "apply"]);
    assert.equal(flow.steps[1]?.model, "p/big");
    assert.deepEqual(budgetFlags(flow.steps[1]?.budget), ["--max-cost", "1.5", "--max-files", "12", "--max-lines", "400", "--timeout", "600"]);
    assert.deepEqual(budgetFlags(flow.steps[0]?.budget), ["--max-cost", "0.25", "--max-steps", "20"]);
    assert.deepEqual(budgetFlags(undefined), []);
    assert.match(describePlan(flow), /2\. implement \(model p\/big, --max-cost 1\.5/);
  });

  it("rejects unknown keys, bad values and bad step combinations", async () => {
    const bad = async (text: string, pattern: RegExp) => assert.match(await failureMessage(parseFlow(text)), pattern);
    await bad("task: x\nsteps:\n  - step: implement\n    colour: red", /colour/);
    await bad("task: x\nsteps: []", /Invalid flow file/);
    await bad("steps:\n  - step: plan", /task/);
    await bad("task: x\nsteps:\n  - step: build", /"steps"\]\[0\]\["step"\]/);
    await bad("task: x\nsteps:\n  - step: implement\n    budget: { cost: -1 }", /Invalid flow file/);
    await bad("task: x\nsteps:\n  - step: review\n  - step: implement", /cannot follow/);
    await bad("task: x\nsteps:\n  - step: plan\n  - step: plan", /cannot follow/);
    await bad("task: x\nsteps:\n  - step: plan\n  - step: apply", /needs an "implement"/);
    await bad("task: x\nsteps:\n  - step: implement\n  - step: verify", /needs a command/);
    await bad("task: x\nsteps:\n  - step: implement\n  - step: verify\n    command: t\n    budget: { cost: 1 }", /no budget/);
    await bad("task: x\nsteps:\n  - step: implement\n    command: ls", /only the "verify" step takes a command/);
    await bad("task: x\nsteps:\n  - step: plan\n    retries: 1", /only the "implement" step takes retries/);
    await bad("task: x\nsteps:\n  - step: implement\n    keep: true", /only the "apply" step takes keep/);
    await bad("task: [", /unterminated/);
  });

  it("checkFlow accepts a minimal build and a verify with the top-level command", () => {
    const minimal: FlowFile = { task: "t", steps: [{ step: "implement" }] };
    assert.equal(checkFlow(minimal), null);
    assert.equal(checkFlow({ task: "t", verify: "x", steps: [{ step: "implement" }, { step: "verify" }] }), null);
  });
});

describe("prompts and labels", () => {
  it("reads the last VERDICT line of an answer", () => {
    assert.equal(lastLabel("a\n**VERDICT: PASS**", "VERDICT"), "PASS");
    assert.equal(lastLabel("VERDICT: pass\nmore\n> Verdict : FAIL", "VERDICT"), "FAIL");
    assert.equal(lastLabel("no verdict here", "VERDICT"), null);
  });

  it("builds prompts with the plan, the review focus and a cut patch", () => {
    assert.match(implementPrompt("do x", "1. edit a", "be brief"), /Plan to follow:\n1\. edit a[\s\S]*Notes:\nbe brief[\s\S]*Do not commit/);
    assert.doesNotMatch(implementPrompt("do x", null, undefined), /Plan to follow|Notes/);
    const review = reviewPrompt("do x", " a.ts | 1 +", "p".repeat(50_000), "security");
    assert.match(review, /characters cut/);
    assert.match(review, /Review focus:\nsecurity/);
    assert.match(review, /VERDICT: PASS/);
    assert.match(scopedPrompt("edit", ["a.ts", "b.ts"]), /Change only these files: a\.ts, b\.ts/);
  });
});

describe("split plans", () => {
  const task = (files: string[]) => ({ prompt: "p", files });

  it("finds files two tasks both claim, including a folder and its contents", () => {
    assert.deepEqual(overlappingFiles([task(["a.ts"]), task(["b.ts"])]), []);
    assert.deepEqual(overlappingFiles([task(["src/a.ts", "x"]), task(["./src\\a.ts"].map(normalizePath))]), ["src/a.ts"]);
    assert.deepEqual(overlappingFiles([task(["src/"]), task(["src/deep/a.ts"])]), ["src/deep/a.ts"]);
    assert.deepEqual(overlappingFiles([task(["src/a.ts"]), task(["src/"])]), ["src/a.ts"]);
    assert.deepEqual(overlappingFiles([task(["a"]), task(["b"]), task(["a"])]), ["a"]);
    assert.deepEqual(overlappingFiles([task(["src"]), task(["src/a.ts"])]), ["src/a.ts"]);
    assert.deepEqual(overlappingFiles([task(["src"]), task(["srcs/a.ts"])]), []);
  });

  it("refuses paths outside the repository", async () => {
    for (const file of ["../a.ts", "src/../../a.ts", "/etc/a", "C:/a.ts"]) {
      assert.match(await failureMessage(parseSplitPlan(JSON.stringify({ tasks: [{ prompt: "x", files: [file] }] }), 4)), /outside the repository/);
    }
  });

  it("reads JSON from a fence or from the text around it", () => {
    assert.deepEqual(jsonBlock('Here:\n```json\n{"a":1}\n```\nbye'), { a: 1 });
    assert.deepEqual(jsonBlock('plan {"a":2} done'), { a: 2 });
    assert.equal(jsonBlock("no json"), undefined);
  });

  it("accepts a disjoint plan and says why it refuses another", async () => {
    const good = '```json\n{"tasks":[{"title":"A","prompt":"do a","files":["a.ts"]},{"prompt":"do b","files":["b.ts"]}]}\n```';
    const plan = await Effect.runPromise(parseSplitPlan(good, 4));
    assert.equal(plan.tasks.length, 2);
    assert.deepEqual(fanoutTasks(plan, "m/x").map((item) => item.title), ["A", "Part 2"]);
    assert.match(fanoutTasks(plan, undefined)[0]?.prompt ?? "", /Change only these files: a\.ts/);
    assert.match(await failureMessage(parseSplitPlan(good, 1)), /at most 1/);
    assert.match(await failureMessage(parseSplitPlan("sorry", 4)), /not \{"tasks"/);
    assert.match(await failureMessage(parseSplitPlan('{"tasks":[{"prompt":"x","files":[]}]}', 4)), /not \{/);
    assert.match(await failureMessage(parseSplitPlan('{"tasks":[{"prompt":"x","files":["a"]},{"prompt":"y","files":["a"]}]}', 4)), /more than one task: a/);
  });
});

const cand = (n: number, fields: Partial<Candidate> = {}): Candidate => ({ n, label: `m${n}`, testsPassed: null, lines: 10, rubric: null, ...fields });

describe("tdd red phase", () => {
  it("names the changed files that are not tests", () => {
    const patch = ["a/tests/x.test.ts", "a/src/x.ts", "a/src/y.spec.ts", "a/pkg/test_z.py"].map((file) => `diff --git ${file} b/${file.slice(2)}\n+x`).join("\n");
    assert.deepEqual(nonTestPaths(patch), ["src/x.ts"]);
  });
});

describe("judge scoring", () => {
  it("parses weights over the defaults and refuses bad ones", async () => {
    assert.deepEqual(await Effect.runPromise(parseWeights(undefined)), DEFAULT_WEIGHTS);
    assert.deepEqual(await Effect.runPromise(parseWeights("tests=1, size=0")), { tests: 1, size: 0, rubric: 3 });
    for (const text of ["tests", "tests=x", "speed=1", "tests=-1", "tests=", "tests=0,size=0,rubric=0"]) {
      assert.ok(Exit.isFailure(await run(parseWeights(text))), text);
    }
  });

  it("reads rubric scores and clamps them", () => {
    const scores = parseRubricScores('```json\n{"scores":[{"n":1,"score":12,"reason":"ok"},{"n":2,"score":-3}]}\n```');
    assert.deepEqual([...(scores ?? [])], [[1, { score: 10, reason: "ok" }], [2, { score: 0, reason: "" }]]);
    assert.equal(parseRubricScores("not json"), null);
    assert.equal(parseRubricScores('{"scores":[{"n":"1"}]}'), null);
  });

  it("ranks by tests first, then rubric and size", () => {
    const ranked = rankCandidates([
      cand(1, { testsPassed: false, lines: 2, rubric: 9 }),
      cand(2, { testsPassed: true, lines: 40, rubric: 6 }),
      cand(3, { testsPassed: true, lines: 10, rubric: 6 }),
    ], DEFAULT_WEIGHTS);
    assert.deepEqual(ranked.map((item) => item.n), [3, 2, 1]);
    assert.equal(ranked[0]?.scores.tests, 1);
    assert.ok((ranked[0]?.total ?? 0) <= 1);
    assert.match(describeRanking(ranked, DEFAULT_WEIGHTS), /1\. candidate 3 \(m3\)[\s\S]*tests FAIL[\s\S]*Weights: tests 5\.00, size 2\.00, rubric 3\.00/);
  });

  it("ranks a failing candidate below a passing one whatever its rubric", () => {
    const ranked = rankCandidates([
      cand(1, { testsPassed: false, lines: 1, rubric: 10 }),
      cand(2, { testsPassed: true, lines: 100, rubric: 0 }),
    ], DEFAULT_WEIGHTS);
    assert.deepEqual(ranked.map((item) => item.n), [2, 1]);
  });

  it("drops a criterion no candidate has a value for, and breaks ties by size then number", () => {
    const ranked = rankCandidates([cand(1, { lines: 30 }), cand(2, { lines: 10 }), cand(3, { lines: 10 })], DEFAULT_WEIGHTS);
    assert.deepEqual(ranked.map((item) => item.n), [2, 3, 1]);
    assert.deepEqual(Object.keys(ranked[0]?.scores ?? {}), ["size"]);
    const noSize = rankCandidates([cand(1, { rubric: 3 }), cand(2, { rubric: 8 })], { tests: 0, size: 0, rubric: 1 });
    assert.deepEqual(noSize.map((item) => item.n), [2, 1]);
    assert.equal(rankCandidates([cand(1)], { tests: 0, size: 0, rubric: 1 })[0]?.total, 0);
    assert.equal(rankCandidates([cand(1, { lines: 5 })], DEFAULT_WEIGHTS)[0]?.total, 1);
  });

  it("judges only completed candidates that changed files", () => {
    const entry = (n: number, fields: Partial<ParallelEntry>): ParallelEntry => ({
      n, jobId: `j${n}`, label: `m${n}`, title: "t", model: null, status: "completed", files: ["a"], insertions: 1, deletions: 0, costUSD: null, tokens: null,
      durationMs: null, verify: null, overlaps: [], applied: null, conflicts: [], discarded: false, error: null, worktree: null, ...fields,
    });
    const kept = judgeable([entry(1, {}), entry(2, { status: "failed" }), entry(3, { files: [] }), entry(4, { discarded: true })]);
    assert.deepEqual(kept.map((item) => item.n), [1]);
  });
});
