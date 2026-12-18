let current = "";

/** Remember the running subcommand, for messages that name it. */
export function setCommandName(name: string): void {
  current = name;
}

export function commandName(): string {
  return current;
}
