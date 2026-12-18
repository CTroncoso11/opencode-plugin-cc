#!/usr/bin/env node

// OpenCode Companion - CLI entry point for the Claude Code plugin.
// Talks to OpenCode's V2 HTTP API through the released client.
// Each subcommand lives in scripts/commands/<name>.mjs, or in
// src/core/commands/ once it is ported to Effect; src/lib/commands.ts lists them.
//
// Every subcommand accepts --cwd <dir> (alias --workspace <dir>) to choose
// the workspace instead of the process working directory.
//
// Exit codes: 0 ok, 1 failed (job or OpenCode error), 2 job still running,
// 3 usage error, 4 job not found or ambiguous, 5 job waits for input.

import process from "node:process";
import { setCommandName } from "./lib/command-name.ts";
import { COMMANDS, loadCommand } from "./lib/commands.ts";
import { CompanionError, EXIT, messageOf, oneLine, usageError, type ExitCode } from "./lib/errors.ts";
import { loadExtensions } from "./lib/extensions.ts";

const [subcommand, ...subcommandArgv] = process.argv.slice(2);

async function main(): Promise<number> {
  const command = await loadCommand(subcommand);
  if (!command || subcommand === undefined) {
    throw usageError(`Unknown subcommand "${subcommand ?? ""}". Available: ${Object.keys(COMMANDS).join(", ")}.`);
  }
  setCommandName(subcommand);
  if (!command.core) await loadExtensions();
  return (await command.run(subcommandArgv)) ?? EXIT.OK;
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
