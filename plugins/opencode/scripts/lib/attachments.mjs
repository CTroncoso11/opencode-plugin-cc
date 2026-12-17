// Files and folders attached to a prompt with --file.

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { usageError } from "./errors.mjs";
import { isPathInside } from "./fs.mjs";

export const MAX_ATTACHMENT_BYTES = 2 * 1024 * 1024;

/**
 * Check every --file path and return it as an absolute path. A path must
 * exist, lie inside the workspace and, for a file, be at most 2 MiB.
 * @param {string[]} files - paths as given
 * @param {string} baseDir - the folder relative paths start from
 * @param {string} workspace
 * @returns {string[]}
 */
export function resolveAttachments(files, baseDir, workspace) {
  const root = fs.realpathSync.native(workspace);
  return [...new Set(files.map((file) => {
    const absolute = path.resolve(baseDir, String(file));
    let real;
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


/**
 * A workspace-relative path with forward slashes, for reports.
 * @param {string} workspace
 * @param {string} file
 * @returns {string}
 */
export function displayPath(workspace, file) {
  let root = workspace;
  try {
    root = fs.realpathSync.native(workspace);
  } catch {
    // The workspace path as given.
  }
  return (path.relative(root, file) || ".").split(path.sep).join("/");
}

/**
 * The prompt attachments the V2 API reads from disk.
 * @param {string[]} files - absolute paths
 * @returns {{ uri: string, name: string }[]}
 */
export function promptFiles(files) {
  return files.map((file) => ({ uri: pathToFileURL(file).href, name: path.basename(file) }));
}
