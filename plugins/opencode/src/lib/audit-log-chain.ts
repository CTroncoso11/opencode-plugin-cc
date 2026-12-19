// The hash chain of a live audit log. Each line stores its number, the hash
// of the line before it and its own hash; a small head file beside the log
// stores where the chain starts and ends. A line changed, removed or added by
// hand breaks the chain. Someone who rewrites both files can still hide a
// change: only a signed export kept elsewhere proves more. No Effect import:
// the promise-based job code writes the log.

import crypto from "node:crypto";
import fs from "node:fs";
import { readJson, writeJson } from "./fs.ts";
import { isRecord, recordField, type JsonRecord } from "./json.ts";

export const GENESIS_HASH = "0".repeat(64);

export const sha256 = (data: string | Buffer): string => crypto.createHash("sha256").update(data).digest("hex");

/** JSON with the keys of every object in sorted order, so a line hashes the same wherever it is read. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export const entryHash = (seq: number, prev: string, entry: JsonRecord): string =>
  sha256(`${seq}\n${prev}\n${canonicalJson(entry)}`);

/** Where a chain starts: the number of its first line and the hash that line follows. */
interface ChainStart {
  readonly seq: number;
  readonly prev: string;
}

interface ChainTip {
  readonly seq: number;
  readonly hash: string;
}

interface ChainHead extends ChainTip {
  /** Null when the head file was lost and made again. */
  readonly start: ChainStart | null;
  /** The start before the last prune, for a prune that stopped halfway. */
  readonly priorStart: ChainStart | null;
}

interface ChainedLine extends ChainStart, ChainTip {
  readonly entry: JsonRecord;
}

/** What a check of a live audit log found. */
export interface LogReport {
  readonly file: string;
  readonly ok: boolean;
  /** Lines in the chain. */
  readonly count: number;
  /** Lines from before the chain, which nothing protects. */
  readonly unprotected: number;
  readonly problems: ReadonlyArray<string>;
}

const headFile = (file: string): string => `${file}.head.json`;

const readText = (file: string): string => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");

const linesOf = (text: string): string[] => text.split(/\r?\n/).filter((line) => line.trim() !== "");

function startOf(value: JsonRecord | undefined): ChainStart | null {
  const { seq, prev } = value ?? {};
  return typeof seq === "number" && typeof prev === "string" ? { seq, prev } : null;
}

function readHead(file: string): ChainHead | null {
  const raw = readJson(headFile(file));
  if (!isRecord(raw)) return null;
  const { seq, hash } = raw;
  if (typeof seq !== "number" || typeof hash !== "string") return null;
  return { seq, hash, start: startOf(recordField(raw, "start")), priorStart: startOf(recordField(raw, "priorStart")) };
}

/** A line of the chain; null for a line that cannot be parsed or is not in the chain. */
function chainedLine(line: string): ChainedLine | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const { chain, ...entry } = parsed;
  if (!isRecord(chain)) return null;
  const { seq, prev, hash } = chain;
  return typeof seq === "number" && typeof prev === "string" && typeof hash === "string" ? { seq, prev, hash, entry } : null;
}

function lastLink(lines: ReadonlyArray<string>): ChainTip | null {
  for (const line of lines.toReversed()) {
    const link = chainedLine(line);
    if (link) return { seq: link.seq, hash: link.hash };
  }
  return null;
}

/** The end of the chain. The head file wins when the log is shorter, so lines cut from the end leave a gap. */
const tipOf = (head: ChainHead | null, last: ChainTip | null): ChainTip | null => (head && (!last || head.seq > last.seq) ? head : last);

/** Append `entry` to the log `file` as the next line of its chain. The caller holds the log's lock. */
export function appendChained(file: string, entry: JsonRecord): void {
  const text = readText(file);
  const head = readHead(file);
  const tip = tipOf(head, lastLink(linesOf(text)));
  const seq = tip ? tip.seq + 1 : 0;
  const prev = tip?.hash ?? GENESIS_HASH;
  const hash = entryHash(seq, prev, entry);
  const separator = text === "" || text.endsWith("\n") ? "" : "\n";
  fs.appendFileSync(file, `${separator}${JSON.stringify({ ...entry, chain: { seq, prev, hash } })}\n`, "utf8");
  const start = head ? head.start : tip ? null : { seq, prev };
  try {
    writeJson(headFile(file), { seq, hash, start, priorStart: head?.priorStart ?? null });
  } catch {
    // The line is written; the next append brings the head up to date.
  }
}

/**
 * The lines a prune keeps. `isOld` tells whether a line may go. Lines of the
 * chain go only from its start, so what is left is still one chain.
 */
export function keptLines(text: string, isOld: (line: string) => boolean): ReadonlyArray<string> {
  let chainStarted = false;
  return linesOf(text).filter((line) => {
    const old = isOld(line);
    if (!chainedLine(line)) return !old;
    chainStarted ||= !old;
    return chainStarted;
  });
}

/** Move the start of the chain to what a prune keeps. Call it before the shorter log is written. */
export function moveChainStart(file: string, text: string, kept: ReadonlyArray<string>): void {
  const links = (lines: ReadonlyArray<string>) => lines.flatMap((line) => chainedLine(line) ?? []);
  const before = links(linesOf(text));
  const after = links(kept);
  if (before.length === after.length) return;
  const head = readHead(file);
  const tip = tipOf(head, before.at(-1) ?? null);
  if (!tip) return;
  const first = after[0];
  const start: ChainStart = first ? { seq: first.seq, prev: first.prev } : { seq: tip.seq + 1, prev: tip.hash };
  writeJson(headFile(file), { seq: tip.seq, hash: tip.hash, start, priorStart: head?.start ?? null });
}

const follows = (link: ChainStart, start: ChainStart | null): boolean => start !== null && link.seq === start.seq && link.prev === start.prev;

/** Check the chain of the log `file`. The caller holds the log's lock. */
export function checkLog(file: string): LogReport {
  const head = readHead(file);
  const problems: string[] = [];
  let unprotected = 0;
  let count = 0;
  let last: ChainedLine | null = null;
  linesOf(readText(file)).forEach((line, index) => {
    const at = `line ${index + 1}`;
    const link = chainedLine(line);
    if (!link) {
      if (last) problems.push(`${at} is not in the chain (added by hand, or by an older version of the plugin)`);
      else unprotected += 1;
      return;
    }
    count += 1;
    if (last ? !follows(link, { seq: last.seq + 1, prev: last.hash }) : head?.start && !follows(link, head.start) && !follows(link, head.priorStart)) {
      problems.push(`${at} does not follow the line before it (a line was removed, added or moved)`);
    }
    if (link.hash !== entryHash(link.seq, link.prev, link.entry)) problems.push(`${at} was changed (its hash does not match)`);
    if (head && link.seq === head.seq && link.hash !== head.hash) problems.push(`${at} does not match the head file`);
    last = link;
  });
  if (!head && count > 0) problems.push("the head file is missing, so lines removed from the start or the end do not show");
  if (head && !head.start) problems.push("the head file was lost and made again, so lines removed before that do not show");
  if (head) {
    const end: number = lastSeq(last, head);
    if (end < head.seq) problems.push(`${head.seq - end} line(s) are missing at the end`);
  }
  return { file, ok: problems.length === 0, count, unprotected, problems };
}

const lastSeq = (last: ChainedLine | null, head: ChainHead): number => last?.seq ?? (head.start?.seq ?? 0) - 1;
