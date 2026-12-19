import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { gitRepo, worktreeCount, writeFiles } from "./flows-next-support.ts";
import { cleanupTmpDir, createTmpDir } from "./helpers.mjs";
import { pingPong, type PingPongInput } from "./ping-pong-support.ts";
import { cli, serveV2 } from "./v2-fixture.mjs";

async function setup(t: TestContext) {
  const prompts: string[] = [];
  const { baseUrl, calls } = await serveV2(t, {
    onPrompt: (text, { directory }) => {
      prompts.push(text);
      writeFiles(text, directory);
    },
  });
  const { env } = cli(t, baseUrl);
  const repo = await gitRepo(t);
  const scratchpad = createTmpDir("opencode-ping-pong");
  t.after(() => cleanupTmpDir(scratchpad));
  const sessions = () => calls.filter((call) => call.method === "POST" && call.path === "/api/session").length;
  const play = (input: Pick<PingPongInput, "plan" | "verify" | "rounds" | "review">) => pingPong({ repo, scratchpad, env, ...input });
  return { repo, prompts, sessions, play };
}

const wants = (file: string, text: string) => (worktree: string): string[] =>
  fs.readFileSync(path.join(worktree, file), "utf8").trim() === text ? [] : [`write ${file}=${text}`];

test("ping-pong sends the review findings to the same session and worktree until the review passes", async (t) => {
  const { repo, prompts, sessions, play } = await setup(t);
  const result = await play({ plan: "write out.txt=draft", verify: "test -f out.txt", rounds: 3, review: wants("out.txt", "final") });
  assert.equal(result.passed, true, result.findings.join("\n"));
  assert.equal(result.jobs.length, 2);
  assert.equal(sessions(), 1, "round 2 continues the session");
  assert.equal(await worktreeCount(repo), 2, "both rounds share one worktree");
  assert.ok(!prompts.at(-1)?.includes("write out.txt=draft"), "the fix prompt has the findings only");
  assert.equal(fs.existsSync(path.join(repo, "out.txt")), false, "nothing reaches the repository before apply");
  await result.finish("apply");
  assert.equal(fs.readFileSync(path.join(repo, "out.txt"), "utf8"), "final\n");
  assert.equal(await worktreeCount(repo), 1);
});

test("ping-pong counts a failed verify as a failed round and stops when a finding comes back", async (t) => {
  const { repo, play } = await setup(t);
  const result = await play({ plan: "write other.txt=1", verify: "test -f missing.txt", rounds: 6, review: () => [] });
  assert.equal(result.passed, false);
  assert.equal(result.jobs.length, 2, "the same finding twice ends the loop early");
  assert.deepEqual(result.findings, ["verify failed: test -f missing.txt"]);
  await result.finish("discard");
  assert.equal(await worktreeCount(repo), 1);
  assert.equal(fs.existsSync(path.join(repo, "other.txt")), false);
});

test("ping-pong never runs more rounds than the maximum", async (t) => {
  const { play } = await setup(t);
  let reviews = 0;
  const result = await play({ plan: "write out.txt=1", verify: "test -f out.txt", rounds: 3, review: () => [`finding ${++reviews}`] });
  assert.equal(result.passed, false);
  assert.equal(result.jobs.length, 3);
  assert.deepEqual(result.findings, ["finding 3"]);
});
