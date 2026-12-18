import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pool } from "../../../plugins/opencode/src/core/commands/pool.ts";
import { WorktreePoolLive } from "../../../plugins/opencode/src/core/services/WorktreePool.ts";
import { WorkspaceOnGit } from "../../../plugins/opencode/src/core/services/Workspace.ts";
import { setConfigValue } from "../../../plugins/opencode/src/lib/config.ts";
import { tryAcquireLock, releaseLock } from "../../../plugins/opencode/src/lib/file-lock.ts";
import { runCommand } from "../../../plugins/opencode/src/lib/process.ts";
import { createJobWorktree, discardJobWorktree } from "../../../plugins/opencode/src/lib/worktree.ts";
import {
  claimPooledWorktree, clearPool, fillPool, linkSharedModules, moveWorktree, poolPaths, poolSize, poolStatus, unlinkSharedModules,
} from "../../../plugins/opencode/src/lib/worktree-pool.ts";
import { Layer } from "effect";
import { createGitRepo, createTmpDir } from "../../helpers.mjs";
import { useDataDir, waitFor } from "../../support.ts";
import { capture as run } from "./platform-support.ts";

const git = async (cwd: string, ...args: string[]): Promise<string> => (await runCommand("git", args, { cwd })).stdout.trim();

async function pooledRepo(t: TestContext, { size = 2, ignore = "node_modules/\n" } = {}): Promise<string> {
  useDataDir(t, createTmpDir("opencode-pool-data"));
  const previous = process.env["OPENCODE_COMPANION_POOL_REFILL"];
  process.env["OPENCODE_COMPANION_POOL_REFILL"] = "0";
  t.after(() => {
    if (previous === undefined) delete process.env["OPENCODE_COMPANION_POOL_REFILL"];
    else process.env["OPENCODE_COMPANION_POOL_REFILL"] = previous;
  });
  const repo = await createGitRepo(t, { files: { "README.md": "# repo\n", ".gitignore": ignore } });
  fs.mkdirSync(path.join(repo, "node_modules", "left-pad"), { recursive: true });
  fs.writeFileSync(path.join(repo, "node_modules", "left-pad", "index.js"), "module.exports = 1;\n");
  setConfigValue(repo, ["worktreePool", "size"], size);
  t.after(() => clearPool(repo));
  return repo;
}

test("the pool is off without worktreePool.size and a claim then makes nothing", async (t) => {
  const repo = await pooledRepo(t, { size: 0 });
  assert.equal(poolSize(repo), 0);
  assert.equal(await claimPooledWorktree(repo, path.join(repo, "..", "never"), "opencode/x", "HEAD"), false);
  assert.deepEqual(poolStatus(repo), { size: 0, ready: 0, filling: 0 });
});

test("fill makes ready detached worktrees with node_modules linked and ignored", async (t) => {
  const repo = await pooledRepo(t);
  assert.equal(await fillPool(repo), 2);
  assert.equal(await fillPool(repo), 0);
  assert.deepEqual(poolStatus(repo), { size: 2, ready: 2, filling: 0 });
  const [slot] = fs.readdirSync(poolPaths(repo).ready);
  const dir = path.join(poolPaths(repo).ready, slot ?? "");
  assert.ok(fs.existsSync(path.join(dir, "node_modules", "left-pad", "index.js")));
  assert.equal(await git(dir, "status", "--porcelain"), "");
});

test("a job worktree comes from the pool on its own branch at the base, and discard keeps the repository's node_modules", async (t) => {
  const repo = await pooledRepo(t);
  await fillPool(repo);
  const head = await git(repo, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(repo, "later.txt"), "later\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-q", "-m", "later");
  const worktree = await createJobWorktree(repo, "task-pool1", head);
  assert.equal(poolStatus(repo).ready, 1);
  assert.equal(worktree.base, head);
  assert.equal(await git(worktree.path, "branch", "--show-current"), "opencode/task-pool1");
  assert.equal(await git(worktree.path, "rev-parse", "HEAD"), head);
  assert.equal(fs.existsSync(path.join(worktree.path, "later.txt")), false);
  assert.equal(await git(worktree.path, "status", "--porcelain"), "");
  assert.ok(fs.existsSync(path.join(worktree.path, "node_modules", "left-pad", "index.js")));
  assert.match(await git(repo, "worktree", "list"), /task-pool1/);

  await discardJobWorktree(repo, worktree);
  assert.equal(fs.existsSync(worktree.path), false);
  assert.ok(fs.existsSync(path.join(repo, "node_modules", "left-pad", "index.js")));
  assert.doesNotMatch(await git(repo, "worktree", "list"), /task-pool1/);
});

test("an empty pool falls back to a fresh worktree", async (t) => {
  const repo = await pooledRepo(t, { size: 1 });
  const worktree = await createJobWorktree(repo, "task-cold1");
  assert.equal(await git(worktree.path, "branch", "--show-current"), "opencode/task-cold1");
  assert.equal(fs.existsSync(path.join(worktree.path, "node_modules")), false);
  await discardJobWorktree(repo, worktree);
});

test("node_modules is not linked where git would not ignore it", async (t) => {
  const repo = await pooledRepo(t, { ignore: "*.log\n" });
  const dir = path.join(repo, "..", `${path.basename(repo)}-wt`);
  await git(repo, "worktree", "add", "-q", "--detach", dir, "HEAD");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(await linkSharedModules(repo, dir), false);
  assert.equal(fs.existsSync(path.join(dir, "node_modules")), false);
  assert.equal(await linkSharedModules(path.join(repo, "missing"), dir), false);
  unlinkSharedModules(dir);
  await git(repo, "worktree", "remove", "--force", dir);
});

test("moveWorktree keeps git's admin entry in step and falls back to git for a folder that is not a worktree", async (t) => {
  const repo = await pooledRepo(t);
  const from = path.join(repo, "..", `${path.basename(repo)}-from`);
  const to = path.join(repo, "..", `${path.basename(repo)}-to`);
  t.after(() => fs.rmSync(to, { recursive: true, force: true }));
  await git(repo, "worktree", "add", "-q", "--detach", from, "HEAD");
  const old = new Date(Date.now() - 3_600_000);
  fs.utimesSync(from, old, old);
  assert.equal(await moveWorktree(repo, from, to), true);
  assert.equal(await git(to, "status", "--porcelain"), "");
  assert.match(await git(repo, "worktree", "list", "--porcelain"), new RegExp(path.basename(to)));
  assert.ok(Date.now() - fs.statSync(to).mtimeMs < 60_000);
  assert.equal(await moveWorktree(repo, path.join(repo, "nothing-here"), to), false);
  await git(repo, "worktree", "remove", "--force", to);
});

test("a second filler returns at once while another holds the fill lock", async (t) => {
  const repo = await pooledRepo(t);
  const { fillLock, root } = poolPaths(repo);
  fs.mkdirSync(root, { recursive: true });
  assert.equal(tryAcquireLock(fillLock).kind, "acquired");
  assert.equal(await fillPool(repo), 0);
  releaseLock(fillLock);
});

test("clear waits for a running claim before it removes slots", async (t) => {
  const repo = await pooledRepo(t, { size: 1 });
  await fillPool(repo);
  const { lock } = poolPaths(repo);
  assert.equal(tryAcquireLock(lock).kind, "acquired");
  let cleared = false;
  const clearing = clearPool(repo).then((count) => {
    cleared = true;
    return count;
  });
  await waitFor("clear to take the fill lock", () => fs.existsSync(poolPaths(repo).fillLock));
  await delay(200);
  assert.equal(cleared, false);
  assert.equal(poolStatus(repo).ready, 1);
  releaseLock(lock);
  assert.equal(await clearing, 1);
});

test("the pool command fills, reports and clears", async (t) => {
  const repo = await pooledRepo(t, { size: 1 });
  const layer = Layer.mergeAll(WorktreePoolLive, WorkspaceOnGit);
  const filled = await run(pool(["fill", "--json", "--cwd", repo]), layer);
  assert.deepEqual(JSON.parse(filled.stdout.join("")), { workspace: repo, action: "fill", created: 1, removed: 0, size: 1, ready: 1, filling: 0 });
  const status = await run(pool(["--cwd", repo]), layer);
  assert.deepEqual(status.stdout, ["Worktree pool: 1/1 ready."]);
  const cleared = await run(pool(["clear", "--cwd", repo]), layer);
  assert.deepEqual(cleared.stdout, ["Removed 1 worktree(s).", "Worktree pool: 0/1 ready."]);
});
