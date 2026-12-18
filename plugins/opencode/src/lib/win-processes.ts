// The Windows process table without PowerShell. Starting PowerShell costs
// about half a second before its WMI query runs; the Windows Script Host
// (cscript, JScript) runs the same WMI query in about half the time. When
// cscript is missing or blocked by policy, PowerShell is the fallback.
// Synchronous on purpose: lib/process.ts and the hooks call it.

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { temporaryPath } from "./fs.ts";

/** One row of the Windows process table: `created` orders a child after its parent, so a reused parent pid is not followed. */
export interface ProcessRow {
  readonly pid: number;
  readonly parent: number;
  readonly created: number;
}

/** What runs a query: the program, its arguments, and the timeout. */
export interface QueryRunner {
  (command: string, args: ReadonlyArray<string>, timeoutMs: number): { readonly status: number | null; readonly stdout: string };
}

const WSH_SCRIPT = `var wmi = GetObject("winmgmts:{impersonationLevel=impersonate}!\\\\\\\\.\\\\root\\\\cimv2");
var args = WScript.Arguments;
var table = args(0) === "table";
var query = table ? "SELECT ProcessId,ParentProcessId,CreationDate FROM Win32_Process" : "SELECT CommandLine FROM Win32_Process WHERE ProcessId=" + parseInt(args(1), 10);
var items = new Enumerator(wmi.ExecQuery(query));
var out = [];
for (; !items.atEnd(); items.moveNext()) {
  var p = items.item();
  out.push(table ? p.ProcessId + " " + p.ParentProcessId + " " + p.CreationDate : (p.CommandLine || ""));
}
WScript.StdOut.Write(out.join("\\n"));
`;

const PS_TABLE = "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.Ticks)\" }";
const psCommandLine = (pid: number): string => `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`;
const TABLE_TIMEOUT_MS = 15_000;

const defaultRunner: QueryRunner = (command, args, timeoutMs) => {
  const result = spawnSync(command, [...args], { encoding: "utf8", windowsHide: true, timeout: timeoutMs });
  return { status: result.error ? null : result.status, stdout: result.stdout ?? "" };
};

/** The WSH script, written once per content to the temp folder; null when it cannot be written. */
export function wshScriptPath(dir = os.tmpdir()): string | null {
  const hash = crypto.createHash("sha256").update(WSH_SCRIPT).digest("hex").slice(0, 12);
  const file = path.join(dir, `opencode-companion-wmi-${hash}.js`);
  try {
    if (fs.readFileSync(file, "utf8") === WSH_SCRIPT) return file;
  } catch {
    // Missing or unreadable: written below.
  }
  try {
    const temp = temporaryPath(file);
    fs.writeFileSync(temp, WSH_SCRIPT);
    fs.renameSync(temp, file);
    return file;
  } catch {
    return null;
  }
}

/** A WMI datetime ("20261208191823.293172-180") as epoch milliseconds; NaN when it is not one. */
export function wmiDateMs(value: string): number {
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\.(\d{3})\d*([+-]\d+)$/.exec(value);
  if (!match) return Number.NaN;
  const [, year, month, day, hour, minute, second, ms, offset] = match.map(Number);
  if ([year, month, day, hour, minute, second, ms, offset].some((part) => part === undefined)) return Number.NaN;
  return Date.UTC(year ?? 0, (month ?? 1) - 1, day ?? 1, hour ?? 0, minute ?? 0, second ?? 0, ms ?? 0) - (offset ?? 0) * 60_000;
}

/** Rows of "pid parent created" lines; `created` is a WMI datetime or a number of ticks. */
export function parseProcessRows(text: string): ProcessRow[] {
  return text.split(/\r?\n/).flatMap((line) => {
    const [pidText = "", parentText = "", createdText = ""] = line.trim().split(/\s+/);
    const pid = Number(pidText);
    const parent = Number(parentText);
    const created = /^\d+$/.test(createdText) ? Number(createdText) : wmiDateMs(createdText);
    return pid > 0 && Number.isInteger(parent) && Number.isFinite(created) ? [{ pid, parent, created }] : [];
  });
}

const powershell = (command: string): readonly [string, ReadonlyArray<string>] => ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command]];

/** Run the WSH query, else the PowerShell one; the output of the first that succeeds, or null. */
function query(wsh: ReadonlyArray<string>, ps: string, run: QueryRunner, script: string | null): string | null {
  const attempts: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
    ...(script ? [["cscript.exe", ["//nologo", "//E:jscript", script, ...wsh]] as const] : []),
    powershell(ps),
  ];
  for (const [command, args] of attempts) {
    const result = run(command, args, TABLE_TIMEOUT_MS);
    if (result.status === 0 && result.stdout.trim()) return result.stdout;
  }
  return null;
}

/** Every process with its parent and start time; empty when no query works. */
export function windowsProcessRows(run: QueryRunner = defaultRunner, script: string | null = wshScriptPath()): ProcessRow[] {
  return parseProcessRows(query(["table"], PS_TABLE, run, script) ?? "");
}

/** The command line of a process, or null when it cannot be read. */
export function windowsCommandLine(pid: number, run: QueryRunner = defaultRunner, script: string | null = wshScriptPath()): string | null {
  return query(["cmdline", String(pid)], psCommandLine(pid), run, script)?.trim() || null;
}
