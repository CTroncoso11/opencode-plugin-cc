let current = "";
let entry: string | undefined;

/** Remember the running subcommand, for messages that name it. */
export function setCommandName(name: string): void {
  entry ??= name;
  current = name;
}

export function commandName(): string {
  return current;
}

/** The subcommand the process was started with, also after another one took over (followup runs task). */
export function entryCommandName(): string {
  return entry ?? current;
}
