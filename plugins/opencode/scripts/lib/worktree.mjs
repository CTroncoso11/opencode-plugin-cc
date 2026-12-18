// Isolated git worktrees for jobs: create one per job, diff it, merge it
// back into the repository, or throw it away.

import fs from "node:fs";
import path from "node:path";
import { runCommand } from "./process.mjs";
import { snapshotWorktree, diffSnapshots, literalPathspec } from "./git.mjs";
import { resolveRev } from "./git-state.mjs";
import { stateRoot } from "./state.mjs";
import { connect } from "./opencode-server.mjs";

/**
 * @typedef {{ path: string, branch: string, base: string }} JobWorktree
 */

/**
 * Run git and return stdout, or throw with git's own message.
 * @param {string} cwd
 * @param {string[]} args
 * @param {{ input?: string, env?: Record<string, string> }} [opts]
 * @returns {Promise<string>}
 */
async function git(cwd, args, opts = {}) {
  const { stdout, stderr, exitCode } = await runCommand("git", args, { cwd, ...opts });
  if (exitCode !== 0) throw new Error(`git ${args[0]} failed: ${(stderr || stdout).trim()}`);
  return stdout;
}

/**
 * Where a job's worktree lives: in the plugin data dir, never in the repository.
 * @param {string} repo
 * @param {string} jobId
 * @returns {string}
 */
export function jobWorktreePath(repo, jobId) {
  return path.join(stateRoot(repo), "worktrees", jobId);
}

/**
 * Create a worktree on a new branch `opencode/<jobId>` at `base`.
 * Uncommitted changes in the repository are not copied.
 * @param {string} repo - the workspace (git root)
 * @param {string} jobId
 * @param {string} [base] - any commit-ish; recorded as its commit id
 * @returns {Promise<JobWorktree>}
 */
export async function createJobWorktree(repo, jobId, base = "HEAD") {
  const commit = await resolveRev(repo, `${base}^{commit}`);
  if (!commit) throw new Error(`Cannot create a worktree: "${base}" is not a commit in ${repo}.`);
  const worktreePath = jobWorktreePath(repo, jobId);
  const branch = `opencode/${jobId}`;
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  await git(repo, ["worktree", "add", "--quiet", "-b", branch, worktreePath, commit]);
  return { path: worktreePath, branch, base: commit };
}

/**
 * Everything the job changed in its worktree since `base`, committed or not,
 * untracked files included.
 * @param {string} repo
 * @param {JobWorktree} worktree
 * @returns {Promise<{ files: string[], stat: string, patch: string, tree: string }>}
 */
export async function diffJobWorktree(repo, worktree) {
  const tree = await snapshotWorktree(worktree.path);
  if (!tree) throw new Error(`Cannot read the job worktree at ${worktree.path}.`);
  return { ...await snapshotPatch(repo, worktree.base, tree), tree };
}

/**
 * The changes between two commits or trees, with a binary-safe patch.
 * @param {string} repo
 * @param {string} from
 * @param {string} to
 * @param {string[]} [paths] - only these paths
 * @returns {Promise<{ files: string[], stat: string, patch: string }>}
 */
export async function snapshotPatch(repo, from, to, paths) {
  const changes = await diffSnapshots(repo, from, to, paths);
  if (!changes) throw new Error(`Cannot compare ${from} with ${to}.`);
  const { pathspec, env } = literalPathspec(paths);
  const patch = changes.files.length > 0
    ? await git(repo, ["diff", "--binary", "--no-renames", "--full-index", from, to, ...pathspec], { env })
    : "";
  return { ...changes, patch };
}

const APPLY_ERROR = /^error: (?:patch failed: (.+):\d+|(.+?): (?:patch does not apply|already exists in working directory|does not exist in (?:index|working tree)|No such file or directory|does not match index))$/;

/**
 * The files `git apply` could not patch.
 * @param {string} stderr
 * @returns {string[]}
 */
export function parseApplyConflicts(stderr) {
  const files = new Set();
  for (const line of String(stderr).split(/\r?\n/)) {
    const match = APPLY_ERROR.exec(line.trim());
    if (match) files.add(match[1] ?? match[2]);
  }
  return [...files];
}

/**
 * Apply the job's changes to the repository's working tree. Nothing is
 * written unless every file applies cleanly; the index is never touched.
 * @param {string} repo
 * @param {JobWorktree} worktree
 * @returns {Promise<{ applied: boolean, files: string[], conflicts: string[] }>}
 */
export async function applyJobWorktree(repo, worktree) {
  const { files, patch } = await diffJobWorktree(repo, worktree);
  return applyPatch(repo, { files, patch }, { eolSource: worktree.path });
}

/**
 * A file's bytes as a latin1 string (byte-safe), or null when it is missing.
 * @param {string} file
 * @returns {string|null}
 */
function readBytes(file) {
  try {
    return fs.readFileSync(file).toString("latin1");
  } catch {
    return null;
  }
}

/**
 * The line end each line of a text uses; the first one wins for a repeated line.
 * @param {string[]} texts
 * @returns {Map<string, string>} line text -> "\n" or "\r\n"
 */
function lineEnds(texts) {
  const ends = new Map();
  for (const text of texts) {
    for (const [, line, end] of text.matchAll(/([^\n]*?)(\r?\n)/g)) if (!ends.has(line)) ends.set(line, end);
  }
  return ends;
}

/**
 * Undo git's CRLF conversion where a file used LF: the patch comes from
 * snapshot trees, so with core.autocrlf=true git apply writes every line with
 * CRLF, also lines that had LF. A line keeps the line end it had in the file
 * before the apply, or else in the same file under `eolSource`; other lines
 * keep what git wrote.
 * @param {string} repo
 * @param {string[]} files
 * @param {Map<string, string|null>} before - the files' bytes before the apply
 * @param {string|undefined} eolSource
 */
function keepLineEnds(repo, files, before, eolSource) {
  for (const file of files) {
    const references = [before.get(file), eolSource ? readBytes(path.join(eolSource, file)) : null]
      .filter((text) => text !== null && text !== undefined && !text.includes("\0"));
    if (references.length === 0) continue;
    const target = path.join(repo, file);
    const after = readBytes(target);
    if (!after?.includes("\r\n") || after.includes("\0")) continue;
    const ends = lineEnds(references);
    const fixed = after.replace(/([^\n]*?)\r\n/g, (whole, line) => (ends.get(line) === "\n" ? `${line}\n` : whole));
    if (fixed !== after) fs.writeFileSync(target, Buffer.from(fixed, "latin1"));
  }
}

/**
 * Apply a patch to the repository's working tree, or reverse it. Nothing is
 * written unless every file applies cleanly; the index is never touched.
 * Lines keep their LF line ends when git would convert them to CRLF.
 * @param {string} repo
 * @param {{ files: string[], patch: string }} change
 * @param {{ reverse?: boolean, checkOnly?: boolean, eolSource?: string }} [opts] - checkOnly reports conflicts without writing;
 *   eolSource is a folder whose files give the line ends of files new to the repository
 * @returns {Promise<{ applied: boolean, files: string[], conflicts: string[] }>}
 */
export async function applyPatch(repo, { files, patch }, { reverse = false, checkOnly = false, eolSource } = {}) {
  if (files.length === 0) return { applied: !checkOnly, files, conflicts: [] };
  const mode = reverse ? ["--reverse"] : [];
  const steps = [["apply", "--check", "--binary", ...mode, "-"], ...(checkOnly ? [] : [["apply", "--binary", ...mode, "-"]])];
  const keepEol = !checkOnly && !patch.includes("\r\n");
  const before = new Map(keepEol ? files.map((file) => [file, readBytes(path.join(repo, file))]) : []);
  for (const args of steps) {
    const result = await runCommand("git", args, { cwd: repo, input: patch });
    if (result.exitCode !== 0) {
      const conflicts = parseApplyConflicts(result.stderr);
      return { applied: false, files, conflicts: conflicts.length > 0 ? conflicts : files };
    }
  }
  if (keepEol) keepLineEnds(repo, files, before, eolSource);
  return { applied: !checkOnly, files, conflicts: [] };
}

/**
 * Ask a running OpenCode server to let go of a directory it worked in; on
 * Windows the server keeps it open, so it cannot be deleted.
 * @param {string} repo
 * @param {string} directory
 */
async function releaseDirectory(repo, directory) {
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
 * @param {string} repo
 * @param {JobWorktree} worktree
 * @returns {Promise<{ leftover: string|null }>}
 */
export async function discardJobWorktree(repo, worktree) {
  if (fs.existsSync(worktree.path)) await releaseDirectory(repo, worktree.path);
  await runCommand("git", ["worktree", "remove", "--force", worktree.path], { cwd: repo });
  let leftover = null;
  try {
    fs.rmSync(worktree.path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    leftover = worktree.path;
  }
  await runCommand("git", ["worktree", "prune"], { cwd: repo });
  if (worktree.branch) await runCommand("git", ["branch", "-D", worktree.branch], { cwd: repo });
  return { leftover };
}
