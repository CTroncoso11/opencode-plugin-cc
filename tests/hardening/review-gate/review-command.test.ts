import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { Effect } from "effect";
import { field, storedJobs } from "../../support.ts";
import { OpenCodeError } from "../../../plugins/opencode/src/core/errors.ts";
import { appendAudit } from "../../../plugins/opencode/src/lib/audit.ts";
import { GLOBAL_SCOPE, setConfigValue } from "../../../plugins/opencode/src/lib/config.ts";
import { stateRoot } from "../../../plugins/opencode/src/lib/state.ts";
import { git } from "./support.ts";
import { exitCodeOf, failureTag, finalAnswer, reviewSetup, runReview } from "./review-world.ts";

const edit = (repo: string, content = "export const one = 2;\n"): void => fs.writeFileSync(path.join(repo, "app.js"), content);

describe("review argument errors", () => {
  const cases: ReadonlyArray<readonly [string, ReadonlyArray<string>, RegExp]> = [
    ["free text", ["fix", "it"], /review takes no free text/],
    ["unknown scope", ["--scope", "nope"], /Unsupported review scope "nope"/],
    ["base with another scope", ["--base", "main", "--scope", "staged"], /--base reviews a branch diff; it cannot be combined with --scope staged/],
    ["blank focus", ["--focus", "   "], /--focus needs text/],
  ];
  for (const [name, args, message] of cases) {
    it(`rejects ${name} with a usage error before any job exists`, async (t) => {
      const { repo, layer, recorder } = await reviewSetup(t);
      const { value } = await runReview(["--cwd", repo, ...args], layer);
      assert.equal(failureTag(value), "UsageError");
      assert.match(JSON.stringify(value).replace(/\\"/g, "\""), message);
      assert.deepEqual(storedJobs(repo), []);
      assert.deepEqual(recorder.sessions, []);
    });
  }

  it("accepts --base with --scope branch", async (t) => {
    const { repo, layer, recorder } = await reviewSetup(t, { command: () => Effect.die("unused") });
    const { value } = await runReview(["--cwd", repo, "--base", "main", "--scope", "branch"], layer);
    assert.notEqual(failureTag(value), "UsageError");
    assert.deepEqual(recorder.sessions, [], "HEAD equals main, so there is nothing to review");
  });

  it("rejects an unknown --base before creating a job", async (t) => {
    const { repo, layer } = await reviewSetup(t);
    const { value } = await runReview(["--cwd", repo, "--base", "no-such-ref"], layer);
    assert.notEqual(failureTag(value), null);
    assert.deepEqual(storedJobs(repo), []);
  });
});

describe("review targets and prompts", () => {
  it("sends the built-in /review with the base for a branch diff", async (t) => {
    const answer = await finalAnswer(t, { text: "Branch findings" });
    const { repo, layer, recorder } = await reviewSetup(t, { command: () => Effect.succeed(answer) });
    await git(repo, "checkout", "-q", "-b", "topic");
    fs.writeFileSync(path.join(repo, "b.js"), "b\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-q", "-m", "b");
    const { value } = await runReview(["--cwd", repo, "--base", "main"], layer);
    assert.equal(exitCodeOf(value), 0);
    assert.deepEqual(recorder.commands.map((call) => call.name), ["review"]);
    assert.match(recorder.commands[0]?.text ?? "", /^main\nEnd your answer.*`verdict`/s);
    assert.equal(field(storedJobs(repo)[0], "review", "target"), "branch diff against main");
  });

  it("sends the companion prompt for a focus, and for staged changes", async (t) => {
    const answer = await finalAnswer(t);
    const { repo, layer, recorder } = await reviewSetup(t, { prompt: () => Effect.succeed(answer) });
    edit(repo);
    await git(repo, "add", "app.js");
    assert.equal(exitCodeOf((await runReview(["--cwd", repo, "--focus", " security ", "--no-cache"], layer)).value), 0);
    assert.equal(exitCodeOf((await runReview(["--cwd", repo, "--scope", "staged", "--no-cache"], layer)).value), 0);
    assert.equal(recorder.commands.length, 0);
    assert.match(recorder.prompts[0]?.text ?? "", /Focus the review on: security/);
    assert.match(recorder.prompts[1]?.text ?? "", /git diff --cached/);
    assert.equal(field(storedJobs(repo)[0], "review", "focus"), "security");
  });

  it("records the fallback note of a review without a usable base", async (t) => {
    const { repo, layer, recorder } = await reviewSetup(t);
    const { value } = await runReview(["--cwd", repo, "--scope", "branch"], layer);
    assert.equal(exitCodeOf(value), 0);
    assert.deepEqual(recorder.sessions, []);
    const [job] = storedJobs(repo);
    assert.equal(field(job, "review", "empty"), true);
    assert.match(String(field(job, "review", "note")), /Fell back to working tree changes/);
  });

  it("a staged review of an unstaged change has nothing to review", async (t) => {
    const { repo, layer, recorder } = await reviewSetup(t);
    edit(repo);
    const { value } = await runReview(["--cwd", repo, "--scope", "staged"], layer);
    assert.equal(exitCodeOf(value), 0);
    assert.deepEqual(recorder.sessions, []);
    assert.equal(field(storedJobs(repo)[0], "review", "empty"), true);
  });
});

describe("review cache", () => {
  it("reuses a review of the same changes and stamps the hit with the TestClock time", async (t) => {
    const answer = await finalAnswer(t, { text: "Cached findings" });
    const { repo, layer, recorder } = await reviewSetup(t, { command: () => Effect.succeed(answer) });
    edit(repo);
    assert.equal(exitCodeOf((await runReview(["--cwd", repo], layer)).value), 0);
    const second = await runReview(["--cwd", repo], layer);
    assert.equal(exitCodeOf(second.value), 0);
    assert.equal(recorder.commands.length, 1, "the second review sends nothing");
    const [first, hit] = storedJobs(repo);
    assert.deepEqual(field(hit, "review", "cache"), { hit: true, sourceJobId: first?.id, createdAt: "1970-01-01T00:00:00.000Z", savedUSD: field(hit, "review", "cache", "savedUSD") });
    assert.equal(hit?.["status"], "completed");
    assert.equal(field(hit, "model"), field(first, "model"));
  });

  it("bypasses the cache with --no-cache and records it", async (t) => {
    const answer = await finalAnswer(t);
    const { repo, layer, recorder } = await reviewSetup(t, { command: () => Effect.succeed(answer) });
    edit(repo);
    await runReview(["--cwd", repo], layer);
    await runReview(["--cwd", repo, "--no-cache"], layer);
    assert.equal(recorder.commands.length, 2);
    assert.deepEqual(field(storedJobs(repo)[1], "review", "cache"), { hit: false, bypassed: true });
  });

  it("does not hit when the changes, focus or adversarial setting differ", async (t) => {
    const answer = await finalAnswer(t);
    const { repo, layer, recorder } = await reviewSetup(t, { command: () => Effect.succeed(answer), prompt: () => Effect.succeed(answer) });
    edit(repo);
    await runReview(["--cwd", repo], layer);
    await runReview(["--cwd", repo, "--focus", "x"], layer);
    edit(repo, "export const one = 3;\n");
    await runReview(["--cwd", repo], layer);
    assert.equal(recorder.commands.length + recorder.prompts.length, 3);
  });

  it("finishes the review and reports that it was not cached when the cache folder is blocked", async (t) => {
    const answer = await finalAnswer(t);
    const { repo, layer } = await reviewSetup(t, { command: () => Effect.succeed(answer) });
    edit(repo);
    fs.mkdirSync(stateRoot(repo), { recursive: true });
    fs.writeFileSync(path.join(stateRoot(repo), "review-cache"), "a file where the folder should be");
    const { value } = await runReview(["--cwd", repo], layer);
    assert.equal(exitCodeOf(value), 0);
    const log = fs.readdirSync(path.join(stateRoot(repo), "jobs")).filter((name) => name.endsWith(".log"))
      .map((name) => fs.readFileSync(path.join(stateRoot(repo), "jobs", name), "utf8")).join("\n");
    assert.match(log, /The review was not cached: /);
  });
});

describe("review failures", () => {
  it("stops on the daily budget before creating a session, and stores the reason", async (t) => {
    const { repo, layer, recorder } = await reviewSetup(t, { command: () => Effect.die("unused") });
    edit(repo);
    setConfigValue(GLOBAL_SCOPE, "budgets.dailyUSD", 1);
    appendAudit(repo, { usage: { costUSD: 3 }, completedAt: new Date().toISOString() });
    const { value } = await runReview(["--cwd", repo], layer);
    assert.equal(exitCodeOf(value), 6);
    assert.deepEqual(recorder.sessions, []);
    const [job] = storedJobs(repo);
    assert.equal(job?.["status"], "failed");
    assert.match(String(job?.["stopReason"]), /budget: today's spend \$3\.00 already reached the daily budget of \$1\.00/);
  });

  it("fails the job with the server's error when the review command fails, and audits it", async (t) => {
    const { repo, layer, recorder } = await reviewSetup(t, { command: () => Effect.fail(new OpenCodeError({ message: "rate limited" })) });
    edit(repo);
    const { value } = await runReview(["--cwd", repo], layer);
    assert.equal(exitCodeOf(value), 1);
    const [job] = storedJobs(repo);
    assert.equal(job?.["status"], "failed");
    assert.match(String(job?.["errorMessage"]), /rate limited/);
    assert.deepEqual(recorder.audited, [job?.id]);
  });

  it("does not cache a review whose adversarial challenge failed", async (t) => {
    const answer = await finalAnswer(t);
    const { repo, layer, recorder } = await reviewSetup(t, {
      command: () => Effect.succeed(answer), prompt: () => Effect.fail(new OpenCodeError({ message: "challenge down" })),
    });
    edit(repo);
    assert.equal(exitCodeOf((await runReview(["--cwd", repo, "--adversarial"], layer)).value), 0);
    assert.equal(exitCodeOf((await runReview(["--cwd", repo, "--adversarial"], layer)).value), 0);
    assert.equal(recorder.commands.length, 2, "the second review runs again");
    const [job] = storedJobs(repo);
    assert.equal(field(job, "review", "adversarial", "error"), "challenge down");
  });

  it("caches a review with a successful challenge, apart from the same review without one", async (t) => {
    const answer = await finalAnswer(t);
    const { repo, layer, recorder } = await reviewSetup(t, { command: () => Effect.succeed(answer), prompt: () => Effect.succeed(answer) });
    edit(repo);
    await runReview(["--cwd", repo, "--adversarial"], layer);
    await runReview(["--cwd", repo, "--adversarial"], layer);
    assert.equal(recorder.commands.length, 1, "the adversarial review is reused");
    await runReview(["--cwd", repo], layer);
    assert.equal(recorder.commands.length, 2, "a review without a challenge is another entry");
    const [job] = storedJobs(repo);
    assert.equal(field(job, "review", "adversarial", "source"), "same model as the review");
    assert.equal(field(job, "review", "adversarial", "sessionId"), "session-2", "the challenge has its own session");
  });
});

describe("review concurrency", () => {
  it("two reviews of the same tree at once both finish and keep separate job records", async (t) => {
    const answer = await finalAnswer(t);
    const { repo, layer } = await reviewSetup(t, { command: () => Effect.succeed(answer) });
    edit(repo);
    const both = await Promise.all([
      runReview(["--cwd", repo, "--no-cache"], layer),
      runReview(["--cwd", repo, "--no-cache"], layer),
    ]);
    assert.deepEqual(both.map(({ value: exit }) => exitCodeOf(exit)), [0, 0]);
    const jobs = storedJobs(repo);
    assert.equal(jobs.length, 2);
    assert.equal(new Set(jobs.map((job) => job.id)).size, 2);
    assert.ok(jobs.every((job) => job["status"] === "completed"));
  });
});
