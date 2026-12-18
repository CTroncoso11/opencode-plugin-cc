import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  diffSnapshots, getGitRoot, gitOutput, literalPathspec, snapshotWorktree, withPrivateIndex, worktreeChanges,
} from "../../../plugins/opencode/src/lib/git.ts";
import {
  currentBranch, hasUncommittedChanges, mergeBase, resolveRev, stagedTree, worktreeFingerprint,
} from "../../../plugins/opencode/src/lib/git-state.ts";
import { commitFile, git, gitRepo, plainDir } from "./support.ts";

describe("git helpers", () => {
  it("gitOutput gives trimmed stdout, or null when git fails", async (t) => {
    const repo = await gitRepo(t);
    assert.equal(await gitOutput(repo, ["rev-parse", "--abbrev-ref", "HEAD"]), "main");
    assert.equal(await gitOutput(repo, ["no-such-subcommand"]), null);
    assert.equal(await gitOutput(plainDir(t), ["rev-parse", "HEAD"]), null);
  });

  it("getGitRoot finds the repository from a subfolder, and is null outside one", async (t) => {
    const repo = await gitRepo(t);
    fs.mkdirSync(path.join(repo, "sub"));
    assert.equal(fs.realpathSync(await getGitRoot(path.join(repo, "sub")) ?? ""), fs.realpathSync(repo));
    assert.equal(await getGitRoot(plainDir(t)), null);
  });

  it("withPrivateIndex hands out a copy of the index and removes it, even when the function throws", async (t) => {
    const repo = await gitRepo(t);
    const seen = await withPrivateIndex(repo, (env) => {
      assert.ok(fs.existsSync(env.GIT_INDEX_FILE));
      return Promise.resolve(env.GIT_INDEX_FILE);
    });
    assert.ok(seen && !fs.existsSync(seen));
    let thrown = "";
    await assert.rejects(withPrivateIndex(repo, (env) => {
      thrown = env.GIT_INDEX_FILE;
      return Promise.reject(new Error("boom"));
    }), /boom/);
    assert.ok(thrown && !fs.existsSync(thrown));
    assert.equal(await withPrivateIndex(plainDir(t), () => Promise.resolve("never")), null);
  });

  it("withPrivateIndex works in a repository without an index file", async (t) => {
    const dir = plainDir(t);
    await git(dir, "init", "-q");
    const result = await withPrivateIndex(dir, (env) => Promise.resolve(fs.existsSync(env.GIT_INDEX_FILE)));
    assert.equal(result, false);
  });

  it("snapshotWorktree sees untracked files, skips ignored ones and never touches the index", async (t) => {
    const repo = await gitRepo(t);
    const clean = await snapshotWorktree(repo);
    assert.equal(clean, await resolveRev(repo, "HEAD^{tree}"));
    fs.writeFileSync(path.join(repo, ".gitignore"), "ignored.txt\n");
    await commitFile(repo, ".gitignore", "ignored.txt\n");
    const committed = await snapshotWorktree(repo);
    fs.writeFileSync(path.join(repo, "ignored.txt"), "x\n");
    assert.equal(await snapshotWorktree(repo), committed, "an ignored file changes nothing");
    fs.writeFileSync(path.join(repo, "new.txt"), "x\n");
    assert.notEqual(await snapshotWorktree(repo), committed);
    assert.equal((await git(repo, "diff", "--cached", "--name-only")).stdout.trim(), "", "nothing was staged");
    assert.equal(await snapshotWorktree(plainDir(t)), null);
  });

  it("literalPathspec limits a diff to literal paths", () => {
    assert.deepEqual(literalPathspec(undefined), { pathspec: [], env: {} });
    assert.deepEqual(literalPathspec(["a*.js", "b"]), { pathspec: ["--", "a*.js", "b"], env: { GIT_LITERAL_PATHSPECS: "1" } });
  });

  it("diffSnapshots lists files, the stat and the changed lines, optionally for some paths", async (t) => {
    const repo = await gitRepo(t);
    const before = await snapshotWorktree(repo);
    assert.ok(before);
    fs.writeFileSync(path.join(repo, "app.js"), "export const one = 2;\nexport const two = 2;\n");
    fs.writeFileSync(path.join(repo, "with space.txt"), "a\nb\nc\n");
    const after = await snapshotWorktree(repo);
    assert.ok(after);
    const all = await diffSnapshots(repo, before, after);
    assert.deepEqual([...all?.files ?? []].sort(), ["app.js", "with space.txt"]);
    assert.equal(all?.lines, 2 + 1 + 3);
    assert.match(all?.stat ?? "", /2 files changed/);
    const some = await diffSnapshots(repo, before, after, ["app.js"]);
    assert.deepEqual(some?.files, ["app.js"]);
    assert.deepEqual(await diffSnapshots(repo, before, after, []), { files: [], stat: "", lines: 0 });
    assert.equal((await diffSnapshots(repo, before, after, ["a*"]))?.files.length, 0, "a glob is a literal name");
    assert.equal(await diffSnapshots(repo, "deadbeef", after), null);
  });

  it("diffSnapshots counts a binary file without lines", async (t) => {
    const repo = await gitRepo(t);
    const before = await snapshotWorktree(repo);
    fs.writeFileSync(path.join(repo, "blob.bin"), Buffer.from([0, 1, 2, 0, 255]));
    const after = await snapshotWorktree(repo);
    assert.ok(before && after);
    const diff = await diffSnapshots(repo, before, after);
    assert.deepEqual(diff?.files, ["blob.bin"]);
    assert.equal(diff?.lines, 0);
  });

  it("worktreeChanges is null without a snapshot or outside git, and lists what changed since", async (t) => {
    const repo = await gitRepo(t);
    assert.equal(await worktreeChanges(repo, null), null);
    assert.equal(await worktreeChanges(repo, undefined), null);
    const before = await snapshotWorktree(repo);
    assert.deepEqual((await worktreeChanges(repo, before))?.files, []);
    fs.writeFileSync(path.join(repo, "app.js"), "changed\n");
    assert.deepEqual((await worktreeChanges(repo, before))?.files, ["app.js"]);
    assert.equal(await worktreeChanges(plainDir(t), before), null);
  });
});

describe("git state", () => {
  it("resolveRev names objects and is null for anything unknown", async (t) => {
    const repo = await gitRepo(t);
    assert.match(await resolveRev(repo, "HEAD") ?? "", /^[0-9a-f]{40}$/);
    assert.equal(await resolveRev(repo, "refs/heads/main^{commit}"), await resolveRev(repo, "HEAD"));
    assert.equal(await resolveRev(repo, "nope"), null);
    assert.equal(await resolveRev(repo, "--all"), null, "a revision never becomes an option");
    assert.equal(await resolveRev(plainDir(t), "HEAD"), null);
  });

  it("currentBranch names the branch, and is null when detached or outside git", async (t) => {
    const repo = await gitRepo(t, "trunk");
    assert.equal(await currentBranch(repo), "trunk");
    await git(repo, "checkout", "-q", "--detach");
    assert.equal(await currentBranch(repo), null);
    assert.equal(await currentBranch(plainDir(t)), null);
  });

  it("hasUncommittedChanges counts untracked files and is null outside git", async (t) => {
    const repo = await gitRepo(t);
    assert.equal(await hasUncommittedChanges(repo), false);
    fs.writeFileSync(path.join(repo, "new.txt"), "x\n");
    assert.equal(await hasUncommittedChanges(repo), true);
    assert.equal(await hasUncommittedChanges(plainDir(t)), null);
  });

  it("stagedTree equals HEAD's tree until something is staged, and is null outside git", async (t) => {
    const repo = await gitRepo(t);
    assert.equal(await stagedTree(repo), await resolveRev(repo, "HEAD^{tree}"));
    fs.writeFileSync(path.join(repo, "app.js"), "staged\n");
    await git(repo, "add", "app.js");
    fs.writeFileSync(path.join(repo, "app.js"), "unstaged on top\n");
    const staged = await stagedTree(repo);
    assert.notEqual(staged, await resolveRev(repo, "HEAD^{tree}"));
    assert.equal((await git(repo, "show", `${staged}:app.js`)).stdout, "staged\n");
    assert.equal(await stagedTree(plainDir(t)), null);
  });

  it("mergeBase finds the fork point and is null for unrelated or unknown refs", async (t) => {
    const repo = await gitRepo(t);
    const fork = await resolveRev(repo, "HEAD");
    await git(repo, "checkout", "-q", "-b", "topic");
    await commitFile(repo, "b.js", "b\n");
    assert.equal(await mergeBase(repo, "main", "HEAD"), fork);
    assert.equal(await mergeBase(repo, "nope", "HEAD"), null);
    await git(repo, "checkout", "-q", "--orphan", "island");
    await commitFile(repo, "c.js", "c\n");
    assert.equal(await mergeBase(repo, "main", "island"), null);
  });

  it("worktreeFingerprint reports tree, head and head tree, and is null outside git", async (t) => {
    const repo = await gitRepo(t);
    const clean = await worktreeFingerprint(repo);
    assert.equal(clean?.tree, clean?.headTree);
    fs.writeFileSync(path.join(repo, "app.js"), "changed\n");
    const dirty = await worktreeFingerprint(repo);
    assert.notEqual(dirty?.tree, dirty?.headTree);
    assert.equal(dirty?.head, clean?.head);
    assert.equal(await worktreeFingerprint(plainDir(t)), null);
  });
});
