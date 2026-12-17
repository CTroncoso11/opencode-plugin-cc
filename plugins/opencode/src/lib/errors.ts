// Exit codes and errors shared by the companion subcommands.

export const EXIT = Object.freeze({
  OK: 0,
  FAILED: 1,
  RUNNING: 2,
  USAGE: 3,
  NOT_FOUND: 4,
} as const);

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

export class CompanionError extends Error {
  readonly exitCode: ExitCode;

  constructor(message: string, exitCode: ExitCode = EXIT.FAILED) {
    super(message);
    this.name = "CompanionError";
    this.exitCode = exitCode;
  }
}

export function usageError(message: string): CompanionError {
  return new CompanionError(message, EXIT.USAGE);
}

/** Collapse a message to one line so callers can show it as-is. */
export function oneLine(message: unknown): string {
  return String(message ?? "").replace(/\s*[\r\n]+\s*/g, " ").trim();
}

/** The `code` of a Node.js system error, such as "ENOENT". */
export function errorCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null || !("code" in err)) return undefined;
  return typeof err.code === "string" ? err.code : undefined;
}
