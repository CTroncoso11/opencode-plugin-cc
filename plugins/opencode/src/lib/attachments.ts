// Files and folders attached to a prompt with --file.

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { usageError } from "./errors.ts";
import { isPathInside, realPathOrResolved, relativeDisplayPath } from "./fs.ts";

export const MAX_ATTACHMENT_BYTES = 2 * 1024 * 1024;

export interface PromptFile {
  readonly uri: string;
  readonly name: string;
}

/**
 * Check every --file path and return it as an absolute path. A path must
 * exist, lie inside the workspace and, for a file, be at most 2 MiB.
 * Relative paths start from `baseDir`.
 */
export function resolveAttachments(files: ReadonlyArray<string>, baseDir: string, workspace: string): string[] {
  const root = fs.realpathSync.native(workspace);
  return [...new Set(files.map((file) => {
    const absolute = path.resolve(baseDir, file);
    let real: string;
    try {
      real = fs.realpathSync.native(absolute);
    } catch {
      throw usageError(`--file ${file}: no such file or folder.`);
    }
    if (!isPathInside(root, real)) throw usageError(`--file ${file} is outside the workspace ${workspace}.`);
    const stat = fs.statSync(real);
    if (!stat.isFile() && !stat.isDirectory()) throw usageError(`--file ${file} is not a file or folder.`);
    if (stat.isFile() && stat.size > MAX_ATTACHMENT_BYTES) {
      throw usageError(`--file ${file} is larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MiB; reference it by path in the prompt instead.`);
    }
    return real;
  }))];
}

/** A workspace-relative path with forward slashes, for reports. */
export function displayPath(workspace: string, file: string): string {
  return relativeDisplayPath(realPathOrResolved(workspace), file);
}

/** The prompt attachments the V2 API reads from disk, for absolute paths. */
export function promptFiles(files: ReadonlyArray<string>): PromptFile[] {
  return files.map((file) => ({ uri: pathToFileURL(file).href, name: path.basename(file) }));
}
