import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { gitRepo, worktreeCount, writeFiles } from "./flows-next-support.ts";
import { cleanupTmpDir, createTmpDir } from "./helpers.mjs";
import { cli, serveV2 } from "./v2-fixture.mjs";

const builds = (text: string, directory: string | undefined): void => {
  if (text.includes("Do not commit.")) writeFiles(text, directory);
};

test("flow run builds in a worktree, verifies, reviews and applies", async (t) => {
  const { baseUrl } = await serveV2(t, { text: "All good.\nVERDICT: PASS", onPrompt: (text, { directory }) => builds(text, directory) });
  const run = cli(t, baseUrl);
  const repo = await gitRepo(t);
  const dir = createTmpDir("opencode-flow-file");
  t.after(() => cleanupTmpDir(dir));
  const file = path.join(dir, "flow.yml");
  fs.writeFileSync(file, [
    "name: e2e", "task: |", "  write made.txt=1", "verify: test -f made.txt", "steps:", "  - step: implement",
    "  - step: verify", "  - step: review", "  - step: apply",
  ].join("\n"));

  const result = await run("flow", "run", file, "--cwd", repo);
  assert.equal(result.exitCode, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Flow e2e: passed/);
  assert.match(result.stdout, /3\. review: ok.*review passed/);
  assert.equal(fs.readFileSync(path.join(repo, "made.txt"), "utf8"), "1\n");
  assert.equal(await worktreeCount(repo), 1, "the build worktree is gone after the apply");
});

test("tdd needs the tests to fail first and the code to pass them", async (t) => {
  const { baseUrl } = await serveV2(t, {
    onPrompt: (text, { directory }) => {
      if (!text.includes("Do not commit.")) return;
      writeFiles(text, directory, (file) => !text.includes("red phase") || file.startsWith("test"));
    },
  });
  const run = cli(t, baseUrl);
  const repo = await gitRepo(t);
  const goal = path.join(createTmpDir("opencode-tdd"), "goal.md");
  t.after(() => cleanupTmpDir(path.dirname(goal)));
  fs.writeFileSync(goal, "write test_a.txt=1\nwrite impl.txt=2\n");

  const result = await run("tdd", "--cwd", repo, "--verify", "test -f impl.txt", "--prompt-file", goal, "--apply");
  assert.equal(result.exitCode, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /TDD passed: tests failed first and pass now; applied/);
  assert.ok(fs.existsSync(path.join(repo, "test_a.txt")) && fs.existsSync(path.join(repo, "impl.txt")));
});

test("fanout-split splits a goal into disjoint file sets and applies the parts", async (t) => {
  const plan = JSON.stringify({ tasks: [
    { title: "A", prompt: "write a.txt=1", files: ["a.txt"] },
    { title: "B", prompt: "write b.txt=2", files: ["b.txt"] },
  ] });
  const { baseUrl } = await serveV2(t, {
    text: plan,
    onPrompt: (text, { directory }) => {
      if (text.includes("Change only these files")) writeFiles(text, directory);
    },
  });
  const run = cli(t, baseUrl);
  const repo = await gitRepo(t);

  const result = await run("fanout-split", "--cwd", repo, "--apply", "split the work");
  assert.equal(result.exitCode, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /2 of 2 tasks completed/);
  assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "1\n");
  assert.equal(fs.readFileSync(path.join(repo, "b.txt"), "utf8"), "2\n");
});

test("judge ranks best-of candidates and applies the best one", async (t) => {
  const { baseUrl } = await serveV2(t, {
    text: JSON.stringify({ scores: [{ n: 1, score: 2, reason: "weak" }, { n: 2, score: 9, reason: "clean" }] }),
    onPrompt: (text, { directory }) => {
      if (!text.startsWith("Score the candidate")) writeFiles(text, directory);
    },
  });
  const run = cli(t, baseUrl);
  const repo = await gitRepo(t);
  const best = await run("best-of", "--cwd", repo, "--models", "vendor/requested,cfg/agent-model", "--verify", "exit 0", "write answer.txt=42");
  assert.equal(best.exitCode, 0, best.stderr);
  const id = /## Job: (best-of-\S+)/.exec(best.stdout)?.[1] ?? "";

  const ranked = await run("judge", id, "--cwd", repo, "--json");
  assert.equal(ranked.exitCode, 0, ranked.stdout + ranked.stderr);
  const parsed = JSON.parse(ranked.stdout) as { winner: number; ranking: Array<{ n: number; testsPassed: boolean; rubric: number }> };
  assert.equal(parsed.winner, 2);
  assert.deepEqual(parsed.ranking.map((item) => [item.n, item.testsPassed, item.rubric]), [[2, true, 9], [1, true, 2]]);

  const picked = await run("judge", id, "--cwd", repo, "--pick", "--weights", "tests=1,size=1,rubric=0");
  assert.equal(picked.exitCode, 0, picked.stdout + picked.stderr);
  assert.match(picked.stdout, /1\. candidate 1 \(.*\): 1\.00\s+tests pass, 1 lines changed, rubric -/);
  assert.match(picked.stdout, /Applied candidate 1; the other worktrees were removed/);
  assert.equal(fs.readFileSync(path.join(repo, "answer.txt"), "utf8"), "42\n");
  assert.equal(await worktreeCount(repo), 1);

  assert.equal((await run("judge", "--cwd", repo)).exitCode, 3);
});
