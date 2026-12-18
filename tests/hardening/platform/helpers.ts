// Shared helpers of the platform hardening tests.

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { sleepSync } from "../../../plugins/opencode/src/lib/fs.ts";
import { isRecord, type JsonRecord } from "../../../plugins/opencode/src/lib/json.ts";
import { resolveExecutable, runCommand, type CommandResult, type Env } from "../../../plugins/opencode/src/lib/process.ts";

export const FIXTURES = path.join(import.meta.dirname, "fixtures");
export const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
export const PLUGIN_ROOT = path.join(REPO_ROOT, "plugins", "opencode");
export const SRC_ROOT = path.join(PLUGIN_ROOT, "src");
export const TRICKY_NAME = "opencode plat ü ñ 日本 [x]";
export const NODE = resolveExecutable("node");
export const BUN = resolveExecutable("bun");
export const SH = resolveExecutable("sh");
export const IS_WINDOWS = process.platform === "win32";

/** A process that is killed cannot write its coverage file: it must not try. */
export const NO_COVERAGE: Env = { NODE_V8_COVERAGE: "" };

export type RuntimeName = "node" | "bun";

const NODE_FLAGS: ReadonlyArray<string> = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];

export const runtimeBinary = (runtime: RuntimeName): string | null => (runtime === "node" ? NODE : BUN);

/** The runtimes installed on this machine. */
export const availableRuntimes = (): RuntimeName[] => (["node", "bun"] as const).filter((runtime) => runtimeBinary(runtime) !== null);

const runtimeArgs = (runtime: RuntimeName, script: string, args: ReadonlyArray<string>): string[] =>
  runtime === "node" && script.endsWith(".ts") ? [...NODE_FLAGS, script, ...args] : [script, ...args];

/** A temporary folder whose name has spaces, accents, CJK characters and brackets; removed after the test. */
export function trickyDir(t: TestContext, label = "dir"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${TRICKY_NAME} ${label} `));
  t.after(() => removeDir(dir));
  return dir;
}

const REMOVE_ATTEMPTS = 30;
const REMOVE_DELAY_MS = 100;

/** Remove a folder, waiting while a process that was just killed still holds a file in it. */
export function removeDir(dir: string): void {
  for (let attempt = 1; ; attempt++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      const busy = error instanceof Error && "code" in error && ["EBUSY", "EPERM", "ENOTEMPTY"].includes(String(error.code));
      if (!busy || attempt >= REMOVE_ATTEMPTS) throw error;
      sleepSync(REMOVE_DELAY_MS);
    }
  }
}

/** Run a script to completion under Node or Bun. */
export function runScript(runtime: RuntimeName, script: string, args: ReadonlyArray<string> = [], env: Env = {}): Promise<CommandResult> {
  const binary = runtimeBinary(runtime);
  if (binary === null) throw new Error(`${runtime} is not installed`);
  return runCommand(binary, runtimeArgs(runtime, script, args), { env });
}

/** A running child process and what it has printed so far. */
export interface Started {
  readonly child: ChildProcess;
  readonly firstLine: Promise<string>;
  readonly exited: Promise<number | null>;
}

/** Start a script and kill it when the test ends. */
export function startScript(t: TestContext, runtime: RuntimeName, script: string, args: ReadonlyArray<string> = [], env: Env = {}): Started {
  const binary = runtimeBinary(runtime);
  if (binary === null) throw new Error(`${runtime} is not installed`);
  const child = spawn(binary, runtimeArgs(runtime, script, args), {
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, ...NO_COVERAGE, ...env },
    windowsHide: true,
  });
  t.after(() => {
    child.kill("SIGKILL");
  });
  let buffer = "";
  const firstLine = new Promise<string>((resolve, reject) => {
    child.stdout?.on("data", (chunk: Buffer) => {
      buffer += String(chunk);
      const end = buffer.indexOf("\n");
      if (end >= 0) resolve(buffer.slice(0, end).trim());
    });
    child.once("error", reject);
    child.once("close", () => reject(new Error(`exited before printing a line: ${buffer}`)));
  });
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
  firstLine.catch(() => undefined);
  return { child, firstLine, exited };
}

/** Wait until `check` holds, polling in real time. */
export async function eventually(check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("the condition did not hold in time");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** A PATH with every entry that holds one of `names` removed. */
export function pathWithout(...names: ReadonlyArray<string>): string {
  const holds = (entry: string): boolean =>
    names.some((name) => [name, `${name}.exe`, `${name}.cmd`].some((file) => fs.existsSync(path.join(entry, file))));
  return (process.env["PATH"] ?? "").split(path.delimiter).filter((entry) => entry && !holds(entry)).join(path.delimiter);
}

/** A pid that belonged to a process that has already exited. */
export async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "0"], { stdio: "ignore", windowsHide: true });
  const pid = child.pid ?? 0;
  await new Promise((resolve) => child.once("close", resolve));
  return pid;
}

/** Set the modification time of a file to `ageMs` ago. */
export function ageFile(file: string, ageMs: number): void {
  const when = new Date(Date.now() - ageMs);
  fs.utimesSync(file, when, when);
}

/** Copy `src/lib` of the plugin into `<dest>/lib`-like folder `target`; returns `target`. */
export function copyLib(target: string): string {
  copyTree(path.join(SRC_ROOT, "lib"), target);
  return target;
}

/** Copy a folder tree file by file: fs.cpSync of Node 22 crashes on Windows when the target path is not ASCII. */
function copyTree(source: string, target: string): void {
  fs.mkdirSync(target, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else fs.copyFileSync(from, to);
  }
}

/** Create a plugin manifest so that plugin-paths finds a plugin root at `root`. */
export function writeManifest(root: string): void {
  fs.mkdirSync(path.join(root, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(root, ".claude-plugin", "plugin.json"), '{"name":"opencode"}');
}

/** Environment for a child process with the given variables removed. */
export function envWithout(...names: ReadonlyArray<string>): Env {
  const env: Env = {};
  for (const name of names) env[name] = undefined;
  return env;
}

export type Mode = "dist" | "source";

/** Where the fake OpenCode server and the data folder are, for a companion run through run.sh. */
export interface CompanionTarget {
  readonly runtime: RuntimeName;
  readonly mode: Mode;
  readonly dataDir: string;
  readonly baseUrl: string;
}

const LAUNCHER = path.join(PLUGIN_ROOT, "scripts", "run.sh");

/** Run a companion subcommand through the launcher with the chosen runtime, bundle or source. */
export function companion(target: CompanionTarget, cwd: string, args: ReadonlyArray<string>, extraEnv: Env = {}, input?: string): Promise<CommandResult> {
  if (SH === null) throw new Error("sh is not on PATH");
  return runCommand(SH, [LAUNCHER, ...args], {
    cwd,
    input,
    env: {
      OPENCODE_COMPANION_RUNTIME: target.runtime,
      OPENCODE_COMPANION_FROM_SOURCE: target.mode === "source" ? "1" : "",
      OPENCODE_COMPANION_DATA: target.dataDir,
      OPENCODE_SERVER_URL: target.baseUrl,
      OPENCODE_SERVER_PASSWORD: "fixture",
      OPENCODE_SERVER_USERNAME: "opencode",
      OPENCODE_COMPLETION_POLL_MS: "10",
      OPENCODE_PROMPT_TIMEOUT_MS: "20000",
      OPENCODE_SETTLE_TIMEOUT_MS: "100",
      OPENCODE_COMPANION_SESSION_ID: "platform-session",
      ...extraEnv,
    },
  });
}

/** Whether the bundle was built (`npm run build`). */
export const hasBundle = (): boolean => fs.existsSync(path.join(PLUGIN_ROOT, "dist", "opencode-companion.mjs"));

/** Every runtime and mode that can run here. */
export const targets = (): Array<{ readonly runtime: RuntimeName; readonly mode: Mode }> =>
  availableRuntimes().flatMap((runtime) => (["dist", "source"] as const).filter((mode) => mode === "source" || hasBundle()).map((mode) => ({ runtime, mode })));

/** Parse JSON text that holds an object. */
export function parseObject(text: string): JsonRecord {
  const value: unknown = JSON.parse(text);
  if (!isRecord(value)) throw new Error(`not a JSON object: ${text}`);
  return value;
}

export const stringOf = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
export const stringsOf = (value: unknown): string[] | undefined => (Array.isArray(value) && value.every((item) => typeof item === "string") ? value : undefined);
