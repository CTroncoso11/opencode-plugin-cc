import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { commandSchema, type ParsedOptions } from "../../../plugins/opencode/src/lib/args.ts";
import { setConfigValue } from "../../../plugins/opencode/src/lib/config.ts";
import { CompanionError, EXIT } from "../../../plugins/opencode/src/lib/errors.ts";
import { createJobContext, listJobHooks, type JobContextInit } from "../../../plugins/opencode/src/lib/job-hooks.ts";
import "../../../plugins/opencode/src/lib/job-hooks/ux.ts";
import { findJob } from "../../../plugins/opencode/src/lib/job-control.ts";
import { createClient } from "../../../plugins/opencode/src/lib/opencode-server.ts";
import { createJobRecord } from "../../../plugins/opencode/src/lib/tracked-jobs.ts";
import { tmp, withEnv } from "./helpers.ts";

const isUsage = (pattern: RegExp) => (error: unknown): boolean =>
  error instanceof CompanionError && error.exitCode === EXIT.USAGE && pattern.test(error.message);

function workspaceFor(t: TestContext): string {
  withEnv(t, { OPENCODE_COMPANION_DATA: tmp(t, "ux-hook-data") });
  return tmp(t, "ux-hook-ws");
}

function validate(command: "task" | "review", options: ParsedOptions, workspace: string): void {
  for (const validator of commandSchema(command).validators) validator(options, [], workspace);
}

function beforePrompt(workspace: string, flags: Record<string, unknown>, job: Parameters<typeof createJobRecord>[2] = {}) {
  const record = createJobRecord(workspace, "task", job);
  const options: JobContextInit["options"] = { taskText: "Do it", flags };
  const ctx = createJobContext({ job: record, workspace, client: createClient("http://127.0.0.1:9"), sessionId: "s", options });
  const hook = listJobHooks("onBeforePrompt").find((candidate) => candidate.id === "ux");
  assert.ok(hook?.onBeforePrompt);
  return { ctx, record, run: () => hook.onBeforePrompt?.(ctx) };
}

describe("ux option validation", () => {
  for (const command of ["task", "review"] as const) {
    it(`${command}: --title is trimmed`, (t) => {
      const options: ParsedOptions = { title: "  Fix it  " };
      validate(command, options, workspaceFor(t));
      assert.equal(options["title"], "Fix it");
    });

    it(`${command}: a blank --title is a usage error`, (t) => {
      assert.throws(() => validate(command, { title: "  " }, workspaceFor(t)), isUsage(/--title needs text/));
    });
  }

  it("task: a recipe supplies the model and agent", (t) => {
    const workspace = workspaceFor(t);
    setConfigValue(workspace, "recipes", { quick: { prompt: "P {{task}}", model: "p/m", agent: "plan" } });
    const options: ParsedOptions = { recipe: "quick" };
    validate("task", options, workspace);
    assert.equal(options["model"], "p/m");
    assert.equal(options["agent"], "plan");
  });

  it("task: an explicit --model and --agent win over the recipe", (t) => {
    const workspace = workspaceFor(t);
    setConfigValue(workspace, "recipes", { quick: { prompt: "P {{task}}", model: "p/m", agent: "plan" } });
    const options: ParsedOptions = { recipe: "quick", model: "x/y", agent: "build" };
    validate("task", options, workspace);
    assert.equal(options["model"], "x/y");
    assert.equal(options["agent"], "build");
  });

  it("task: an unknown recipe is a usage error", (t) => {
    assert.throws(() => validate("task", { recipe: "nope" }, workspaceFor(t)), isUsage(/Unknown recipe "nope"/));
  });

  it("task: --file paths become absolute paths, and a missing one is a usage error", (t) => {
    const workspace = workspaceFor(t);
    fs.writeFileSync(path.join(workspace, "a.txt"), "a");
    const options: ParsedOptions = { file: ["a.txt"], cwd: workspace };
    validate("task", options, workspace);
    assert.deepEqual(options["file"], [path.join(workspace, "a.txt")]);
    assert.throws(() => validate("task", { file: ["missing.txt"], cwd: workspace }, workspace), isUsage(/no such file/));
  });
});

describe("ux onBeforePrompt", () => {
  it("saves the title on a job without one", async (t) => {
    const workspace = workspaceFor(t);
    const { ctx, record, run } = beforePrompt(workspace, { title: "Fix it" });
    await run();
    assert.equal(ctx.job.title, "Fix it");
    assert.equal(findJob(workspace, record.id)?.title, "Fix it");
  });

  it("does not overwrite an existing title", async (t) => {
    const workspace = workspaceFor(t);
    const { record, run } = beforePrompt(workspace, { title: "New" }, { title: "Old" });
    await run();
    assert.equal(findJob(workspace, record.id)?.title, "Old");
  });

  it("applies the recipe to the prompt and records its name", async (t) => {
    const workspace = workspaceFor(t);
    setConfigValue(workspace, "recipes", { quick: { prompt: "Be brief: {{task}}" } });
    const { ctx, record, run } = beforePrompt(workspace, { recipe: "quick" });
    await run();
    assert.equal(ctx.prompt, "Be brief: Do it");
    assert.equal(findJob(workspace, record.id)?.recipe, "quick");
  });

  it("attaches the files and stores their display paths", async (t) => {
    const workspace = workspaceFor(t);
    const file = path.join(workspace, "src", "a.txt");
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, "a");
    const { ctx, record, run } = beforePrompt(workspace, { file: [file] });
    await run();
    assert.deepEqual(ctx.files, [file]);
    assert.deepEqual(findJob(workspace, record.id)?.files, ["src/a.txt"]);
  });

  it("an empty file list changes nothing", async (t) => {
    const workspace = workspaceFor(t);
    const { ctx, record, run } = beforePrompt(workspace, { file: [] });
    await run();
    assert.deepEqual(ctx.files, []);
    assert.deepEqual(findJob(workspace, record.id)?.files ?? [], []);
  });
});
