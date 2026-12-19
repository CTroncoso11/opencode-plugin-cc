// @ts-check
// A small MCP client over stdio for the tests and the release dry run: it
// starts a server process, sends JSON-RPC requests one line each, and keeps
// what the server sends without an id (notifications).

import { spawn } from "node:child_process";
import fs from "node:fs";
import { createInterface } from "node:readline";

/**
 * @typedef {object} McpMessage
 * @property {string | number | null} [id]
 * @property {string} [method]
 * @property {Record<string, unknown>} [params]
 * @property {unknown} [result]
 * @property {{ code: number, message: string }} [error]
 */

/**
 * @typedef {object} McpClient
 * @property {(method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<McpMessage>} request
 *   send a request; the response, with `result` or `error`
 * @property {(method: string, params?: Record<string, unknown>) => void} notify send a notification
 * @property {(line: string) => void} send write a raw line
 * @property {McpMessage[]} notifications what the server sent without an id
 * @property {() => string} stderr what the server wrote to stderr so far
 * @property {() => number | null} lastId the id of the last request sent
 * @property {(timeoutMs?: number) => Promise<number | null>} close close stdin and wait for the exit code (kill after timeoutMs)
 */

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * @param {unknown} value
 * @returns {value is McpMessage}
 */
const isMessage = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Spawn a command as Claude Code does: on Windows a script without an extension runs its .cmd twin.
 * @param {string} command
 * @param {ReadonlyArray<string>} args
 * @param {{ cwd: string | undefined, env: NodeJS.ProcessEnv }} options
 */
function spawnServer(command, args, options) {
  const settings = { ...options, stdio: /** @type {["pipe", "pipe", "pipe"]} */ (["pipe", "pipe", "pipe"]), windowsHide: true };
  const twin = `${command}.cmd`;
  if (process.platform !== "win32" || !fs.existsSync(twin)) return spawn(command, [...args], settings);
  const line = [twin.replaceAll("/", "\\"), ...args].map((part) => `"${part}"`).join(" ");
  return spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${line}"`], { ...settings, windowsVerbatimArguments: true });
}

/**
 * Start an MCP server process and talk to it over stdin and stdout.
 * @param {string} command
 * @param {ReadonlyArray<string>} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {McpClient}
 */
export function startMcpServer(command, args, { cwd, env } = {}) {
  const child = spawnServer(command, args, { cwd, env: env ?? process.env });
  /** @type {Map<string | number, (message: McpMessage) => void>} */
  const waiting = new Map();
  /** @type {McpMessage[]} */
  const notifications = [];
  let errors = "";
  let nextId = 0;
  /** @type {number | null} */
  let lastId = null;
  /** @type {Promise<number | null>} */
  const exited = new Promise((resolve) => {
    child.once("exit", (code) => resolve(code));
    child.once("error", (error) => {
      errors += `${command}: ${error.message}\n`;
      resolve(null);
    });
  });
  // A write after the server exited must not crash the caller; the request times out instead.
  child.stdin.on("error", () => undefined);
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    errors += String(chunk);
  });
  createInterface({ input: child.stdout }).on("line", (line) => {
    /** @type {unknown} */
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      errors += `[not JSON on stdout] ${line}\n`;
      return;
    }
    if (!isMessage(parsed)) return;
    const settle = parsed.id === undefined || parsed.id === null ? undefined : waiting.get(parsed.id);
    if (settle && parsed.id !== undefined && parsed.id !== null) {
      waiting.delete(parsed.id);
      settle(parsed);
    } else notifications.push(parsed);
  });

  /** @param {string} line */
  const send = (line) => {
    child.stdin.write(`${line}\n`);
  };

  return {
    request(method, params = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
      const id = ++nextId;
      lastId = id;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiting.delete(id);
          reject(new Error(`${method} got no answer in ${timeoutMs} ms. stderr:\n${errors}`));
        }, timeoutMs);
        waiting.set(id, (message) => {
          clearTimeout(timer);
          resolve(message);
        });
        send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      });
    },
    notify(method, params = {}) {
      send(JSON.stringify({ jsonrpc: "2.0", method, params }));
    },
    send,
    notifications,
    stderr: () => errors,
    lastId: () => lastId,
    async close(timeoutMs = 10_000) {
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), timeoutMs);
      const code = await exited;
      clearTimeout(timer);
      return code;
    },
  };
}
