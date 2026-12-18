// Exit codes and errors shared by the companion subcommands.

export const EXIT = Object.freeze({
  OK: 0,
  FAILED: 1,
  RUNNING: 2,
  USAGE: 3,
  NOT_FOUND: 4,
  WAITING: 5,
  BUDGET: 6,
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

/** An exit code from a promise-based call; any other value is a failure. */
export const asExitCode = (code: unknown): ExitCode => Object.values(EXIT).find((exit) => exit === code) ?? EXIT.FAILED;

export function usageError(message: string): CompanionError {
  return new CompanionError(message, EXIT.USAGE);
}

/** Collapse a message to one line so callers can show it as-is. */
export function oneLine(message: unknown): string {
  return String(message ?? "").replace(/\s*[\r\n]+\s*/g, " ").trim();
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The `code` of a Node.js system error, such as "ENOENT". */
export function errorCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null || !("code" in err)) return undefined;
  return typeof err.code === "string" ? err.code : undefined;
}

/**
 * A readable message for any thrown value, including OpenCode API errors
 * that carry a tag or an `error` field but no message.
 */
export function errorText(error: unknown): string {
  const record: { readonly name?: unknown; readonly message?: unknown; readonly error?: unknown } =
    typeof error === "object" && error !== null ? error : {};
  const message = typeof record.message === "string" ? record.message : "";
  const text = message || (typeof record.error === "string" ? record.error : "");
  const tag = typeof record.name === "string" && record.name !== "Error" ? record.name : "";
  return [tag, text].filter(Boolean).join(": ") || String(error);
}
