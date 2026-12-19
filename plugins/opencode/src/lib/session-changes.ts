// What a job changed, as far as its session messages say: the files and lines
// the session's write tools touched, and the shape of OpenCode's session diff.
// Reading them is src/core/job-changes.ts.

import path from "node:path";
import type { MessagePager, UsageMessage } from "./usage.ts";
import type { JobChanges } from "../core/domain/job.ts";
import { isRecord, numberOrNull, recordOf, type JsonRecord } from "./json.ts";

export type { JobChanges };

/** A client that reads a session's message pages. */
export type MessageClient = MessagePager<UsageMessage>;

/** The diff range of session.diff: the first and last user turn. */
export interface TurnRange {
  readonly from: string;
  readonly to: string;
}

/** A client that also reads OpenCode's session diff. */
export interface SessionDiffClient extends MessageClient {
  readonly getSessionDiff: (sessionID: string, range: TurnRange) => Promise<unknown>;
}

export interface DiffStatEntry {
  readonly file: string;
  readonly additions?: number | undefined;
  readonly deletions?: number | undefined;
}

const PATH_TOOLS: ReadonlySet<string> = new Set(["write", "edit", "multiedit"]);
const PATCH_TOOLS: ReadonlySet<string> = new Set(["patch", "apply_patch"]);
const PATCH_FILE = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm;

const countLines = (text: unknown): number =>
  typeof text === "string" && text ? text.replace(/\r?\n$/, "").split(/\r?\n/).length : 0;

/** When a V2 message was created (epoch ms); 0 when unknown. */
export const createdAt = (message: unknown): number => numberOrNull(recordOf(recordOf(message)["time"])["created"]) ?? 0;

const byCreation = (a: unknown, b: unknown): number => createdAt(a) - createdAt(b);

/** The name of a V2 tool part: `name`, or `tool` on older servers. */
const toolName = (part: JsonRecord): unknown => part["name"] ?? part["tool"];

/** Added plus removed lines of a unified diff. */
export function patchLines(patch: unknown): number {
  let inHunk = false;
  let count = 0;
  const lines = String(patch).split(/\r?\n/);
  lines.forEach((line, index) => {
    const oldHeader = line.startsWith("--- ") && lines[index + 1]?.startsWith("+++ ");
    if (/^(Index: |diff |=+$|\*\*\* )/.test(line) || oldHeader) inHunk = false;
    else if (line.startsWith("@@")) inHunk = true;
    else if (inHunk && /^[+-]/.test(line)) count++;
  });
  return count;
}

/** Format per-file line counts like `git diff --stat`. */
export function formatDiffStat(entries: ReadonlyArray<DiffStatEntry>): string {
  const width = Math.max(...entries.map((e) => e.file.length));
  const lines = entries.map((e) => ` ${e.file.padEnd(width)} | +${e.additions ?? 0} -${e.deletions ?? 0}`);
  const additions = entries.reduce((sum, e) => sum + (e.additions ?? 0), 0);
  const deletions = entries.reduce((sum, e) => sum + (e.deletions ?? 0), 0);
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const totals = [plural(entries.length, "file") + " changed"];
  if (additions) totals.push(`${plural(additions, "insertion")}(+)`);
  if (deletions) totals.push(`${plural(deletions, "deletion")}(-)`);
  return [...lines, ` ${totals.join(", ")}`].join("\n");
}

function relativeTo(directory: string | undefined, file: string): string {
  if (!directory || !path.isAbsolute(file)) return file.replace(/\\/g, "/");
  const relative = path.relative(directory, file);
  return (relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative : file).replace(/\\/g, "/");
}

/** The files and line counts one completed write, edit or patch tool call changed. */
function toolPartChanges(part: JsonRecord): Array<readonly [unknown, number]> {
  const name = toolName(part);
  const state = recordOf(part["state"]);
  const input = recordOf(state["input"]);
  const patched = recordOf(state["metadata"])["files"];
  if (Array.isArray(patched) && patched.length > 0) {
    return patched.map((value) => {
      const entry = recordOf(value);
      const patch = entry["patch"];
      return [entry["file"] ?? entry["path"], patch ? patchLines(patch) : 0] as const;
    });
  }
  if (typeof name === "string" && PATH_TOOLS.has(name)) {
    const file = input["path"] ?? input["filePath"] ?? input["file_path"];
    return [[file, countLines(input["content"]) + countLines(input["oldString"]) + countLines(input["newString"])]];
  }
  const patch = String(input["patch"] ?? input["patchText"] ?? input["input"] ?? "");
  const files = [...patch.matchAll(PATCH_FILE)].map((match) => (match[1] ?? "").trim());
  return files.map((file, index) => [file, index === 0 ? patchLines(patch) : 0] as const);
}

/** The tool parts of an assistant message; none for other messages. */
function assistantParts(message: unknown): JsonRecord[] {
  const value = recordOf(message);
  const content = value["content"];
  return value["type"] === "assistant" && Array.isArray(content) ? content.filter(isRecord) : [];
}

/**
 * Files (in the order they were first changed) and lines that completed
 * write, edit and patch tool calls changed. Shell commands are not seen.
 */
export function toolChanges(messages: ReadonlyArray<unknown>, directory?: string): { files: string[]; stat: null; lines: number } {
  const perFile = new Map<string, number>();
  for (const message of [...messages].sort(byCreation)) {
    for (const part of assistantParts(message)) {
      if (part["type"] !== "tool" || recordOf(part["state"])["status"] !== "completed") continue;
      const name = toolName(part);
      if (typeof name !== "string" || (!PATH_TOOLS.has(name) && !PATCH_TOOLS.has(name))) continue;
      for (const [file, lines] of toolPartChanges(part)) {
        if (typeof file !== "string" || !file) continue;
        const key = relativeTo(directory, file);
        perFile.set(key, (perFile.get(key) ?? 0) + lines);
      }
    }
  }
  return { files: [...perFile.keys()], stat: null, lines: [...perFile.values()].reduce((sum, n) => sum + n, 0) };
}

/** Files that completed write, edit and patch tool calls changed, in order. */
export function toolChangedFiles(messages: ReadonlyArray<unknown>, directory?: string): string[] {
  return toolChanges(messages, directory).files;
}

/** The first and last user turns among session messages, for session.diff. */
export function turnRange(messages: ReadonlyArray<unknown>): TurnRange | null {
  const turns = messages
    .map(recordOf)
    .filter((message) => message["type"] === "user" && typeof message["id"] === "string" && message["id"])
    .sort(byCreation)
    .map((message) => String(message["id"]));
  const [from] = turns;
  const to = turns.at(-1);
  return from !== undefined && to !== undefined ? { from, to } : null;
}

export const diffEntries = (raw: unknown): DiffStatEntry[] =>
  (Array.isArray(raw) ? raw : []).flatMap((value) => {
    const entry = recordOf(value);
    const file = entry["file"];
    if (typeof file !== "string" || !file) return [];
    return [{ file, additions: numberOrNull(entry["additions"]) ?? 0, deletions: numberOrNull(entry["deletions"]) ?? 0 }];
  });
