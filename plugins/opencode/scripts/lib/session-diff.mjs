// Changed files from OpenCode itself, for folders outside git: the session
// diff, or else the files the session's write tools touched.

import path from "node:path";
import { sessionMessages } from "./usage.mjs";

const PATH_TOOLS = new Set(["write", "edit", "multiedit"]);
const PATCH_TOOLS = new Set(["patch", "apply_patch"]);
const PATCH_FILE = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm;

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
 * Files that completed write, edit and patch tool calls changed, in order.
 * @param {object[]} messages - V2 session messages
 * @param {string} [directory] - absolute paths inside it become relative
 * @returns {string[]}
 */
export function toolChangedFiles(messages, directory) {
  const files = new Set();
  const ordered = [...messages].sort((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0));
  for (const message of ordered) {
    if (message.type !== "assistant" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part?.type !== "tool" || part.state?.status !== "completed") continue;
      const name = part.name ?? part.tool;
      const input = part.state.input ?? {};
      if (PATH_TOOLS.has(name)) {
        const file = input.path ?? input.filePath ?? input.file_path;
        if (typeof file === "string" && file) files.add(relativeTo(directory, file));
      } else if (PATCH_TOOLS.has(name)) {
        const patch = String(input.patch ?? input.patchText ?? input.input ?? "");
        for (const match of patch.matchAll(PATCH_FILE)) files.add(relativeTo(directory, match[1].trim()));
      }
    }
  }
  return [...files];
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
 * @returns {Promise<{ files: string[], stat: string|null }|null>} null when the server cannot tell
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
      if (entries.length) return { files: entries.map((e) => e.file), stat: formatDiffStat(entries) };
    } catch {
      // Fall back to the tool calls.
    }
  }
  return { files: toolChangedFiles(window, directory), stat: null };
}
