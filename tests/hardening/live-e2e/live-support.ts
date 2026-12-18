// Helpers for the opt-in live E2E suite: it runs the shipped launcher against the real local OpenCode server.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";

export const LIVE = process.env["OPENCODE_LIVE"] === "1";
export const MODEL = process.env["OPENCODE_LIVE_MODEL"] ?? "deepseek/deepseek-flash";
export const ALT_MODEL = process.env["OPENCODE_LIVE_ALT_MODEL"] ?? "deepseek/deepseek-v4-pro";
export const LIVE_TIMEOUT_MS = Number(process.env["OPENCODE_LIVE_TIMEOUT_MS"]) || 600_000;

const RUN_SH = path.resolve("plugins/opencode/scripts/run.sh");
const SCRATCH_ROOT = process.env["OPENCODE_LIVE_SCRATCH"] ?? path.join(os.tmpdir(), "opencode-live-e2e");

export interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly stdin?: string;
  readonly timeoutMs?: number;
}

/** Run an entry point through the launcher: a subcommand, or `<entry>.mjs` for a hook. */
export function runLauncher(args: ReadonlyArray<string>, dataDir: string, options: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("sh", [RUN_SH, ...args], {
      env: { ...process.env, OPENCODE_COMPANION_DATA: dataDir, ...options.env },
      ...(options.cwd ? { cwd: options.cwd } : {}),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`timeout after ${options.timeoutMs ?? LIVE_TIMEOUT_MS} ms: ${args.join(" ")}\n${stdout}\n${stderr}`));
    }, options.timeoutMs ?? LIVE_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr }); });
    child.stdin.end(options.stdin ?? "");
  });
}

function git(cwd: string, ...args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, stdio: "ignore" });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`git ${args.join(" ")} failed with ${code}`))));
  });
}

export interface Sandbox {
  /** A git repository with one commit. */
  readonly repo: string;
  readonly dataDir: string;
  /** Run a subcommand in the repository. */
  readonly run: (args: ReadonlyArray<string>, options?: RunOptions) => Promise<RunResult>;
  /** Run a subcommand without --cwd. */
  readonly runRaw: (args: ReadonlyArray<string>, options?: RunOptions) => Promise<RunResult>;
}

/** A throwaway git repository and data directory, removed after the test. `laterConfig` is applied after the first commit. */
export async function sandbox(
  t: TestContext,
  name: string,
  files: Readonly<Record<string, string>> = { "README.md": "# demo\n" },
  laterConfig: Readonly<Record<string, string>> = {},
): Promise<Sandbox> {
  fs.mkdirSync(SCRATCH_ROOT, { recursive: true });
  const root = fs.mkdtempSync(path.join(SCRATCH_ROOT, `${name}-`));
  const repo = path.join(root, "repo");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  t.after(() => {
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // The server can keep a watcher on the folder; the scratch root is cleaned by the next run.
    }
  });
  await git(repo, "init", "-q");
  for (const [config, value] of [["user.email", "t@t"], ["user.name", "T"], ["core.autocrlf", "false"]] as const) {
    await git(repo, "config", config, value);
  }
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), content);
  }
  await git(repo, "add", ".");
  await git(repo, "commit", "-q", "-m", "init");
  for (const [config, value] of Object.entries(laterConfig)) await git(repo, "config", config, value);
  const run = (args: ReadonlyArray<string>, options?: RunOptions): Promise<RunResult> =>
    runLauncher([...args, "--cwd", options?.cwd ?? repo], dataDir, options);
  return { repo, dataDir, run, runRaw: (args, options) => runLauncher(args, dataDir, options) };
}

/** The first ID of a kind in a text, such as "task-mxsja95w-e1a39eef". */
export function jobId(text: string, kind = "task"): string {
  const match = new RegExp(`\\b${kind}-[a-z0-9]+-[a-f0-9]{8}\\b`).exec(text);
  if (!match) throw new Error(`no ${kind} ID in: ${text}`);
  return match[0];
}

/** Every distinct ID of a kind in a text, in order. */
export function jobIds(text: string, kind = "task"): string[] {
  return [...new Set(text.match(new RegExp(`\\b${kind}-[a-z0-9]+-[a-f0-9]{8}\\b`, "g")) ?? [])];
}

/** The output of a run that must have exited with a code. */
export function expectCode(result: RunResult, code: number): string {
  if (result.code !== code) throw new Error(`exit ${result.code}, expected ${code}\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

export const readRepoFile = (sb: Sandbox, file: string): string => fs.readFileSync(path.join(sb.repo, file), "utf8");
export const repoFileExists = (sb: Sandbox, file: string): boolean => fs.existsSync(path.join(sb.repo, file));

/** Poll until a check returns a value, instead of sleeping for a fixed time. */
export async function waitFor<T>(check: () => T | undefined | Promise<T | undefined>, what: string, timeoutMs = 60_000, intervalMs = 500): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
