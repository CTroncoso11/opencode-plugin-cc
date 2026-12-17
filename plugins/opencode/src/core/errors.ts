import { Cause, Data, Exit, Option } from "effect";
import { CompanionError, EXIT, oneLine, type ExitCode } from "../lib/errors.ts";

export class UsageError extends Data.TaggedError("UsageError")<{ readonly message: string }> {}

export class NotFoundError extends Data.TaggedError("NotFoundError")<{ readonly message: string }> {}

export class JobRunningError extends Data.TaggedError("JobRunningError")<{ readonly message: string }> {}

export class CommandFailedError extends Data.TaggedError("CommandFailedError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class OpenCodeError extends Data.TaggedError("OpenCodeError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class StateError extends Data.TaggedError("StateError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

/** Every failure a companion command may end with. */
export type CompanionFailure =
  | UsageError
  | NotFoundError
  | JobRunningError
  | CommandFailedError
  | OpenCodeError
  | StateError;

const EXIT_CODE_BY_TAG = {
  UsageError: EXIT.USAGE,
  NotFoundError: EXIT.NOT_FOUND,
  JobRunningError: EXIT.RUNNING,
  CommandFailedError: EXIT.FAILED,
  OpenCodeError: EXIT.FAILED,
  StateError: EXIT.FAILED,
} as const satisfies Record<CompanionFailure["_tag"], ExitCode>;

export function exitCodeOf(failure: CompanionFailure): ExitCode {
  return EXIT_CODE_BY_TAG[failure._tag];
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Map an error thrown by a JavaScript module that is not migrated yet. */
export function fromLegacy(error: unknown): CompanionFailure {
  const message = messageOf(error);
  if (!(error instanceof CompanionError)) return new CommandFailedError({ message, cause: error });
  switch (error.exitCode) {
    case EXIT.USAGE:
      return new UsageError({ message });
    case EXIT.NOT_FOUND:
      return new NotFoundError({ message });
    case EXIT.RUNNING:
      return new JobRunningError({ message });
    default:
      return new CommandFailedError({ message, cause: error });
  }
}

export interface Outcome {
  readonly exitCode: ExitCode;
  /** One line for stderr; undefined when the command already reported. */
  readonly message?: string;
}

/** The process outcome of a finished command program. */
export function outcomeOf(exit: Exit.Exit<ExitCode, CompanionFailure>): Outcome {
  if (Exit.isSuccess(exit)) return { exitCode: exit.value };
  const failure = Cause.findErrorOption(exit.cause);
  if (Option.isSome(failure)) return { exitCode: exitCodeOf(failure.value), message: oneLine(failure.value.message) };
  if (Cause.hasInterruptsOnly(exit.cause)) return { exitCode: EXIT.FAILED, message: "interrupted" };
  return { exitCode: EXIT.FAILED, message: oneLine(messageOf(Cause.squash(exit.cause))) };
}
