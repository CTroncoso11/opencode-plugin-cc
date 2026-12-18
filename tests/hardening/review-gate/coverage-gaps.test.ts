import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { Effect } from "effect";
import { field, storedJobs } from "../../support.ts";
import { OpenCodeError } from "../../../plugins/opencode/src/core/errors.ts";
import { ReviewGate, ReviewGateLive } from "../../../plugins/opencode/src/core/services/ReviewGate.ts";
import { GLOBAL_SCOPE, setConfigValue } from "../../../plugins/opencode/src/lib/config.ts";
import { crossReviewMessage } from "../../../plugins/opencode/src/lib/cross-review.ts";
import { targetHasChanges } from "../../../plugins/opencode/src/lib/review.ts";
import { listReportSections, type ReportJob } from "../../../plugins/opencode/src/lib/render.ts";
import "../../../plugins/opencode/src/lib/report-sections/review.ts";
import { loadState } from "../../../plugins/opencode/src/lib/state.ts";
import { exitCodeOf, finalAnswer, reviewSetup, runReview } from "./review-world.ts";
import { commitFile, gitRepo, withDataDir } from "./support.ts";

const resetThroughService = (workspace: string) =>
  Effect.runPromise(Effect.flatMap(ReviewGate, (gate) => gate.resetBaseline(workspace)).pipe(Effect.provide(ReviewGateLive)));

describe("ReviewGate service", () => {
  it("stores the clean tree as the baseline", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    await resetThroughService(repo);
    assert.ok(loadState(repo)["gateLast"], "a baseline is stored");
  });

  it("stores no baseline for a dirty tree and clears the old one", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    await resetThroughService(repo);
    fs.writeFileSync(path.join(repo, "app.js"), "export const one = 2;\n");
    await resetThroughService(repo);
    assert.equal(loadState(repo)["gateLast"], undefined);
  });
});

describe("review without content in the answers", () => {
  it("renders an empty review and an empty challenge when the answers have no content", async (t) => {
    const answer = await finalAnswer(t);
    const { content: _content, model: _model, ...bare } = answer as typeof answer & { content?: unknown; model?: unknown };
    const { repo, layer } = await reviewSetup(t, {
      command: () => Effect.succeed(bare as typeof answer), prompt: () => Effect.succeed(bare as typeof answer),
    });
    fs.writeFileSync(path.join(repo, "app.js"), "export const one = 2;\n");
    const { value } = await runReview(["--cwd", repo, "--adversarial"], layer);
    assert.equal(exitCodeOf(value), 0);
    assert.equal(field(storedJobs(repo)[0], "review", "adversarial", "model"), null);
  });
});

describe("adversarial model choices", () => {
  it("a challenge on the same model as the review is not validated twice", async (t) => {
    const answer = await finalAnswer(t);
    const { repo, layer } = await reviewSetup(t, { command: () => Effect.succeed(answer), prompt: () => Effect.succeed(answer) });
    setConfigValue(GLOBAL_SCOPE, "profiles", { adversarial: "vendor/requested" });
    fs.writeFileSync(path.join(repo, "app.js"), "export const one = 2;\n");
    const { value } = await runReview(["--cwd", repo, "--adversarial", "--model", "vendor/requested"], layer);
    assert.equal(exitCodeOf(value), 0);
    assert.equal(field(storedJobs(repo)[0], "review", "adversarial", "source"), "profile adversarial");
  });

  it("a challenge session that cannot start keeps the first review", async (t) => {
    const answer = await finalAnswer(t);
    const { repo, layer } = await reviewSetup(t, {
      command: () => Effect.succeed(answer),
      createSession: (title) => (title.startsWith("Adversarial") ? Effect.fail(new OpenCodeError({ message: "no sessions" })) : Effect.void),
    });
    fs.writeFileSync(path.join(repo, "app.js"), "export const one = 2;\n");
    const { value } = await runReview(["--cwd", repo, "--adversarial"], layer);
    assert.equal(exitCodeOf(value), 0);
    assert.equal(field(storedJobs(repo)[0], "review", "adversarial", "error"), "no sessions");
  });

  it("a review whose session cannot start fails the command", async (t) => {
    const { repo, layer } = await reviewSetup(t, { createSession: () => Effect.fail(new OpenCodeError({ message: "no sessions" })) });
    fs.writeFileSync(path.join(repo, "app.js"), "export const one = 2;\n");
    const { value } = await runReview(["--cwd", repo], layer);
    assert.equal(exitCodeOf(value), 1);
    assert.equal(storedJobs(repo)[0]?.["status"], "failed");
  });
});

describe("small branches", () => {
  it("a cross-review job without a status is listed as unknown", () => {
    const message = crossReviewMessage([{ workspace: "/w", job: { id: "task-9", filesChanged: { files: ["a.js"], stat: null } } }]);
    assert.match(message, /Job task-9 \(unknown\)/);
  });

  it("the review report omits the cache line when the cache neither hit nor was bypassed", () => {
    const job: ReportJob = { id: "review-1", type: "review", status: "completed", review: { cache: { hit: false }, adversarial: null } };
    const section = listReportSections().find((entry) => entry.id === "review");
    assert.equal(section?.render(job), null);
  });

  it("targetHasChanges is unknown when the staged tree cannot be written", async (t) => {
    const repo = await gitRepo(t);
    await commitFile(repo, "b.js", "b\n");
    fs.writeFileSync(path.join(repo, ".git", "index"), "garbage");
    assert.equal(await targetHasChanges(repo, { kind: "staged", label: "staged changes", commandText: "" }), null);
  });
});
