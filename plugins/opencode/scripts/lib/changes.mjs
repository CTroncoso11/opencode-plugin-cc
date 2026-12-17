// What a job changed: git snapshots in a repository; outside git, OpenCode's
// session diff, or else the session's edit and write tool calls.

import path from "node:path";
import { worktreeChanges } from "./git.mjs";
import { sessionMessages } from "./usage.mjs";

const EDIT_TOOLS = new Set(["write", "edit", "multiedit", "patch", "apply_patch"]);

/**
 * @typedef {{ files: string[], stat: string|null, lines: number, source: "git"|"session"|"tools" }} JobChanges
 */

const countLines = (text) => (typeof text === "string" && text ? text.replace(/\r?\n$/, "").split(/\r?\n/).length : 0);

/**
 * Added plus removed lines of a unified diff.
 * @param {string} patch
 * @returns {number}
 */
export function patchLines(patch) {
  let inHunk = false;
  let count = 0;
  for (const line of String(patch).split(/\r?\n/)) {
    if (/^(Index: |diff |=+$)/.test(line)) inHunk = false;
    else if (line.startsWith("@@")) inHunk = true;
    else if (inHunk && /^[+-]/.test(line)) count++;
  }
  return count;
}

function relativeTo(directory, file) {
  const relative = path.isAbsolute(file) ? path.relative(directory, file) : file;
  return relative.replace(/\\/g, "/");
}

/**
 * Files and lines changed by the completed edit and write tool calls of
 * session messages. Changes made by shell commands are not seen.
 * @param {object[]} messages - V2 session messages
 * @param {string} directory - the folder OpenCode worked in
 * @returns {{ files: string[], stat: null, lines: number }}
 */
export function toolChanges(messages, directory) {
  const perFile = new Map();
  for (const message of messages) {
    for (const part of message.content ?? []) {
      if (part?.type !== "tool" || !EDIT_TOOLS.has(part.name ?? part.tool) || part.state?.status !== "completed") continue;
      const input = part.state.input ?? {};
      const patched = part.state.metadata?.files;
      const entries = Array.isArray(patched) && patched.length > 0
        ? patched.map((entry) => [entry.file ?? entry.path, entry.patch ? patchLines(entry.patch) : 0])
        : [[input.path ?? input.filePath, countLines(input.content) + countLines(input.oldString) + countLines(input.newString)]];
      for (const [file, lines] of entries) {
        if (!file) continue;
        const key = relativeTo(directory, String(file));
        perFile.set(key, (perFile.get(key) ?? 0) + lines);
      }
    }
  }
  return {
    files: [...perFile.keys()].sort(),
    stat: null,
    lines: [...perFile.values()].reduce((sum, lines) => sum + lines, 0),
  };
}

/**
 * Files and lines a job changed. With a snapshot from snapshotWorktree the
 * answer comes from git. Outside git it comes from OpenCode's session diff
 * and, when that is empty, from the session's edit and write tool calls.
 * @param {{ directory: string, before?: string|null, client?: object, sessionId?: string, sinceMs?: number }} where
 * @returns {Promise<JobChanges|null>} null when it cannot be known
 */
export async function jobChanges({ directory, before, client, sessionId, sinceMs = 0 }) {
  if (before) {
    const changes = await worktreeChanges(directory, before);
    return changes ? { ...changes, source: "git" } : null;
  }
  if (!client || !sessionId) return null;
  const diff = (await client.getSessionDiff(sessionId).catch(() => null)) ?? [];
  if (diff.length > 0) {
    return {
      files: diff.map((entry) => entry.file).filter(Boolean),
      stat: null,
      lines: diff.reduce((sum, entry) => sum + (entry.additions ?? 0) + (entry.deletions ?? 0), 0),
      source: "session",
    };
  }
  return { ...toolChanges(await sessionMessages(client, sessionId, sinceMs), directory), source: "tools" };
}
