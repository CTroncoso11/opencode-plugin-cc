// Process utilities for the OpenCode companion.
//
// Nothing here runs through a shell by default: arguments reach the child
// process exactly as given. On Windows a command name is resolved on PATH
// (native .exe/.com first). Only .cmd/.bat shims go through cmd.exe, with
// every argument escaped for it, and .ps1 shims go through PowerShell -File.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { errorCode } from "./errors.ts";
import { entryArgs } from "./plugin-paths.ts";

const IS_WINDOWS = process.platform === "win32";
const NATIVE_EXTENSIONS: ReadonlyArray<string> = [".exe", ".com"];
const SHIM_EXTENSIONS: ReadonlyArray<string> = [".cmd", ".bat", ".ps1"];
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

export type Env = NodeJS.ProcessEnv;

export interface CommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface RunOptions {
  readonly cwd?: string | undefined;
  readonly env?: Env | undefined;
  readonly input?: string | undefined;
}

export interface DetachedOptions {
  readonly cwd?: string | undefined;
  readonly env?: Env | undefined;
  readonly logFile?: string | undefined;
}

/** `platform` and `exists` let tests simulate another operating system. */
export interface ResolveOptions {
  readonly env?: Env | undefined;
  readonly platform?: string | undefined;
  readonly exists?: ((file: string) => boolean) | undefined;
}

export interface SpawnCommand {
  readonly command: string;
  readonly args: string[];
  readonly windowsVerbatimArguments?: boolean;
}

/** Read an environment variable without caring about its case (Windows uses "Path"). */
function envValue(env: Env, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

/**
 * Overlay variables on the current environment. Windows names are
 * case-insensitive, so an override replaces the existing key ("PATH" over "Path").
 */
export function mergeEnv(extra: Env = {}): Env {
  const env: Env = { ...process.env };
  for (const [name, value] of Object.entries(extra)) {
    if (IS_WINDOWS) {
      for (const key of Object.keys(env)) {
        if (key.toUpperCase() === name.toUpperCase()) delete env[key];
      }
    }
    env[name] = value;
  }
  return env;
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return isFile(file);
  } catch {
    return false;
  }
}

/**
 * Find an executable the way a shell would, without running a shell.
 * On Windows, native binaries win over .cmd/.bat/.ps1 shims anywhere on PATH.
 */
export function resolveExecutable(name: string, opts: ResolveOptions = {}): string | null {
  const env = opts.env ?? process.env;
  const windows = opts.platform ? opts.platform === "win32" : IS_WINDOWS;
  const pathApi = windows ? path.win32 : path.posix;
  const check = opts.exists ?? (windows ? isFile : isExecutable);
  const hasExtension = pathApi.extname(name) !== "";
  const candidates = (base: string, extensions: ReadonlyArray<string>): string[] =>
    hasExtension && windows ? [base] : windows ? extensions.map((ext) => base + ext) : [base];

  if (name.includes("/") || (windows && name.includes("\\"))) {
    return candidates(name, [...NATIVE_EXTENSIONS, ...SHIM_EXTENSIONS]).find(check) ?? null;
  }

  const dirs = (envValue(env, "PATH") ?? "").split(pathApi.delimiter).filter(Boolean);
  const passes = windows ? [NATIVE_EXTENSIONS, SHIM_EXTENSIONS] : [[]];
  for (const extensions of passes) {
    for (const dir of dirs) {
      const found = candidates(pathApi.join(dir, name), extensions).find(check);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Quote one argument for cmd.exe running a batch file. The batch file parses
 * its arguments a second time, so metacharacters are escaped twice.
 */
export function escapeCmdArgument(arg: string): string {
  if (/[\r\n]/.test(arg)) {
    throw new Error("A multi-line argument cannot pass through a Windows batch shim.");
  }
  const quoted = `"${String(arg)
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\*)$/, "$1$1")}"`;
  return quoted.replace(CMD_META, "^$1").replace(CMD_META, "^$1");
}

/** Build the spawn call for a command so it never runs through an implicit shell. */
export function buildSpawnCommand(cmd: string, args: string[], opts: ResolveOptions = {}): SpawnCommand {
  const windows = opts.platform ? opts.platform === "win32" : IS_WINDOWS;
  if (!windows) return { command: cmd, args };

  const file = resolveExecutable(cmd, opts) ?? cmd;
  const ext = path.win32.extname(file).toLowerCase();
  const env = opts.env ?? process.env;
  if (ext === ".cmd" || ext === ".bat") {
    const line = [file.replace(CMD_META, "^$1"), ...args.map(escapeCmdArgument)].join(" ");
    return {
      command: envValue(env, "COMSPEC") ?? "cmd.exe",
      args: ["/d", "/s", "/c", `"${line}"`],
      windowsVerbatimArguments: true,
    };
  }
  if (ext === ".ps1") {
    return { command: "powershell.exe", args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file, ...args] };
  }
  return { command: file, args };
}

export function resolveOpencodeBinary(): string | null {
  return resolveExecutable("opencode");
}

/**
 * The command the V2 client should use to start the background service, when
 * it can be started without a shell. Undefined keeps the client's default.
 */
export function opencodeServiceCommand(): string[] | undefined {
  const bin = resolveOpencodeBinary();
  if (!bin) return undefined;
  if (IS_WINDOWS && !NATIVE_EXTENSIONS.includes(path.extname(bin).toLowerCase())) return undefined;
  return [bin, "serve", "--service"];
}

/** Run a command to completion; a spawn failure is exit code 1 with the error on stderr. */
export function runCommand(cmd: string, args: string[], opts: RunOptions = {}): Promise<CommandResult> {
  return new Promise((resolve) => {
    const env = mergeEnv(opts.env);
    let proc: ChildProcess;
    try {
      const spec = buildSpawnCommand(cmd, args, { env });
      proc = spawn(spec.command, spec.args, {
        stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        cwd: opts.cwd,
        env,
        windowsHide: true,
        windowsVerbatimArguments: spec.windowsVerbatimArguments ?? false,
      });
    } catch (err) {
      resolve({ stdout: "", stderr: String(err), exitCode: 1 });
      return;
    }
    let stdout = "";
    let stderr = "";
    proc.stdout?.on("data", (d: Buffer | string) => (stdout += String(d)));
    proc.stderr?.on("data", (d: Buffer | string) => (stderr += String(d)));
    proc.on("close", (exitCode) => resolve({ stdout, stderr, exitCode: exitCode ?? 1 }));
    proc.on("error", (err) => resolve({ stdout, stderr: stderr + String(err), exitCode: 1 }));
    if (opts.input !== undefined) proc.stdin?.end(opts.input);
  });
}

/** Spawn a detached background process with no console window. */
export function spawnDetached(cmd: string, args: string[], opts: DetachedOptions = {}): ChildProcess {
  const env = mergeEnv(opts.env);
  const spec = buildSpawnCommand(cmd, args, { env });
  const logFd = opts.logFile ? fs.openSync(opts.logFile, "a") : null;
  let child: ChildProcess;
  try {
    child = spawn(spec.command, spec.args, {
      stdio: logFd === null ? "ignore" : ["ignore", logFd, logFd],
      detached: true,
      cwd: opts.cwd,
      env,
      windowsHide: true,
      windowsVerbatimArguments: spec.windowsVerbatimArguments ?? false,
    });
  } finally {
    if (logFd !== null) fs.closeSync(logFd);
  }
  child.unref();
  return child;
}

/** What spawnOrphan passes to the launcher. */
export interface OrphanSpec {
  readonly cmd: string;
  readonly args: string[];
  readonly cwd?: string | undefined;
  readonly logFile?: string | undefined;
}

/**
 * Start a detached process through a short-lived launcher, so the process is
 * not a child of the caller. Killing the caller's process tree (a Bash
 * timeout, Esc in Claude Code, `taskkill /T`) then leaves it running.
 * Resolves to the pid of the started process.
 */
export function spawnOrphan(cmd: string, args: string[], opts: DetachedOptions = {}): Promise<number> {
  const spec: OrphanSpec = { cmd, args, cwd: opts.cwd, logFile: opts.logFile };
  return new Promise((resolve, reject) => {
    const launcher = spawn(process.execPath, entryArgs("lib/orphan-launcher.mjs", [JSON.stringify(spec)]), {
      stdio: ["ignore", "pipe", "pipe"],
      cwd: opts.cwd,
      env: mergeEnv(opts.env),
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    // The detached process may inherit the launcher's pipes on Windows, so the
    // pid line is the signal, not the pipes closing.
    const finish = (error: Error | null, pid?: number) => {
      launcher.stdout.destroy();
      launcher.stderr.destroy();
      launcher.unref();
      if (pid) resolve(pid);
      else reject(error ?? new Error("the launcher reported no pid"));
    };
    launcher.stdout.on("data", (chunk: Buffer) => {
      stdout += String(chunk);
      const pid = Number.parseInt(stdout, 10);
      if (stdout.includes("\n") && pid > 0) finish(null, pid);
    });
    launcher.stderr.on("data", (chunk: Buffer) => (stderr += String(chunk)));
    launcher.once("error", (err) => finish(err));
    launcher.once("close", (code) => finish(new Error(stderr.trim() || `the launcher exited with code ${code}`)));
  });
}

export function isProcessAlive(pid: number | null | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errorCode(err) === "EPERM";
  }
}

/** The command line of a running process, or null when it cannot be read. */
export function processCommandLine(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "linux") {
    try {
      return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim() || null;
    } catch {
      return null;
    }
  }
  const query = IS_WINDOWS
    ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`], { encoding: "utf8", windowsHide: true, timeout: 15_000 })
    : spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 5_000 });
  return query.status === 0 ? query.stdout.trim() || null : null;
}

/**
 * Whether `pid` is still a companion process that runs `script` (a file
 * name): a pid kept in a job record may belong to another program once its
 * worker is gone.
 */
export function isScriptProcess(pid: number | null | undefined, script: string): boolean {
  if (!pid || !isProcessAlive(pid)) return false;
  return processCommandLine(pid)?.includes(script) ?? false;
}

/**
 * Stop a process and the processes it started. On Windows the whole tree is
 * killed with taskkill; elsewhere `signal` goes to the process group of a
 * detached process, or to the process alone when it leads no group.
 */
export function killProcessTree(pid: number | null | undefined, signal: NodeJS.Signals = "SIGTERM"): void {
  if (!pid) return;
  if (IS_WINDOWS) {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
    return;
  }
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, signal);
      return;
    } catch {
      // No such group, or already gone
    }
  }
}

/** One row of the Windows process table: `created` orders a child after its parent, so a reused parent pid is not followed. */
export interface ProcessRow {
  readonly pid: number;
  readonly parent: number;
  readonly created: number;
}

/**
 * `pid` and the processes it started, without `keep` and what `keep`
 * started, root first. Null when `keep` is not in the tree.
 */
export function treeWithout(rows: ReadonlyArray<ProcessRow>, pid: number, keep: number): number[] | null {
  const children = new Map<number, ProcessRow[]>();
  for (const row of rows) children.set(row.parent, [...children.get(row.parent) ?? [], row]);
  const tree = [pid];
  const seen = new Set(tree);
  let kept = false;
  const visit = (parent: number, created: number): void => {
    for (const child of children.get(parent) ?? []) {
      if (child.created < created || seen.has(child.pid)) continue;
      seen.add(child.pid);
      if (child.pid === keep) {
        kept = true;
        continue;
      }
      tree.push(child.pid);
      visit(child.pid, child.created);
    }
  };
  visit(pid, rows.find((row) => row.pid === pid)?.created ?? Number.NEGATIVE_INFINITY);
  return kept ? tree : null;
}

/** The pid in the local OpenCode service's registration file (the XDG state folder @opencode/client uses), or null. */
function openCodeServicePid(): number | null {
  const stateHome = process.env["XDG_STATE_HOME"] || path.join(os.homedir(), ".local", "state");
  try {
    const info: unknown = JSON.parse(fs.readFileSync(path.join(stateHome, "opencode", "service.json"), "utf8"));
    const pid = typeof info === "object" && info !== null && "pid" in info ? info.pid : null;
    return typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

const PROCESS_TABLE = "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.Ticks)\" }";

function windowsProcessRows(): ProcessRow[] {
  const query = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", PROCESS_TABLE], { encoding: "utf8", windowsHide: true, timeout: 15_000 });
  if (query.status !== 0) return [];
  return query.stdout.split(/\r?\n/).flatMap((line) => {
    const [pid, parent, created] = line.trim().split(/\s+/).map(Number);
    return pid && parent !== undefined && Number.isFinite(parent) && created !== undefined && Number.isFinite(created) ? [{ pid, parent, created }] : [];
  });
}

/**
 * killProcessTree for a companion process (a worker, a foreground command):
 * the OpenCode service it may have started keeps running. On Windows the
 * service stays in its starter's process tree although it is detached, and
 * taskkill /T would stop every other job's session with it.
 */
export function killCompanionTree(pid: number | null | undefined): void {
  if (!pid) return;
  const service = IS_WINDOWS ? openCodeServicePid() : null;
  const tree = service && service !== pid && isProcessAlive(service) ? treeWithout(windowsProcessRows(), pid, service) : null;
  if (!tree) {
    killProcessTree(pid);
    return;
  }
  spawnSync("taskkill", ["/F", ...tree.flatMap((target) => ["/PID", String(target)])], { windowsHide: true });
}
