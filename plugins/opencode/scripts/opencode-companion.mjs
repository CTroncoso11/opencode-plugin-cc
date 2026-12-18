#!/usr/bin/env node

// OpenCode Companion - CLI entry point for the Claude Code plugin.
// Talks to OpenCode's V2 HTTP API through the released client.
// Each subcommand lives in commands/<name>.mjs, or in src/core/commands/ once
// it is ported to Effect; commands/index.mjs lists them.
//
// Every subcommand accepts --cwd <dir> (alias --workspace <dir>) to choose
// the workspace instead of the process working directory.
//
// Exit codes: 0 ok, 1 failed (job or OpenCode error), 2 job still running,
// 3 usage error, 4 job not found or ambiguous, 5 job waits for input.

import process from "node:process";

import { EXIT, CompanionError, usageError, oneLine } from "./lib/errors.mjs";
import { setCommandName } from "../src/lib/command-name.ts";
import { COMMANDS, loadCommand, loadExtensions } from "./commands/index.mjs";

const [subcommand, ...subcommandArgv] = process.argv.slice(2);

async function main() {
  const command = await loadCommand(subcommand);
  if (!command) {
    throw usageError(`Unknown subcommand "${subcommand ?? ""}". Available: ${Object.keys(COMMANDS).join(", ")}.`);
  }
  setCommandName(subcommand);
  if (!command.core) await loadExtensions();
  return (await command.run(subcommandArgv)) ?? EXIT.OK;
}

function finish(code) {
  process.exitCode = code;
  // An idle keep-alive socket must not hold the process open.
  setTimeout(() => process.exit(code), 1000).unref();
}

main().then(finish, (err) => {
  console.error(`opencode-companion ${subcommand ?? ""}: ${oneLine(err?.message ?? err)}`);
  finish(err instanceof CompanionError ? err.exitCode : EXIT.FAILED);
});
