// What a job changed: git snapshots in a repository; outside git, OpenCode's
// session diff, or else the files and lines the session's write tools touched.

import path from "node:path";
import { worktreeChanges } from "./git.mjs";
import { sessionMessages } from "./usage.mjs";

const PATH_TOOLS = new Set(["write", "edit", "multiedit"]);
const PATCH_TOOLS = new Set(["patch", "apply_patch"]);
const PATCH_FILE = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm;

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
    if (/^(Index: |diff |=+$|\*\*\* )/.test(line)) inHunk = false;
    else if (line.startsWith("@@")) inHunk = true;
    else if (inHunk && /^[+-]/.test(line)) count++;
  }
  return count;
}

/**
 * Format per-file line counts like `git diff --stat`.
 * @param {{ file: string, additions?: number, deletions?: number }[]} entries
 * @returns {string}
 */
export function formatDiffStat(entries) {
  const width = Math.max(...entries.map((e) => e.file.length));
  const lines = entries.map((e) => ` ${e.file.padEnd(width)} | +${e.additions ?? 0} -${e.deletions ?? 0}`);
  const additions = entries.reduce((sum, e) => sum + (e.additions ?? 0), 0);
  const deletions = entries.reduce((sum, e) => sum + (e.deletions ?? 0), 0);
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const totals = [plural(entries.length, "file") + " changed"];
  if (additions) totals.push(`${plural(additions, "insertion")}(+)`);
  if (deletions) totals.push(`${plural(deletions, "deletion")}(-)`);
  return [...lines, ` ${totals.join(", ")}`].join("\n");
}

function relativeTo(directory, file) {
  if (!directory || !path.isAbsolute(file)) return file.replace(/\\/g, "/");
  const relative = path.relative(directory, file);
  return (relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative : file).replace(/\\/g, "/");
}

/**
 * The files and line counts one completed write, edit or patch tool call changed.
 * @param {object} part - a V2 tool part
 * @returns {[string, number][]}
 */
function toolPartChanges(part) {
  const name = part.name ?? part.tool;
  const input = part.state.input ?? {};
  const patched = part.state.metadata?.files;
  if (Array.isArray(patched) && patched.length > 0) {
    return patched.map((entry) => [entry.file ?? entry.path, entry.patch ? patchLines(entry.patch) : 0]);
  }
  if (PATH_TOOLS.has(name)) {
    const file = input.path ?? input.filePath ?? input.file_path;
    return [[file, countLines(input.content) + countLines(input.oldString) + countLines(input.newString)]];
  }
  const patch = String(input.patch ?? input.patchText ?? input.input ?? "");
  const files = [...patch.matchAll(PATCH_FILE)].map((match) => match[1].trim());
  return files.map((file, index) => [file, index === 0 ? patchLines(patch) : 0]);
}

/**
 * Files (in the order they were first changed) and lines that completed
 * write, edit and patch tool calls changed. Shell commands are not seen.
 * @param {object[]} messages - V2 session messages
 * @param {string} [directory] - absolute paths inside it become relative
 * @returns {{ files: string[], stat: null, lines: number }}
 */
export function toolChanges(messages, directory) {
  const perFile = new Map();
  const ordered = [...messages].sort((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0));
  for (const message of ordered) {
    if (message.type !== "assistant" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part?.type !== "tool" || part.state?.status !== "completed") continue;
      const name = part.name ?? part.tool;
      if (!PATH_TOOLS.has(name) && !PATCH_TOOLS.has(name)) continue;
      for (const [file, lines] of toolPartChanges(part)) {
        if (typeof file !== "string" || !file) continue;
        const key = relativeTo(directory, file);
        perFile.set(key, (perFile.get(key) ?? 0) + lines);
      }
    }
  }
  return { files: [...perFile.keys()], stat: null, lines: [...perFile.values()].reduce((sum, n) => sum + n, 0) };
}

/**
 * Files that completed write, edit and patch tool calls changed, in order.
 * @param {object[]} messages - V2 session messages
 * @param {string} [directory]
 * @returns {string[]}
 */
export function toolChangedFiles(messages, directory) {
  return toolChanges(messages, directory).files;
}

/**
 * The first and last user turns among session messages, for session.diff.
 * @param {object[]} messages
 * @returns {{ from: string, to: string }|null}
 */
export function turnRange(messages) {
  const turns = messages
    .filter((message) => message.type === "user" && message.id)
    .sort((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0));
  return turns.length ? { from: turns[0].id, to: turns.at(-1).id } : null;
}

/**
 * The files a session changed since `sinceMs`: session.diff over the user
 * turns in that window when it lists any, else the files its write tools
 * touched (OpenCode keeps no diff outside git). Without a range session.diff
 * covers only the last turn, so the range is always given.
 * @param {{ getSessionDiff: Function, getMessagePage: Function }} client
 * @param {string} sessionId
 * @param {{ directory?: string, sinceMs?: number, messages?: object[] }} [options] - `messages` (the window's messages) saves a second read
 * @returns {Promise<JobChanges|null>} null when the server cannot tell
 */
export async function sessionDiffChanges(client, sessionId, { directory, sinceMs = 0, messages } = {}) {
  let window = messages;
  if (!window) {
    try {
      window = await sessionMessages(client, sessionId, sinceMs);
    } catch {
      return null;
    }
  }
  const range = turnRange(window);
  if (range) {
    try {
      const entries = (await client.getSessionDiff(sessionId, range) ?? []).filter((e) => e?.file);
      if (entries.length) {
        return {
          files: entries.map((e) => e.file),
          stat: formatDiffStat(entries),
          lines: entries.reduce((sum, e) => sum + (e.additions ?? 0) + (e.deletions ?? 0), 0),
          source: "session",
        };
      }
    } catch {
      // Fall back to the tool calls.
    }
  }
  return { ...toolChanges(window, directory), source: "tools" };
}

/**
 * Files and lines a job changed. With a snapshot from snapshotWorktree the
 * answer comes from git; outside git from sessionDiffChanges.
 * @param {{ directory: string, before?: string|null, client?: object, sessionId?: string, sinceMs?: number, messages?: object[] }} where
 * @returns {Promise<JobChanges|null>} null when it cannot be known
 */
export async function jobChanges({ directory, before, client, sessionId, sinceMs = 0, messages }) {
  if (before) {
    const changes = await worktreeChanges(directory, before);
    return changes ? { ...changes, source: "git" } : null;
  }
  if (!client || !sessionId) return null;
  return sessionDiffChanges(client, sessionId, { directory, sinceMs, messages });
}
