import type { ExitCode } from "../lib/errors.ts";
import { runCommand } from "./runtime.ts";

type Run = (argv: ReadonlyArray<string>) => Promise<ExitCode>;

/**
 * Subcommands implemented with Effect. The companion sends these here. Each
 * module exports its program and the Layer of the services it uses, and is
 * loaded on demand, so a call loads only its own code.
 */
const COMMANDS = {
  setup: async (argv) => {
    const { setup, layer } = await import("./commands/setup.ts");
    return runCommand("setup", setup(argv), layer);
  },
  status: async (argv) => {
    const { status, layer } = await import("./commands/status.ts");
    return runCommand("status", status(argv), layer);
  },
} as const satisfies Record<string, Run>;

export type CoreCommand = keyof typeof COMMANDS;

export function runCoreCommand(name: CoreCommand, argv: ReadonlyArray<string>): Promise<ExitCode> {
  return COMMANDS[name](argv);
}
