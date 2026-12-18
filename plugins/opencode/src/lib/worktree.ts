// Isolated git worktrees for jobs: create one per job, diff it, merge it
// back into the repository, or throw it away. The snapshots that undo and
// apply need are pinned under refs, so `git gc` keeps them.

import fs from "node:fs";
import path from "node:path";
import type {
  ApplyPatchOptions, ApplyResult, DiscardResult, JobWorktreeDiff, PatchChange, SnapshotObjects, SnapshotPatch, WorktreeInfo,
} from "../core/domain/worktree.ts";
import { diffSnapshots, literalPathspec, snapshotWorktree } from "./git.ts";
import { resolveRev } from "./git-state.ts";
import { connect } from "./opencode-server.ts";
import { runCommand, type RunOptions } from "./process.ts";
import { stateRoot } from "./state.ts";

export type { WorktreeInfo as JobWorktree };

/** Run git and return stdout, or throw with git's own message. */
async function git(cwd: string, args: string[], opts: Omit<RunOptions, "cwd"> = {}): Promise<string> {
  const { stdout, stderr, exitCode } = await runCommand("git", args, { cwd, ...opts });
  if (exitCode !== 0) throw new Error(`git ${args[0]} failed: ${(stderr || stdout).trim()}`);
  return stdout;
}

/** Where a job's worktree lives: in the plugin data dir, never in the repository. */
export function jobWorktreePath(repo: string, jobId: string): string {
  return path.join(stateRoot(repo), "worktrees", jobId);
}

/**
 * Create a worktree on a new branch `opencode/<jobId>` at `base` (any
 * commit-ish, recorded as its commit id). Uncommitted changes in the
 * repository are not copied.
 */
export async function createJobWorktree(repo: string, jobId: string, base = "HEAD"): Promise<WorktreeInfo> {
  const commit = await resolveRev(repo, `${base}^{commit}`);
  if (!commit) throw new Error(`Cannot create a worktree: "${base}" is not a commit in ${repo}.`);
  const worktreePath = jobWorktreePath(repo, jobId);
  const branch = `opencode/${jobId}`;
  const pool = await import("./worktree-pool.ts");
  if (await pool.claimPooledWorktree(repo, worktreePath, branch, commit)) return { path: worktreePath, branch, base: commit };
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  await git(repo, ["worktree", "add", "--quiet", "-b", branch, worktreePath, commit]);
  return { path: worktreePath, branch, base: commit };
}

/** Everything the job changed in its worktree since `base`, committed or not, untracked files included. */
export async function diffJobWorktree(repo: string, worktree: WorktreeInfo): Promise<JobWorktreeDiff> {
  const tree = await snapshotWorktree(worktree.path);
  if (!tree) throw new Error(`Cannot read the job worktree at ${worktree.path}.`);
  return { ...await snapshotPatch(repo, worktree.base, tree), tree };
}

/** The changes between two commits or trees, optionally only some paths, with a binary-safe patch. */
export async function snapshotPatch(repo: string, from: string, to: string, paths?: ReadonlyArray<string>): Promise<SnapshotPatch> {
  const changes = await diffSnapshots(repo, from, to, paths);
  if (!changes) throw new Error(`Cannot compare ${from} with ${to}.`);
  const { pathspec, env } = literalPathspec(paths);
  const patch = changes.files.length > 0
    ? await git(repo, ["diff", "--binary", "--no-renames", "--full-index", from, to, ...pathspec], { env })
    : "";
  return { ...changes, patch };
}

const APPLY_ERROR = /^error: (?:patch failed: (.+):\d+|(.+?): (?:patch does not apply|already exists in working directory|does not exist in (?:index|working tree)|No such file or directory|does not match index))$/;

/** The files `git apply` could not patch. */
export function parseApplyConflicts(stderr: string): string[] {
  const files = new Set<string>();
  for (const line of String(stderr).split(/\r?\n/)) {
    const match = APPLY_ERROR.exec(line.trim());
    const file = match?.[1] ?? match?.[2];
    if (file) files.add(file);
  }
  return [...files];
}

/**
 * Apply the job's changes to the repository's working tree. Nothing is
 * written unless every file applies cleanly; the index is never touched.
 */
export async function applyJobWorktree(repo: string, worktree: WorktreeInfo): Promise<ApplyResult> {
  const { files, patch } = await diffJobWorktree(repo, worktree);
  return applyPatch(repo, { files, patch }, { eolSource: worktree.path });
}

/** A file's bytes as a latin1 string (byte-safe), or null when it is missing. */
function readBytes(file: string): string | null {
  try {
    return fs.readFileSync(file).toString("latin1");
  } catch {
    return null;
  }
}

/** The line end ("\n" or "\r\n") each line of a text uses; the first one wins for a repeated line. */
function lineEnds(texts: ReadonlyArray<string>): Map<string, string> {
  const ends = new Map<string, string>();
  for (const text of texts) {
    for (const [, line = "", end = ""] of text.matchAll(/([^\n]*?)(\r?\n)/g)) if (!ends.has(line)) ends.set(line, end);
  }
  return ends;
}

/**
 * Undo git's CRLF conversion where a file used LF: the patch comes from
 * snapshot trees, so with core.autocrlf=true git apply writes every line with
 * CRLF, also lines that had LF. A line keeps the line end it had in the file
 * before the apply, or else in the same file under `eolSource`; other lines
 * keep what git wrote.
 */
function keepLineEnds(repo: string, files: ReadonlyArray<string>, before: ReadonlyMap<string, string | null>, eolSource: string | undefined): void {
  for (const file of files) {
    const references = [before.get(file), eolSource ? readBytes(path.join(eolSource, file)) : null]
      .filter((text): text is string => typeof text === "string" && !text.includes("\0"));
    if (references.length === 0) continue;
    const target = path.join(repo, file);
    const after = readBytes(target);
    if (!after?.includes("\r\n") || after.includes("\0")) continue;
    const ends = lineEnds(references);
    const fixed = after.replace(/([^\n]*?)\r\n/g, (whole: string, line: string) => (ends.get(line) === "\n" ? `${line}\n` : whole));
    if (fixed !== after) fs.writeFileSync(target, Buffer.from(fixed, "latin1"));
  }
}

/** The files whose part of the patch holds CRLF text: git writes those as the patch has them. */
function crlfFiles(patch: string, files: ReadonlyArray<string>): Set<string> {
  const sections = patch.split(/^(?=diff --git )/m).filter((section) => section.includes("\r\n"));
  return new Set(files.filter((file) => sections.some((section) => section.startsWith(`diff --git a/${file} `))));
}

/**
 * Apply a patch to the repository's working tree, or reverse it. Nothing is
 * written unless every file applies cleanly; the index is never touched.
 * Lines keep their LF line ends when git would convert them to CRLF.
 */
export async function applyPatch(
  repo: string,
  { files, patch }: PatchChange,
  { reverse = false, checkOnly = false, eolSource }: ApplyPatchOptions = {},
): Promise<ApplyResult> {
  if (files.length === 0) return { applied: !checkOnly, files, conflicts: [] };
  const mode = reverse ? ["--reverse"] : [];
  const steps = [["apply", "--check", "--binary", ...mode, "-"], ...(checkOnly ? [] : [["apply", "--binary", ...mode, "-"]])];
  const crlf = crlfFiles(patch, files);
  const lfFiles = checkOnly ? [] : files.filter((file) => !crlf.has(file));
  const before = new Map(lfFiles.map((file) => [file, readBytes(path.join(repo, file))] as const));
  for (const args of steps) {
    const result = await runCommand("git", args, { cwd: repo, input: patch });
    if (result.exitCode !== 0) {
      const conflicts = parseApplyConflicts(result.stderr);
      return { applied: false, files, conflicts: conflicts.length > 0 ? conflicts : files };
    }
  }
  keepLineEnds(repo, lfFiles, before, eolSource);
  return { applied: !checkOnly, files, conflicts: [] };
}

/**
 * Ask a running OpenCode server to let go of a directory it worked in; on
 * Windows the server keeps it open, so it cannot be deleted.
 */
async function releaseDirectory(repo: string, directory: string): Promise<void> {
  try {
    const client = await connect({ start: false, cwd: repo });
    await client.releaseDirectory(directory);
  } catch {
    // No server, or it never opened the directory.
  }
}

/**
 * Remove the job's worktree and its branch. Missing pieces are ignored. A
 * folder another process still holds open is left behind, and returned.
 */
export async function discardJobWorktree(repo: string, worktree: WorktreeInfo): Promise<DiscardResult> {
  if (fs.existsSync(worktree.path)) await releaseDirectory(repo, worktree.path);
  (await import("./worktree-pool.ts")).unlinkSharedModules(worktree.path);
  await runCommand("git", ["worktree", "remove", "--force", worktree.path], { cwd: repo });
  let leftover: string | null = null;
  try {
    fs.rmSync(worktree.path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    leftover = worktree.path;
  }
  await runCommand("git", ["worktree", "prune"], { cwd: repo });
  if (worktree.branch) await runCommand("git", ["branch", "-D", worktree.branch], { cwd: repo });
  return { leftover };
}

/** Whether the worktree folder or its branch still exists. */
export async function worktreeExists(repo: string, worktree: WorktreeInfo): Promise<boolean> {
  if (fs.existsSync(worktree.path)) return true;
  if (!worktree.branch) return false;
  const { exitCode } = await runCommand("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${worktree.branch}`], { cwd: repo });
  return exitCode === 0;
}

const LEGACY_SNAPSHOT_REFS = "refs/opencode/jobs";

/**
 * Where a workspace pins its job snapshots. Linked worktrees of one
 * repository share refs but each has its own job state, so the refs are
 * kept apart by the same hash that names the workspace's state folder.
 */
export function snapshotRefRoot(workspace: string): string {
  return `refs/opencode/${path.basename(stateRoot(workspace))}/jobs`;
}

/**
 * Keep snapshot objects reachable, so `git gc` never prunes what undo and
 * apply need. Each job gets refs under <snapshotRefRoot>/<id>/.
 */
export async function pinSnapshots(workspace: string, jobId: string, objects: SnapshotObjects): Promise<void> {
  const lines = Object.entries(objects)
    .filter(([, id]) => id)
    .map(([name, id]) => `update ${snapshotRefRoot(workspace)}/${jobId}/${name} ${id}\n`);
  if (lines.length > 0) await runCommand("git", ["update-ref", "--stdin"], { cwd: workspace, input: lines.join("") });
}

/** The job ids that have pinned snapshot refs under `root`, with their ref names. */
export async function pinnedRefs(workspace: string, root: string): Promise<Map<string, string[]>> {
  const { stdout, exitCode } = await runCommand("git", ["for-each-ref", "--format=%(refname)", `${root}/`], { cwd: workspace });
  const byJob = new Map<string, string[]>();
  if (exitCode !== 0) return byJob;
  for (const ref of stdout.split(/\r?\n/).filter(Boolean)) {
    const jobId = ref.slice(root.length + 1).split("/")[0] ?? "";
    byJob.set(jobId, [...(byJob.get(jobId) ?? []), ref]);
  }
  return byJob;
}

/** Delete refs in one git call. */
export async function deleteRefs(workspace: string, refs: ReadonlyArray<string>): Promise<void> {
  if (refs.length > 0) await runCommand("git", ["update-ref", "--stdin"], { cwd: workspace, input: refs.map((ref) => `delete ${ref}\n`).join("") });
}

/**
 * Drop the snapshot refs of some jobs of this workspace, also those an
 * earlier build pinned under the shared refs/opencode/jobs/.
 */
export async function unpinSnapshots(workspace: string, jobIds: ReadonlyArray<string>): Promise<void> {
  if (jobIds.length === 0) return;
  const refs: string[] = [];
  for (const root of [snapshotRefRoot(workspace), LEGACY_SNAPSHOT_REFS]) {
    const byJob = await pinnedRefs(workspace, root);
    refs.push(...jobIds.flatMap((id) => byJob.get(id) ?? []));
  }
  await deleteRefs(workspace, refs);
}

/** The files git ignores, which snapshots do not hold. */
export async function ignoredFiles(workspace: string, files: ReadonlyArray<string>): Promise<string[]> {
  if (files.length === 0) return [];
  const { stdout } = await runCommand("git", ["check-ignore", "-z", "--stdin"], { cwd: workspace, input: files.join("\0") });
  return stdout.split("\0").filter(Boolean);
}
