// Runs a code mode script: `sh run.sh script <file.mjs|file.ts> [args...]`.
// OPENCODE_API holds the file URL of the API module next to this file
// (dist/api.mjs, or src/api.ts from source), so the script loads it with
// `await import(process.env.OPENCODE_API)`. The script sees its own arguments
// in process.argv.slice(2). A rejected OpenCodeApiError ends the process with
// its exit code.

import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const API_ENV = "OPENCODE_API";
const USAGE_EXIT = 3;

const apiModule = new URL(import.meta.url.endsWith(".ts") ? "./api.ts" : "./api.mjs", import.meta.url).href;

function exitCodeOf(error: unknown): number {
  const code = typeof error === "object" && error !== null && "exitCode" in error ? error.exitCode : undefined;
  return typeof code === "number" && Number.isInteger(code) && code > 0 ? code : 1;
}

function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const kind = "kind" in error && typeof error.kind === "string" ? ` (${error.kind})` : "";
  return `${error.message}${kind}`;
}

function finish(code: number): void {
  process.exitCode = code;
  // An idle keep-alive socket must not hold the process open.
  setTimeout(() => process.exit(code), 1000).unref();
}

async function main(): Promise<number> {
  process.argv.splice(1, 1);
  const file = process.argv[1];
  if (!file) {
    console.error("opencode script: usage: run.sh script <file.mjs|file.ts> [args...]");
    return USAGE_EXIT;
  }
  process.env[API_ENV] = apiModule;
  await import(pathToFileURL(path.resolve(file)).href);
  return typeof process.exitCode === "number" ? process.exitCode : 0;
}

main().then(finish, (error: unknown) => {
  console.error(`opencode script: ${describe(error)}`);
  finish(exitCodeOf(error));
});
