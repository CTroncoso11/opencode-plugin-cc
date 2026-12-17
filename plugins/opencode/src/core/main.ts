import type { ExitCode } from "../lib/errors.ts";
import { setup } from "./commands/setup.ts";
import { status } from "./commands/status.ts";
import { CompanionLive } from "./layers.ts";
import { runCommand } from "./runtime.ts";

/** Subcommands implemented with Effect. The companion sends these here. */
export const COMMANDS = { setup, status } as const;

export type CoreCommand = keyof typeof COMMANDS;

export function runCoreCommand(name: CoreCommand, argv: ReadonlyArray<string>): Promise<ExitCode> {
  return runCommand(name, COMMANDS[name](argv), CompanionLive);
}
