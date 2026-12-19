import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { describe, it } from "node:test";
import { makeRepo, read, write } from "./repo-fixture.ts";
import { createNonRepoDir } from "../../helpers.mjs";
import { runCommand } from "../../promise-api/process.ts";
import { jobWorktreePath, parseApplyConflicts, snapshotRefRoot } from "../../../plugins/opencode/src/lib/worktree-files.ts";
import { applyJobWorktree, applyPatch, createJobWorktree, deleteRefs, diffJobWorktree, discardJobWorktree, ignoredFiles, pinnedRefs, pinSnapshots, snapshotPatch, unpinSnapshots, worktreeExists } from "../../promise-api/worktrees.ts";

describe("parseApplyConflicts", () => {
  it("reads every kind of git apply error and ignores noise", () => {
    const stderr = [
      "error: patch failed: src/a.ts:12",
      "error: src/a.ts: patch does not apply",
      "error: new.txt: already exists in working directory",
      "error: gone.txt: does not exist in index",
      "error: gone2.txt: does not exist in working tree",
      "error: nope.txt: No such file or directory",
      "error: idx.txt: does not match index",
      "warning: something else",
      "error: unrelated failure",
      "",
    ].join("\r\n");
    assert.deepEqual(parseApplyConflicts(stderr), ["src/a.ts", "new.txt", "gone.txt", "gone2.txt", "nope.txt", "idx.txt"]);
  });

  it("returns nothing for empty input", () => {
    assert.deepEqual(parseApplyConflicts(""), []);
    assert.deepEqual(parseApplyConflicts(undefined as unknown as string), []);
  });
});

describe("createJobWorktree", () => {
  it("fails when the base is not a commit", async (t) => {
    const { repo } = await makeRepo(t);
    await assert.rejects(createJobWorktree(repo, "j1", "nope"), /"nope" is not a commit/);
  });

  it("fails when the branch already exists, leaving no half-made worktree behind", async (t) => {
    const { repo, git } = await makeRepo(t);
    await git("branch", "opencode/j2");
    await assert.rejects(createJobWorktree(repo, "j2"), /git worktree failed/);
    assert.equal(fs.existsSync(jobWorktreePath(repo, "j2")), false);
  });

  it("starts from a given commit and ignores uncommitted changes of the repository", async (t) => {
    const { repo, git } = await makeRepo(t);
    const first = (await git("rev-parse", "HEAD")).trim();
    write(repo, "a.txt", "changed\n");
    await git("commit", "-qam", "second");
    write(repo, "b.txt", "dirty\n");
    const wt = await createJobWorktree(repo, "j3", first);
    assert.equal(wt.base, first);
    assert.equal(read(wt.path, "a.txt"), "one\ntwo\nthree\n");
    assert.equal(read(wt.path, "b.txt"), "bee\n");
  });
});

describe("diffJobWorktree", () => {
  it("reports committed, staged, unstaged and untracked changes together", async (t) => {
    const { repo, git } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "d1");
    write(wt.path, "a.txt", "one\nTWO\nthree\n");
    await runCommand("git", ["commit", "-qam", "in worktree"], { cwd: wt.path });
    write(wt.path, "b.txt", "bee2\n");
    write(wt.path, "new/c.txt", "c\n");
    const diff = await diffJobWorktree(repo, wt);
    assert.deepEqual([...diff.files].sort(), ["a.txt", "b.txt", "new/c.txt"]);
    assert.match(diff.patch, /\+TWO/);
    assert.equal(await git("status", "--porcelain"), "");
  });

  it("gives an empty patch when nothing changed", async (t) => {
    const { repo } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "d2");
    const diff = await diffJobWorktree(repo, wt);
    assert.deepEqual(diff.files, []);
    assert.equal(diff.patch, "");
  });

  it("fails when the worktree folder is gone", async (t) => {
    const { repo } = await makeRepo(t);
    await assert.rejects(diffJobWorktree(repo, { path: path.join(repo, "missing"), branch: "x", base: "HEAD" }), /Cannot read the job worktree/);
  });

  it("fails when the snapshots to compare are unknown", async (t) => {
    const { repo } = await makeRepo(t);
    await assert.rejects(snapshotPatch(repo, "0".repeat(40), "1".repeat(40)), /Cannot compare/);
  });

  it("supports restricting the patch to some paths, with literal pathspecs", async (t) => {
    const { repo, git } = await makeRepo(t, { "a.txt": "a\n", "[x].txt": "x\n" });
    const base = (await git("rev-parse", "HEAD")).trim();
    write(repo, "a.txt", "a2\n");
    write(repo, "[x].txt", "x2\n");
    await git("commit", "-qam", "two");
    const only = await snapshotPatch(repo, base, "HEAD", ["[x].txt"]);
    assert.deepEqual(only.files, ["[x].txt"]);
    assert.doesNotMatch(only.patch, /^\+a2$/m);
  });
});

describe("applyJobWorktree", () => {
  it("applies modifications, additions, deletions and binary files without touching the index", async (t) => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 255]);
    const { repo, git } = await makeRepo(t, { "a.txt": "one\ntwo\nthree\n", "gone.txt": "bye\n", "bin.dat": Buffer.from([0, 1, 2]) });
    const wt = await createJobWorktree(repo, "a1");
    write(wt.path, "a.txt", "one\n2\nthree\n");
    fs.rmSync(path.join(wt.path, "gone.txt"));
    write(wt.path, "bin.dat", png);
    write(wt.path, "deep/new.txt", "new\n");
    const result = await applyJobWorktree(repo, wt);
    assert.equal(result.applied, true);
    assert.deepEqual(result.conflicts, []);
    assert.equal(read(repo, "a.txt"), "one\n2\nthree\n");
    assert.equal(fs.existsSync(path.join(repo, "gone.txt")), false);
    assert.deepEqual(fs.readFileSync(path.join(repo, "bin.dat")), png);
    assert.equal(read(repo, "deep/new.txt"), "new\n");
    assert.equal(await git("diff", "--cached", "--name-only"), "");
  });

  it("applies onto a dirty tree when the dirty files differ from the job's files", async (t) => {
    const { repo } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "a2");
    write(wt.path, "a.txt", "one\ntwo\nTHREE\n");
    write(repo, "b.txt", "locally edited\n");
    const result = await applyJobWorktree(repo, wt);
    assert.equal(result.applied, true);
    assert.equal(read(repo, "b.txt"), "locally edited\n");
    assert.equal(read(repo, "a.txt"), "one\ntwo\nTHREE\n");
  });

  it("applies when the same file changed in different hunks of a dirty tree", async (t) => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i}\n`).join("");
    const { repo } = await makeRepo(t, { "big.txt": lines });
    const wt = await createJobWorktree(repo, "a3");
    write(wt.path, "big.txt", lines.replace("line 2\n", "job 2\n"));
    write(repo, "big.txt", lines.replace("line 27\n", "mine 27\n"));
    const result = await applyJobWorktree(repo, wt);
    assert.equal(result.applied, true);
    const merged = read(repo, "big.txt");
    assert.match(merged, /job 2/);
    assert.match(merged, /mine 27/);
  });

  it("reports a conflict and writes nothing, not even the clean files", async (t) => {
    const { repo } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "a4");
    write(wt.path, "a.txt", "one\nJOB\nthree\n");
    write(wt.path, "b.txt", "job bee\n");
    write(repo, "a.txt", "one\nMINE\nthree\n");
    const result = await applyJobWorktree(repo, wt);
    assert.equal(result.applied, false);
    assert.deepEqual(result.conflicts, ["a.txt"]);
    assert.equal(read(repo, "a.txt"), "one\nMINE\nthree\n");
    assert.equal(read(repo, "b.txt"), "bee\n");
  });

  it("conflicts when the job adds a file the repository already has", async (t) => {
    const { repo } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "a5");
    write(wt.path, "new.txt", "job\n");
    write(repo, "new.txt", "mine\n");
    const result = await applyJobWorktree(repo, wt);
    assert.equal(result.applied, false);
    assert.deepEqual(result.conflicts, ["new.txt"]);
    assert.equal(read(repo, "new.txt"), "mine\n");
  });

  it("conflicts when the job deletes a file the user already removed", async (t) => {
    const { repo } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "a6");
    fs.rmSync(path.join(wt.path, "b.txt"));
    fs.rmSync(path.join(repo, "b.txt"));
    const result = await applyJobWorktree(repo, wt);
    assert.equal(result.applied, false);
    assert.deepEqual(result.conflicts, ["b.txt"]);
  });

  it("is a no-op for an empty change", async (t) => {
    const { repo } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "a7");
    assert.deepEqual(await applyJobWorktree(repo, wt), { applied: true, files: [], conflicts: [] });
  });
});

describe("applyPatch", () => {
  it("falls back to all files as conflicts when git names none", async (t) => {
    const { repo } = await makeRepo(t);
    const result = await applyPatch(repo, { files: ["a.txt"], patch: "this is not a patch\n" });
    assert.deepEqual(result, { applied: false, files: ["a.txt"], conflicts: ["a.txt"] });
  });

  it("checks without writing, and reverses a patch", async (t) => {
    const { repo } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "p1");
    write(wt.path, "a.txt", "one\nTWO\nthree\n");
    const diff = await diffJobWorktree(repo, wt);
    assert.deepEqual(await applyPatch(repo, diff, { checkOnly: true }), { applied: false, files: ["a.txt"], conflicts: [] });
    assert.equal(read(repo, "a.txt"), "one\ntwo\nthree\n");
    assert.equal((await applyPatch(repo, diff)).applied, true);
    assert.equal(read(repo, "a.txt"), "one\nTWO\nthree\n");
    assert.deepEqual(await applyPatch(repo, diff, { reverse: true, checkOnly: true }), { applied: false, files: ["a.txt"], conflicts: [] });
    assert.equal((await applyPatch(repo, diff, { reverse: true })).applied, true);
    assert.equal(read(repo, "a.txt"), "one\ntwo\nthree\n");
  });

  it("refuses to reverse a patch whose result the user edited", async (t) => {
    const { repo } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "p2");
    write(wt.path, "a.txt", "one\nTWO\nthree\n");
    const diff = await diffJobWorktree(repo, wt);
    await applyPatch(repo, diff);
    write(repo, "a.txt", "one\nUSER\nthree\n");
    const result = await applyPatch(repo, diff, { reverse: true });
    assert.equal(result.applied, false);
    assert.deepEqual(result.conflicts, ["a.txt"]);
    assert.equal(read(repo, "a.txt"), "one\nUSER\nthree\n");
  });

  it("keeps LF lines LF under core.autocrlf=true, and CRLF lines CRLF", async (t) => {
    const { repo, git } = await makeRepo(t, { "lf.txt": "a\nb\nc\n", "crlf.txt": "x\r\ny\r\nz\r\n" });
    await git("config", "core.autocrlf", "true");
    const wt = await createJobWorktree(repo, "e1");
    write(wt.path, "lf.txt", "a\nB\nc\n");
    write(wt.path, "crlf.txt", "x\r\nY\r\nz\r\n");
    write(wt.path, "fresh.txt", "n1\nn2\n");
    const diff = await diffJobWorktree(repo, wt);
    const result = await applyPatch(repo, diff, { eolSource: wt.path });
    assert.equal(result.applied, true);
    assert.equal(read(repo, "lf.txt"), "a\nB\nc\n");
    assert.equal(read(repo, "fresh.txt"), "n1\nn2\n");
    assert.match(read(repo, "crlf.txt"), /^x\r?\nY\r?\nz\r?\n$/);
  });

  it("does not rewrite binary content that contains CRLF bytes", async (t) => {
    const bin = Buffer.from("a\r\nb\0c\r\n", "latin1");
    const { repo, git } = await makeRepo(t, { "d.bin": Buffer.from("x\0") });
    await git("config", "core.autocrlf", "true");
    const wt = await createJobWorktree(repo, "e2");
    write(wt.path, "d.bin", bin);
    const diff = await diffJobWorktree(repo, wt);
    await applyPatch(repo, diff, { eolSource: wt.path });
    assert.deepEqual(fs.readFileSync(path.join(repo, "d.bin")), bin);
  });
});

describe("discardJobWorktree and worktreeExists", () => {
  it("removes the folder, the registration and the branch, and is idempotent", async (t) => {
    const { repo, git } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "x1");
    write(wt.path, "dirty.txt", "x\n");
    assert.equal(await worktreeExists(repo, wt), true);
    assert.deepEqual(await discardJobWorktree(repo, wt), { leftover: null });
    assert.equal(fs.existsSync(wt.path), false);
    assert.equal(await worktreeExists(repo, wt), false);
    assert.doesNotMatch(await git("branch", "--list"), /opencode\/x1/);
    assert.doesNotMatch(await git("worktree", "list"), /x1/);
    assert.deepEqual(await discardJobWorktree(repo, wt), { leftover: null });
  });

  it("removes a folder that git no longer tracks", async (t) => {
    const { repo } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "x2");
    fs.rmSync(path.join(wt.path, ".git"));
    assert.deepEqual(await discardJobWorktree(repo, wt), { leftover: null });
    assert.equal(fs.existsSync(wt.path), false);
  });

  it("reports a branch without a folder as existing, and an empty branch name as absent", async (t) => {
    const { repo, git } = await makeRepo(t);
    await git("branch", "opencode/only-branch");
    assert.equal(await worktreeExists(repo, { path: path.join(repo, "nope"), branch: "opencode/only-branch", base: "HEAD" }), true);
    assert.equal(await worktreeExists(repo, { path: path.join(repo, "nope"), branch: "", base: "HEAD" }), false);
    assert.equal(await worktreeExists(repo, { path: path.join(repo, "nope"), branch: "opencode/never", base: "HEAD" }), false);
  });

  it("discards a worktree with no branch name without deleting other branches", async (t) => {
    const { repo, git } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "x3");
    await discardJobWorktree(repo, { ...wt, branch: "" });
    assert.match(await git("branch", "--list"), /opencode\/x3/);
  });
});

describe("snapshot pins", () => {
  it("pins, lists and unpins snapshots per job, and keeps other workspaces' jobs", async (t) => {
    const { repo, git } = await makeRepo(t);
    const head = (await git("rev-parse", "HEAD")).trim();
    const tree = (await git("rev-parse", "HEAD^{tree}")).trim();
    await pinSnapshots(repo, "job-1", { base: head, tree });
    await pinSnapshots(repo, "job-2", { before: head, after: undefined, none: null });
    await pinSnapshots(repo, "job-3", { a: undefined });
    const root = snapshotRefRoot(repo);
    const pinned = await pinnedRefs(repo, root);
    assert.deepEqual([...pinned.keys()].sort(), ["job-1", "job-2"]);
    assert.equal(pinned.get("job-1")?.length, 2);
    await unpinSnapshots(repo, []);
    assert.equal((await pinnedRefs(repo, root)).size, 2);
    await unpinSnapshots(repo, ["job-1", "unknown"]);
    assert.deepEqual([...(await pinnedRefs(repo, root)).keys()], ["job-2"]);
  });

  it("also drops snapshots pinned by an earlier build under the shared legacy refs", async (t) => {
    const { repo, git } = await makeRepo(t);
    const head = (await git("rev-parse", "HEAD")).trim();
    await git("update-ref", "refs/opencode/jobs/old-job/base", head);
    await unpinSnapshots(repo, ["old-job"]);
    assert.equal((await pinnedRefs(repo, "refs/opencode/jobs")).size, 0);
  });

  it("returns nothing outside a repository, and deleteRefs ignores an empty list", async (t) => {
    const { repo } = await makeRepo(t);
    const outside = createNonRepoDir(t, "definitely-not-a-repo");
    assert.equal((await pinnedRefs(outside, "refs/opencode/x")).size, 0);
    await deleteRefs(repo, []);
  });

  it("pinned snapshots survive git gc", async (t) => {
    const { repo, git } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "gc1");
    write(wt.path, "a.txt", "gc\n");
    const diff = await diffJobWorktree(repo, wt);
    await pinSnapshots(repo, "gc1", { base: wt.base, tree: diff.tree });
    await git("gc", "--prune=now", "-q");
    assert.match(await git("cat-file", "-t", diff.tree), /tree/);
  });
});

describe("ignoredFiles", () => {
  it("lists the files git ignores", async (t) => {
    const { repo } = await makeRepo(t, { ".gitignore": "*.log\ndist/\n", "a.txt": "a\n" });
    assert.deepEqual(await ignoredFiles(repo, []), []);
    assert.deepEqual((await ignoredFiles(repo, ["x.log", "a.txt", "dist/out.js"])).sort(), ["dist/out.js", "x.log"]);
  });
});

describe("applying job changes onto a working tree that moved", () => {
  it("applies over staged changes to a different file and leaves the index as it was", async (t) => {
    const { repo, git } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "m1");
    write(wt.path, "a.txt", "one\nJOB\nthree\n");
    write(repo, "b.txt", "staged\n");
    await git("add", "b.txt");
    const result = await applyJobWorktree(repo, wt);
    assert.equal(result.applied, true);
    assert.equal(read(repo, "a.txt"), "one\nJOB\nthree\n");
    assert.equal((await git("diff", "--cached", "--name-only")).trim(), "b.txt");
    assert.equal((await git("diff", "--name-only")).trim(), "a.txt");
  });

  it("conflicts, and writes nothing, when staged changes touch the lines the job changed", async (t) => {
    const { repo, git } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "m2");
    write(wt.path, "a.txt", "one\nJOB\nthree\n");
    write(repo, "a.txt", "one\nSTAGED\nthree\n");
    await git("add", "a.txt");
    const result = await applyJobWorktree(repo, wt);
    assert.equal(result.applied, false);
    assert.deepEqual(result.conflicts, ["a.txt"]);
    assert.equal(read(repo, "a.txt"), "one\nSTAGED\nthree\n");
    assert.equal((await git("diff", "--cached", "--name-only")).trim(), "a.txt");
  });

  it("conflicts when the job adds a file that exists untracked in the repository", async (t) => {
    const { repo, git } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "m3");
    write(wt.path, "fresh.txt", "job\n");
    write(repo, "fresh.txt", "untracked mine\n");
    assert.match(await git("status", "--porcelain"), /\?\? fresh\.txt/);
    const result = await applyJobWorktree(repo, wt);
    assert.deepEqual(result, { applied: false, files: ["fresh.txt"], conflicts: ["fresh.txt"] });
    assert.equal(read(repo, "fresh.txt"), "untracked mine\n");
  });

  it("still reverses an applied change after the user committed it", async (t) => {
    const { repo, git } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "m4");
    write(wt.path, "a.txt", "one\nJOB\nthree\n");
    const diff = await diffJobWorktree(repo, wt);
    await applyPatch(repo, diff);
    await git("commit", "-qam", "take the job's change");
    const result = await applyPatch(repo, diff, { reverse: true });
    assert.equal(result.applied, true);
    assert.equal(read(repo, "a.txt"), "one\ntwo\nthree\n");
  });

  it("refuses to reverse an applied change after the user rewrote the same lines", async (t) => {
    const { repo, git } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "m5");
    write(wt.path, "a.txt", "one\nJOB\nthree\n");
    const diff = await diffJobWorktree(repo, wt);
    await applyPatch(repo, diff);
    write(repo, "a.txt", "one\nREWRITTEN\nthree\n");
    await git("commit", "-qam", "rewrite");
    const result = await applyPatch(repo, diff, { reverse: true });
    assert.equal(result.applied, false);
    assert.deepEqual(result.conflicts, ["a.txt"]);
    assert.equal(read(repo, "a.txt"), "one\nREWRITTEN\nthree\n");
  });
});

describe("unusual changes in a job worktree", () => {
  it("carries an executable bit change and reverses it", { skip: process.platform === "win32" && "Windows files have no executable bit" }, async (t) => {
    const { repo, git } = await makeRepo(t, { "run.sh": "echo hi\n" }, [["core.fileMode", "true"]]);
    const wt = await createJobWorktree(repo, "u1");
    fs.chmodSync(path.join(wt.path, "run.sh"), 0o755);
    const diff = await diffJobWorktree(repo, wt);
    assert.deepEqual(diff.files, ["run.sh"]);
    assert.match(diff.patch, /new mode 100755/);
    assert.equal((await applyPatch(repo, diff)).applied, true);
    assert.match(await git("diff", "--summary", "run.sh"), /mode change 100644 => 100755 run\.sh/);
    assert.equal((await applyPatch(repo, diff, { reverse: true })).applied, true);
    assert.equal(await git("diff", "--summary", "run.sh"), "");
  });

  it("shows a rename as a delete and an add, and applies and reverses both", async (t) => {
    const { repo } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "u2");
    fs.renameSync(path.join(wt.path, "b.txt"), path.join(wt.path, "renamed.txt"));
    const diff = await diffJobWorktree(repo, wt);
    assert.deepEqual([...diff.files].sort(), ["b.txt", "renamed.txt"]);
    assert.equal((await applyPatch(repo, diff)).applied, true);
    assert.equal(fs.existsSync(path.join(repo, "b.txt")), false);
    assert.equal(read(repo, "renamed.txt"), "bee\n");
    assert.equal((await applyPatch(repo, diff, { reverse: true })).applied, true);
    assert.equal(read(repo, "b.txt"), "bee\n");
    assert.equal(fs.existsSync(path.join(repo, "renamed.txt")), false);
  });

  it("conflicts when the job edits a file the user renamed", async (t) => {
    const { repo, git } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "u3");
    write(wt.path, "b.txt", "job bee\n");
    await git("mv", "b.txt", "moved.txt");
    const result = await applyJobWorktree(repo, wt);
    assert.equal(result.applied, false);
    assert.deepEqual(result.conflicts, ["b.txt"]);
    assert.equal(read(repo, "moved.txt"), "bee\n");
  });

  it("round-trips file names with spaces, unicode and quotes", async (t) => {
    const names = ["with space.txt", "caf\u00e9 \u65e5\u672c.txt", "it's quoted.txt"];
    const { repo } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "u4");
    for (const name of names) write(wt.path, name, `content of ${name}\n`);
    const diff = await diffJobWorktree(repo, wt);
    assert.deepEqual([...diff.files].sort(), [...names].sort());
    assert.equal((await applyPatch(repo, diff)).applied, true);
    for (const name of names) assert.equal(read(repo, name), `content of ${name}\n`);
    assert.equal((await applyPatch(repo, diff, { reverse: true })).applied, true);
    for (const name of names) assert.equal(fs.existsSync(path.join(repo, name)), false, name);
  });

  it("reports a conflict on a file name with a space and writes nothing", async (t) => {
    const { repo } = await makeRepo(t, { "my file.txt": "a\nb\nc\n" });
    const wt = await createJobWorktree(repo, "u5");
    write(wt.path, "my file.txt", "a\nJOB\nc\n");
    write(repo, "my file.txt", "a\nMINE\nc\n");
    const result = await applyJobWorktree(repo, wt);
    assert.equal(result.applied, false);
    assert.deepEqual(result.conflicts, ["my file.txt"]);
    assert.equal(read(repo, "my file.txt"), "a\nMINE\nc\n");
  });

  it("carries a symlink as a link, when the platform can make one", async (t) => {
    const { repo } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "u6");
    try {
      fs.symlinkSync("a.txt", path.join(wt.path, "link.txt"));
    } catch {
      t.skip("symlinks are not allowed here");
      return;
    }
    const diff = await diffJobWorktree(repo, wt);
    assert.deepEqual(diff.files, ["link.txt"]);
    assert.match(diff.patch, /new file mode 120000/);
    assert.equal((await applyPatch(repo, diff)).applied, true);
    if (fs.lstatSync(path.join(repo, "link.txt")).isSymbolicLink()) assert.equal(fs.readlinkSync(path.join(repo, "link.txt")), "a.txt");
    else assert.equal(read(repo, "link.txt"), "a.txt");
  });
});

describe("a patch that points outside the repository", () => {
  const escaping = (target: string): string =>
    `diff --git a/${target} b/${target}\nnew file mode 100644\n--- /dev/null\n+++ b/${target}\n@@ -0,0 +1 @@\n+owned\n`;

  it("refuses a path with .. and creates nothing outside", async (t) => {
    const { repo } = await makeRepo(t);
    const outside = path.join(path.dirname(repo), `escaped-${path.basename(repo)}.txt`);
    t.after(() => fs.rmSync(outside, { force: true }));
    const result = await applyPatch(repo, { files: [`../${path.basename(outside)}`], patch: escaping(`../${path.basename(outside)}`) });
    assert.equal(result.applied, false);
    assert.equal(fs.existsSync(outside), false);
  });

  it("refuses to write into the .git folder", async (t) => {
    const { repo } = await makeRepo(t);
    const result = await applyPatch(repo, { files: [".git/hooks/pre-commit"], patch: escaping(".git/hooks/pre-commit") });
    assert.equal(result.applied, false);
    assert.equal(fs.existsSync(path.join(repo, ".git", "hooks", "pre-commit")), false);
  });
});

describe("discardJobWorktree when the OpenCode server holds the folder", () => {
  const withServer = async (t: import("node:test").TestContext, status: number): Promise<string[]> => {
    const requests: string[] = [];
    const server = http.createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`);
      response.writeHead(status, { "content-type": "application/json" });
      response.end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const saved = process.env["OPENCODE_SERVER_URL"];
    process.env["OPENCODE_SERVER_URL"] = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    t.after(async () => {
      if (saved === undefined) delete process.env["OPENCODE_SERVER_URL"];
      else process.env["OPENCODE_SERVER_URL"] = saved;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    return requests;
  };

  it("asks the server to let go of the folder, then removes it", async (t) => {
    const { repo } = await makeRepo(t);
    const requests = await withServer(t, 200);
    const wt = await createJobWorktree(repo, "h1");
    assert.deepEqual(await discardJobWorktree(repo, wt), { leftover: null });
    assert.ok(requests.length >= 1, "the server was asked");
    assert.equal(fs.existsSync(wt.path), false);
  });

  it("still removes the worktree when the server refuses to let go", async (t) => {
    const { repo } = await makeRepo(t);
    const requests = await withServer(t, 500);
    const wt = await createJobWorktree(repo, "h2");
    assert.deepEqual(await discardJobWorktree(repo, wt), { leftover: null });
    assert.ok(requests.length >= 1, "the server was asked");
    assert.equal(fs.existsSync(wt.path), false);
  });

  it("still removes the worktree when the server cannot be reached", async (t) => {
    const { repo } = await makeRepo(t);
    const saved = process.env["OPENCODE_SERVER_URL"];
    process.env["OPENCODE_SERVER_URL"] = "http://127.0.0.1:9";
    t.after(() => {
      if (saved === undefined) delete process.env["OPENCODE_SERVER_URL"];
      else process.env["OPENCODE_SERVER_URL"] = saved;
    });
    const wt = await createJobWorktree(repo, "h3");
    assert.deepEqual(await discardJobWorktree(repo, wt), { leftover: null });
    assert.equal(fs.existsSync(wt.path), false);
  });
});
