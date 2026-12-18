#!/usr/bin/env node

// OpenCode Companion - CLI entry point for the Claude Code plugin.
// Talks to OpenCode's V2 HTTP API through the released client.
// Each subcommand lives in src/core/commands/<name>.ts; src/lib/commands.ts
// lists them.
//
// Every subcommand accepts --cwd <dir> (alias --workspace <dir>) to choose
// the workspace instead of the process working directory.
//
// Exit codes: 0 ok, 1 failed (job or OpenCode error), 2 job still running,
// 3 usage error, 4 job not found or ambiguous, 5 job waits for input.

import process from "node:process";
import { setCommandName } from "./lib/command-name.ts";
import { COMMANDS, isCommand, runCommand } from "./lib/commands.ts";
import { CompanionError, EXIT, messageOf, oneLine, usageError, type ExitCode } from "./lib/errors.ts";

const [subcommand, ...subcommandArgv] = process.argv.slice(2);

async function main(): Promise<number> {
  if (!isCommand(subcommand)) throw usageError(`Unknown subcommand "${subcommand ?? ""}". Available: ${COMMANDS.join(", ")}.`);
  setCommandName(subcommand);
  return runCommand(subcommand, subcommandArgv);
}

function finish(code: number): void {
  process.exitCode = code;
  // An idle keep-alive socket must not hold the process open.
  setTimeout(() => process.exit(code), 1000).unref();
}

main().then(finish, (err: unknown) => {
  console.error(`opencode-companion ${subcommand ?? ""}: ${oneLine(messageOf(err))}`);
  const code: ExitCode = err instanceof CompanionError ? err.exitCode : EXIT.FAILED;
  finish(code);
});
