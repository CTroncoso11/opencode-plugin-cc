// A pool of ready job worktrees (`worktreePool.size`), so --isolate, fanout
// and best-of start without a full checkout. A slot is a detached worktree in
// <state>/pool/ready/<id> with the repository's node_modules linked in. A job
// takes a slot with `git worktree move` and checks out its branch there,
// which only rewrites the files that differ; then the pool refills in the
// background. Promise-based like lib/worktree.ts, which calls it from
// createJobWorktree for lib/isolation.ts and the Worktree service alike.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getConfig } from "./config.ts";
import { lockRetryDelayMs, releaseLock, tryAcquireLock } from "./file-lock.ts";
import { entryArgs } from "./plugin-paths.ts";
import { runCommand, spawnOrphan } from "./process.ts";
import { stateRoot } from "./state.ts";

export const SHARED_MODULES = "node_modules";
const REFILL_ENV = "OPENCODE_COMPANION_POOL_REFILL";

export interface PoolPaths {
  readonly root: string;
  readonly ready: string;
  readonly filling: string;
  readonly lock: string;
  readonly fillLock: string;
}

export interface PoolStatus {
  readonly size: number;
  readonly ready: number;
  readonly filling: number;
}

export function poolPaths(repo: string): PoolPaths {
  const root = path.join(stateRoot(repo), "pool");
  return { root, ready: path.join(root, "ready"), filling: path.join(root, "filling"), lock: path.join(root, "claim.lock"), fillLock: path.join(root, "fill.lock") };
}

/** `worktreePool.size` of the workspace; 0 (off) when the settings cannot be read. */
export function poolSize(repo: string): number {
  try {
    return getConfig(repo).worktreePool.size ?? 0;
  } catch {
    return 0;
  }
}

const slots = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => path.join(dir, entry.name)).sort();
  } catch {
    return [];
  }
};

async function git(cwd: string, args: ReadonlyArray<string>): Promise<boolean> {
  return (await runCommand("git", [...args], { cwd })).exitCode === 0;
}

const isLink = (file: string): boolean => {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
};

/**
 * Remove the linked node_modules from a worktree folder without touching the
 * repository's copy: a junction (Windows) is unlinked, a folder of links
 * loses its links. Call it before anything deletes the folder recursively.
 */
export function unlinkSharedModules(worktree: string): void {
  const modules = path.join(worktree, SHARED_MODULES);
  try {
    if (isLink(modules)) {
      fs.unlinkSync(modules);
      return;
    }
    if (!fs.existsSync(path.join(modules, ".opencode-linked"))) return;
    fs.rmSync(modules, { recursive: true, force: true });
  } catch {
    // Already gone.
  }
}

/**
 * Link the repository's node_modules into a worktree: a junction on Windows;
 * elsewhere a real folder of links to each package, because git matches a
 * `node_modules/` ignore rule only against a folder. Kept only when git
 * ignores it in the worktree, so it never shows up as a change.
 */
export async function linkSharedModules(repo: string, worktree: string): Promise<boolean> {
  const source = path.join(repo, SHARED_MODULES);
  const target = path.join(worktree, SHARED_MODULES);
  if (!fs.existsSync(source) || fs.existsSync(target)) return false;
  try {
    if (process.platform === "win32") fs.symlinkSync(source, target, "junction");
    else {
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, ".opencode-linked"), "");
      for (const entry of fs.readdirSync(source)) fs.symlinkSync(path.join(source, entry), path.join(target, entry));
    }
  } catch {
    unlinkSharedModules(worktree);
    return false;
  }
  if (await git(worktree, ["check-ignore", "-q", SHARED_MODULES])) return true;
  unlinkSharedModules(worktree);
  return false;
}

/** Remove a slot: its links first, then the worktree and the folder. */
async function removeSlot(repo: string, slot: string): Promise<void> {
  unlinkSharedModules(slot);
  await git(repo, ["worktree", "remove", "--force", slot]);
  fs.rmSync(slot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

export function poolStatus(repo: string): PoolStatus {
  const { ready, filling } = poolPaths(repo);
  return { size: poolSize(repo), ready: slots(ready).length, filling: slots(filling).length };
}

/**
 * Create ready slots at HEAD until the pool holds `size`. One filler at a
 * time; a second call returns at once. Slots a killed filler left half made
 * are removed first. The number of slots created.
 */
export async function fillPool(repo: string, size = poolSize(repo)): Promise<number> {
  const paths = poolPaths(repo);
  fs.mkdirSync(paths.root, { recursive: true });
  if (tryAcquireLock(paths.fillLock).kind !== "acquired") return 0;
  let created = 0;
  try {
    for (const slot of slots(paths.filling)) await removeSlot(repo, slot);
    await git(repo, ["worktree", "prune"]);
    while (slots(paths.ready).length < size) {
      const slot = path.join(paths.filling, crypto.randomUUID().slice(0, 8));
      fs.mkdirSync(paths.filling, { recursive: true });
      if (!await git(repo, ["worktree", "add", "--quiet", "--detach", slot, "HEAD"])) break;
      await linkSharedModules(repo, slot);
      fs.mkdirSync(paths.ready, { recursive: true });
      if (!await moveWorktree(repo, slot, path.join(paths.ready, path.basename(slot)))) {
        await removeSlot(repo, slot);
        break;
      }
      created += 1;
    }
  } finally {
    releaseLock(paths.fillLock);
  }
  return created;
}

/** Remove every slot; how many were removed. */
export async function clearPool(repo: string): Promise<number> {
  const { ready, filling } = poolPaths(repo);
  const all = [...slots(ready), ...slots(filling)];
  for (const slot of all) await removeSlot(repo, slot);
  await git(repo, ["worktree", "prune"]);
  return all.length;
}

const toGitPath = (file: string): string => path.resolve(file).split(path.sep).join("/");

/** Make the folder's mtime the move time: a claimed slot keeps its old creation time otherwise, and prune reads it as the age of the job's worktree. */
function touchFolder(folder: string): void {
  try {
    const now = new Date();
    fs.utimesSync(folder, now, now);
  } catch {
    // The old time only makes the worktree look older to prune.
  }
}

/**
 * Move a worktree folder the way `git worktree move` does, without starting
 * git: rename the folder, then point its admin entry at the new place. A
 * failure is retried with `git worktree move`.
 */
export async function moveWorktree(repo: string, from: string, to: string): Promise<boolean> {
  try {
    const admin = /^gitdir: (.+)$/m.exec(fs.readFileSync(path.join(from, ".git"), "utf8"))?.[1]?.trim();
    if (!admin || !fs.existsSync(path.join(admin, "gitdir"))) throw new Error("no worktree admin entry");
    fs.renameSync(from, to);
    try {
      fs.writeFileSync(path.join(admin, "gitdir"), `${toGitPath(path.join(to, ".git"))}\n`);
    } catch (error) {
      fs.renameSync(to, from);
      throw error;
    }
    touchFolder(to);
    return true;
  } catch {
    return fs.existsSync(from) && await git(repo, ["worktree", "move", from, to]);
  }
}

const CLAIM_TRIES = 40;

/** The claim lock, waited for briefly: a claim holds it only while it moves one slot. */
async function claimLock(lock: string): Promise<boolean> {
  for (let attempt = 0; attempt < CLAIM_TRIES; attempt += 1) {
    if (tryAcquireLock(lock).kind === "acquired") return true;
    await delay(lockRetryDelayMs());
  }
  return false;
}

/** Take one ready slot and move it to `target`, under the claim lock; null when there is none. */
async function takeSlot(repo: string, target: string): Promise<string | null> {
  const paths = poolPaths(repo);
  if (slots(paths.ready).length === 0 || !await claimLock(paths.lock)) return null;
  try {
    for (const slot of slots(paths.ready)) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (await moveWorktree(repo, slot, target)) return target;
      await removeSlot(repo, slot);
    }
    return null;
  } finally {
    releaseLock(paths.lock);
  }
}

/** Start `pool fill` in the background, unless OPENCODE_COMPANION_POOL_REFILL=0. */
export function refillInBackground(repo: string): void {
  if (process.env[REFILL_ENV] === "0") return;
  spawnOrphan(process.execPath, entryArgs("opencode-companion.mjs", ["pool", "fill", "--cwd", repo]), { cwd: repo }).catch(() => undefined);
}

/**
 * Turn a pooled slot into the job worktree at `target` on a new branch at
 * `commit`. False when the pool is off or empty, or the slot cannot be used:
 * the caller then makes the worktree the usual way.
 */
export async function claimPooledWorktree(repo: string, target: string, branch: string, commit: string): Promise<boolean> {
  if (poolSize(repo) <= 0) return false;
  const claimed = await takeSlot(repo, target);
  if (!claimed) {
    refillInBackground(repo);
    return false;
  }
  const ready = await git(target, ["checkout", "--quiet", "--force", "-B", branch, commit]);
  refillInBackground(repo);
  if (ready) return true;
  await removeSlot(repo, target);
  return false;
}
