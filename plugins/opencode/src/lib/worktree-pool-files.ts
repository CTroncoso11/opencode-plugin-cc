// The synchronous parts of the worktree pool: where its slots are, what it
// holds, and the folder moves and links on disk. src/core/services/WorktreePool.ts
// runs the git commands and the locks.

import fs from "node:fs";
import path from "node:path";
import { getConfig } from "./config.ts";
import { stateRoot } from "./state.ts";

export const SHARED_MODULES = "node_modules";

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

/** The slot folders in `dir`, sorted. */
export const poolSlots = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => path.join(dir, entry.name)).sort();
  } catch {
    return [];
  }
};

export function poolStatus(repo: string): PoolStatus {
  const { ready, filling } = poolPaths(repo);
  return { size: poolSize(repo), ready: poolSlots(ready).length, filling: poolSlots(filling).length };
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
 * `node_modules/` ignore rule only against a folder. False when there is
 * nothing to link or the link cannot be made.
 */
export function linkModules(repo: string, worktree: string): boolean {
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
    return true;
  } catch {
    unlinkSharedModules(worktree);
    return false;
  }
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
 * git: rename the folder, then point its admin entry at the new place. All in
 * one synchronous step, so it is done or undone. False when it cannot be done.
 */
export function renameWorktree(from: string, to: string): boolean {
  try {
    const admin = /^gitdir: (.+)$/m.exec(fs.readFileSync(path.join(from, ".git"), "utf8"))?.[1]?.trim();
    if (!admin || !fs.existsSync(path.join(admin, "gitdir"))) return false;
    fs.renameSync(from, to);
    try {
      fs.writeFileSync(path.join(admin, "gitdir"), `${toGitPath(path.join(to, ".git"))}\n`);
    } catch {
      fs.renameSync(to, from);
      return false;
    }
    touchFolder(to);
    return true;
  } catch {
    return false;
  }
}
