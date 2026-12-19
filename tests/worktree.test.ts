import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createTmpDir, cleanupTmpDir, setupTestEnv } from "./helpers.mjs";
import { runCommand } from "./promise-api/process.ts";
import { parseApplyConflicts, jobWorktreePath } from "../plugins/opencode/src/lib/worktree-files.ts";
import { createJobWorktree, diffJobWorktree, applyJobWorktree, discardJobWorktree } from "./promise-api/worktrees.ts";

let repo = "";
let dataDir = "";
let savedData: string | undefined;

const git = (...args: string[]) => runCommand("git", args, { cwd: repo });
const write = (dir: string, file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};
const read = (file: string) => fs.readFileSync(path.join(repo, file), "utf8");

beforeEach(async () => {
  dataDir = createTmpDir("opencode-wt-data");
  setupTestEnv(dataDir);
  savedData = process.env["OPENCODE_COMPANION_DATA"];
  delete process.env["OPENCODE_COMPANION_DATA"];
  repo = fs.realpathSync(createTmpDir("wt-repo"));
  for (const args of [["init", "-q"], ["config", "user.email", "t@t"], ["config", "user.name", "T"], ["config", "core.autocrlf", "false"]]) {
    await git(...args);
  }
  write(repo, "a.txt", "one\ntwo\nthree\n");
  write(repo, "b.txt", "bee\n");
  await git("add", ".");
  await git("commit", "-q", "-m", "init");
});

afterEach(() => {
  if (savedData !== undefined) process.env["OPENCODE_COMPANION_DATA"] = savedData;
  cleanupTmpDir(repo);
  cleanupTmpDir(dataDir);
});

describe("job worktrees", () => {
  it("creates a worktree on its own branch outside the repository", async () => {
    const wt = await createJobWorktree(repo, "task-1");
    assert.equal(wt.branch, "opencode/task-1");
    assert.equal(wt.path, jobWorktreePath(repo, "task-1"));
    assert.equal(wt.base, (await git("rev-parse", "HEAD")).stdout.trim());
    assert.equal(fs.readFileSync(path.join(wt.path, "a.txt"), "utf8"), "one\ntwo\nthree\n");
    assert.equal(path.relative(repo, wt.path).startsWith(".."), true);
    await assert.rejects(createJobWorktree(repo, "task-2", "no-such-ref"), /not a commit/);
    await discardJobWorktree(repo, wt);
  });

  it("diffs committed, uncommitted and untracked changes, and applies them to the repository", async () => {
    const wt = await createJobWorktree(repo, "task-1");
    write(wt.path, "a.txt", "one\nTWO\nthree\n");
    write(wt.path, "new/c.txt", "sea\n");
    fs.rmSync(path.join(wt.path, "b.txt"));
    const diff = await diffJobWorktree(repo, wt);
    assert.deepEqual([...diff.files].sort(), ["a.txt", "b.txt", "new/c.txt"]);
    assert.match(diff.stat, /3 files changed/);
    assert.match(diff.patch, /\+TWO/);

    write(repo, "unrelated.txt", "mine\n");
    const result = await applyJobWorktree(repo, wt);
    assert.deepEqual(result, { applied: true, files: diff.files, conflicts: [] });
    assert.equal(read("a.txt"), "one\nTWO\nthree\n");
    assert.equal(read("new/c.txt"), "sea\n");
    assert.equal(fs.existsSync(path.join(repo, "b.txt")), false);
    assert.equal(read("unrelated.txt"), "mine\n");
    assert.equal((await git("diff", "--cached", "--name-only")).stdout, "", "the index is untouched");

    await discardJobWorktree(repo, wt);
    assert.equal(fs.existsSync(wt.path), false);
    assert.equal((await git("branch", "--list", wt.branch)).stdout.trim(), "");
  });

  it("reports conflicts and writes nothing when the repository changed the same lines", async () => {
    const wt = await createJobWorktree(repo, "task-1");
    write(wt.path, "a.txt", "one\nJOB\nthree\n");
    write(wt.path, "b.txt", "job bee\n");
    write(repo, "a.txt", "one\nUSER\nthree\n");
    const result = await applyJobWorktree(repo, wt);
    assert.equal(result.applied, false);
    assert.deepEqual(result.conflicts, ["a.txt"]);
    assert.equal(read("a.txt"), "one\nUSER\nthree\n");
    assert.equal(read("b.txt"), "bee\n", "no file is half applied");
    await discardJobWorktree(repo, wt);
  });

  it("applies nothing when the job changed nothing, and discard tolerates a missing worktree", async () => {
    const wt = await createJobWorktree(repo, "task-1");
    assert.deepEqual(await applyJobWorktree(repo, wt), { applied: true, files: [], conflicts: [] });
    await discardJobWorktree(repo, wt);
    await discardJobWorktree(repo, wt);
  });

  it("parses git apply errors", () => {
    assert.deepEqual(parseApplyConflicts([
      "error: patch failed: src/a.js:12",
      "error: src/a.js: patch does not apply",
      "error: new.txt: already exists in working directory",
      "error: gone.txt: No such file or directory",
    ].join("\n")), ["src/a.js", "new.txt", "gone.txt"]);
  });
});
