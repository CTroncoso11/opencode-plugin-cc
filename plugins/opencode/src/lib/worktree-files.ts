// The synchronous and pure parts of job worktrees: where they live, how the
// refs of their snapshots are named, and how a patch is read and its line
// ends kept. src/core/services/Worktree.ts runs the git commands.

import fs from "node:fs";
import path from "node:path";
import { stateRoot } from "./state.ts";

/** Where a job's worktree lives: in the plugin data dir, never in the repository. */
export function jobWorktreePath(repo: string, jobId: string): string {
  return path.join(stateRoot(repo), "worktrees", jobId);
}

export const LEGACY_SNAPSHOT_REFS = "refs/opencode/jobs";

/**
 * Where a workspace pins its job snapshots. Linked worktrees of one
 * repository share refs but each has its own job state, so the refs are
 * kept apart by the same hash that names the workspace's state folder.
 */
export function snapshotRefRoot(workspace: string): string {
  return `refs/opencode/${path.basename(stateRoot(workspace))}/jobs`;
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

/** A file's bytes as a latin1 string (byte-safe), or null when it is missing. */
export function readBytes(file: string): string | null {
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
export function keepLineEnds(repo: string, files: ReadonlyArray<string>, before: ReadonlyMap<string, string | null>, eolSource: string | undefined): void {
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
export function crlfFiles(patch: string, files: ReadonlyArray<string>): Set<string> {
  const sections = patch.split(/^(?=diff --git )/m).filter((section) => section.includes("\r\n"));
  return new Set(files.filter((file) => sections.some((section) => section.startsWith(`diff --git a/${file} `))));
}
