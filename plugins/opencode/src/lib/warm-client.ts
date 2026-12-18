// The client of the warm companion (`daemon serve`): with
// OPENCODE_COMPANION_WARM=1, a `statusline` call asks the warm process over
// a local socket instead of loading the Effect core. Anything unexpected (no
// daemon, another version, a timeout) falls back to the cold path; a missing
// daemon is started in the background for the next call. No Effect here:
// this runs before the core loads, and its whole point is a cold start that
// loads almost nothing.

import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExitCode } from "./errors.ts";
import { isRecord } from "./json.ts";
import { entryArgs, pluginRoot } from "./plugin-paths.ts";
import { spawnOrphan } from "./process.ts";
import { dataRoot } from "./state.ts";

export const WARM_ENV = "OPENCODE_COMPANION_WARM";
/** The subcommands the warm process runs: read-only and frequent. */
export const WARM_COMMANDS: ReadonlyArray<string> = ["statusline"];
const CONNECT_TIMEOUT_MS = 150;
const REPLY_TIMEOUT_MS = 3_000;
const STDIN_WAIT_MS = 300;
const MAX_SOCKET_PATH = 100;
export const DAEMON_START_BACKOFF_MS = 60_000;

export const warmEnabled = (name: string, env: NodeJS.ProcessEnv = process.env): boolean =>
  env[WARM_ENV] === "1" && WARM_COMMANDS.includes(name);

/**
 * A folder only this user can use, for a socket whose path in the data folder is too long: the
 * user's XDG_RUNTIME_DIR, or a 0700 folder in the shared temp folder that this user owns. Null when
 * neither can be had; another user could listen first on a socket in a folder anyone can write.
 */
export function privateSocketDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const uid = process.getuid?.();
  if (uid === undefined) return null;
  const runtime = env["XDG_RUNTIME_DIR"];
  const dir = runtime && path.isAbsolute(runtime) ? runtime : path.join(os.tmpdir(), `opencode-companion-${uid}`);
  try {
    if (dir !== runtime) fs.mkdirSync(dir, { mode: 0o700 });
  } catch {
    // It exists already; the checks below decide whether it can be used.
  }
  try {
    const stat = fs.lstatSync(dir);
    return stat.isDirectory() && stat.uid === uid && (stat.mode & 0o077) === 0 ? dir : null;
  } catch {
    return null;
  }
}

/** The socket of the warm process of a data folder: a named pipe on Windows, a Unix socket elsewhere. */
export function warmSocketPath(root: string = dataRoot(), platform: string = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  const hash = crypto.createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 16);
  if (platform === "win32") return `\\\\.\\pipe\\opencode-companion-${hash}`;
  const inData = path.join(root, "companion.sock");
  if (inData.length <= MAX_SOCKET_PATH) return inData;
  const dir = privateSocketDir(env);
  return dir === null ? inData : path.join(dir, `opencode-companion-${hash}.sock`);
}

let version: string | undefined;

/** The plugin version and the build of this module: a daemon of another build must not answer. */
export function warmVersion(): string {
  if (version !== undefined) return version;
  let plugin = "0.0.0";
  try {
    const manifest: unknown = JSON.parse(fs.readFileSync(path.join(pluginRoot(), ".claude-plugin", "plugin.json"), "utf8"));
    if (isRecord(manifest) && typeof manifest["version"] === "string") plugin = manifest["version"];
  } catch {
    // An unreadable manifest still gives a build id below.
  }
  version = `${plugin}+${Math.trunc(fs.statSync(fileURLToPath(import.meta.url)).mtimeMs)}`;
  return version;
}

/** A request to the warm process. */
export interface WarmRequest {
  readonly version: string;
  readonly command: string;
  readonly argv: ReadonlyArray<string>;
  readonly cwd: string;
  readonly input: unknown;
}

/** Its reply: the output of the command, why the caller must run it cold, or a ping's answer. */
export type WarmReply =
  | { readonly kind: "done"; readonly exitCode: ExitCode; readonly stdout: string; readonly stderr: string }
  | { readonly kind: "fallback"; readonly reason: string }
  | { readonly kind: "pong"; readonly version: string; readonly pid: number };

const EXIT_CODES: ReadonlyArray<number> = [0, 1, 2, 3, 4, 5, 6];
const isExitCode = (value: unknown): value is ExitCode => typeof value === "number" && EXIT_CODES.includes(value);

/** Decode one reply line; anything malformed is a fallback. */
export function parseReply(line: string): WarmReply {
  try {
    const data: unknown = JSON.parse(line);
    if (isRecord(data) && data["kind"] === "done" && isExitCode(data["exitCode"]) && typeof data["stdout"] === "string" && typeof data["stderr"] === "string") {
      return { kind: "done", exitCode: data["exitCode"], stdout: data["stdout"], stderr: data["stderr"] };
    }
    if (isRecord(data) && data["kind"] === "fallback" && typeof data["reason"] === "string") return { kind: "fallback", reason: data["reason"] };
    if (isRecord(data) && data["kind"] === "pong" && typeof data["version"] === "string" && typeof data["pid"] === "number") {
      return { kind: "pong", version: data["version"], pid: data["pid"] };
    }
  } catch {
    // Not JSON.
  }
  return { kind: "fallback", reason: "malformed reply" };
}

/** Connect to the warm process; null when none answers in time. */
export function connectWarm(socket: string, timeoutMs = CONNECT_TIMEOUT_MS): Promise<net.Socket | null> {
  return new Promise((resolve) => {
    const client = net.connect(socket);
    const fail = () => {
      client.destroy();
      resolve(null);
    };
    const timer = setTimeout(fail, timeoutMs);
    client.once("connect", () => {
      clearTimeout(timer);
      client.off("error", fail);
      resolve(client);
    });
    client.once("error", () => {
      clearTimeout(timer);
      fail();
    });
  });
}

/** Send one JSON line and read the one-line reply. */
export function exchange(client: net.Socket, message: unknown, timeoutMs = REPLY_TIMEOUT_MS): Promise<WarmReply> {
  return new Promise((resolve) => {
    let data = "";
    const finish = (reply: WarmReply) => {
      clearTimeout(timer);
      client.destroy();
      resolve(reply);
    };
    const timer = setTimeout(() => finish({ kind: "fallback", reason: "timeout" }), timeoutMs);
    client.setEncoding("utf8");
    client.on("data", (chunk: string) => {
      data += chunk;
      const end = data.indexOf("\n");
      if (end >= 0) finish(parseReply(data.slice(0, end)));
    });
    client.once("error", () => finish({ kind: "fallback", reason: "connection lost" }));
    client.once("close", () => finish(parseReply(data)));
    client.write(`${JSON.stringify(message)}\n`);
  });
}

/** What Claude Code pipes to the status line: JSON read until the stream ends or 300 ms pass; null otherwise. */
export function readStdinJson(stdin: NodeJS.ReadStream = process.stdin): Promise<unknown> {
  if (stdin.isTTY) return Promise.resolve(null);
  return new Promise((resolve) => {
    let data = "";
    const done = () => {
      clearTimeout(timer);
      stdin.off("data", onData);
      stdin.destroy();
      try {
        resolve(data.trim() ? JSON.parse(data) : null);
      } catch {
        resolve(null);
      }
    };
    const onData = (chunk: string) => {
      data += chunk;
    };
    const timer = setTimeout(done, STDIN_WAIT_MS);
    stdin.setEncoding("utf8");
    stdin.on("data", onData);
    stdin.once("end", done);
    stdin.once("error", done);
  });
}

/** Start `daemon serve` outside the caller's process tree; errors are ignored. */
export function startWarmDaemon(): void {
  spawnOrphan(process.execPath, entryArgs("opencode-companion.mjs", ["daemon", "serve"]), { cwd: os.homedir() }).catch(() => undefined);
}

/** The marker of the last start attempt, in the temp folder: a status line never writes to the data folder. */
export function daemonStartMarker(root: string = dataRoot()): string {
  const hash = crypto.createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 16);
  return path.join(os.tmpdir(), `opencode-companion-warm-${hash}.start`);
}

/** Start the daemon unless an attempt was made within the backoff, so a daemon that cannot start is not respawned by every call; whether it started. */
export function startWarmDaemonBackoff(marker = daemonStartMarker(), start: () => void = startWarmDaemon, now = Date.now()): boolean {
  try {
    if (now - fs.statSync(marker).mtimeMs < DAEMON_START_BACKOFF_MS) return false;
  } catch {
    // No marker: the daemon was never started from here.
  }
  try {
    fs.writeFileSync(marker, String(now));
  } catch {
    return false;
  }
  start();
  return true;
}

/** How a warm call ends: printed output with its exit code, or the cold path (with the input already read, if any). */
export type WarmOutcome =
  | { readonly kind: "done"; readonly exitCode: ExitCode }
  | { readonly kind: "cold" }
  | { readonly kind: "cold-with-input"; readonly input: unknown };

/** Ping the warm process: its version and pid, or null when none answers. */
export async function pingWarm(socket = warmSocketPath()): Promise<{ readonly version: string; readonly pid: number } | null> {
  const client = await connectWarm(socket);
  if (!client) return null;
  const reply = await exchange(client, { control: "ping" });
  return reply.kind === "pong" ? { version: reply.version, pid: reply.pid } : null;
}

/** Ask the warm process to stop; whether one answered. */
export async function stopWarm(socket = warmSocketPath()): Promise<boolean> {
  const client = await connectWarm(socket);
  if (!client) return false;
  await exchange(client, { control: "stop" });
  return true;
}

/**
 * Run a command through the warm process when OPENCODE_COMPANION_WARM=1
 * allows it, else (or when it declines) with `cold`.
 */
export async function warmOrCold(name: string, argv: ReadonlyArray<string>, cold: () => Promise<ExitCode>): Promise<ExitCode> {
  if (!warmEnabled(name)) return cold();
  const outcome = await runWarm(name, argv);
  if (outcome.kind === "done") return outcome.exitCode;
  if (outcome.kind === "cold") return cold();
  const { runColdWithInput } = await import("../core/warm.ts");
  return runColdWithInput(argv, outcome.input);
}

/** Ask the warm process to run a command. */
export async function runWarm(name: string, argv: ReadonlyArray<string>, socket = warmSocketPath()): Promise<WarmOutcome> {
  const client = await connectWarm(socket);
  if (!client) {
    startWarmDaemonBackoff();
    return { kind: "cold" };
  }
  const input = await readStdinJson();
  const request: WarmRequest = { version: warmVersion(), command: name, argv, cwd: process.cwd(), input };
  const reply = await exchange(client, request);
  if (reply.kind !== "done") return { kind: "cold-with-input", input };
  if (reply.stdout) process.stdout.write(reply.stdout);
  if (reply.stderr) process.stderr.write(reply.stderr);
  return { kind: "done", exitCode: reply.exitCode };
}
