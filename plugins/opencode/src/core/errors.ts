import { Cause, Data, Effect, Exit, Option } from "effect";
import { CompanionError, EXIT, messageOf, oneLine, type ExitCode } from "../lib/errors.ts";

export { messageOf };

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

/** A job waits for an answer to a question or permission request (exit 5). */
export class JobWaitingError extends Data.TaggedError("JobWaitingError")<{ readonly message: string; readonly jobId?: string }> {}

export class GitError extends Data.TaggedError("GitError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

type CauseFields = { readonly message: string; readonly cause: unknown };

/** A constructor of a failure that carries `cause` and its message. */
const withCause = <E>(make: (fields: CauseFields) => E) => (cause: unknown): E => make({ message: messageOf(cause), cause });

export const commandFailed = withCause((fields) => new CommandFailedError(fields));
export const stateError = withCause((fields) => new StateError(fields));
export const gitError = withCause((fields) => new GitError(fields));

/** The cross-process state lock was not free in time. */
export class LockTimeoutError extends Data.TaggedError("LockTimeoutError")<{ readonly message: string; readonly path: string }> {}

/** A watchdog stopped a job: its stop reason starts with "budget:", "size:" or "timeout:". */
export class BudgetExceededError extends Data.TaggedError("BudgetExceededError")<{ readonly message: string; readonly cause?: unknown }> {}
export class SizeExceededError extends Data.TaggedError("SizeExceededError")<{ readonly message: string; readonly cause?: unknown }> {}
export class TimeoutExceededError extends Data.TaggedError("TimeoutExceededError")<{ readonly message: string; readonly cause?: unknown }> {}

/** An apply found conflicts; nothing was written. */
export class WorktreeConflictError extends Data.TaggedError("WorktreeConflictError")<{
  readonly message: string;
  readonly conflicts: ReadonlyArray<string>;
}> {}

export class VerifyFailedError extends Data.TaggedError("VerifyFailedError")<{ readonly message: string; readonly output: string }> {}

/** OpenCode needs a permission the run may not relay. */
export class PermissionNeededError extends Data.TaggedError("PermissionNeededError")<{ readonly message: string }> {}

/** The OpenCode server is too old for an API the command needs; the message says which version and how to update. */
export class CapabilityMissingError extends Data.TaggedError("CapabilityMissingError")<{
  readonly message: string;
  readonly capability: string;
  readonly minVersion: string;
}> {}

/** Every failure a companion command may end with. */
export type CompanionFailure =
  | UsageError
  | NotFoundError
  | JobRunningError
  | JobWaitingError
  | CommandFailedError
  | OpenCodeError
  | StateError
  | GitError
  | LockTimeoutError
  | BudgetExceededError
  | SizeExceededError
  | TimeoutExceededError
  | WorktreeConflictError
  | VerifyFailedError
  | PermissionNeededError
  | CapabilityMissingError;

/** A synchronous call whose throw becomes a CommandFailedError. */
export const attempt = <A>(run: () => A): Effect.Effect<A, CompanionFailure> => Effect.try({ try: run, catch: commandFailed });

/** An asynchronous call whose rejection becomes a CommandFailedError. */
export const attemptPromise = <A>(run: () => Promise<A>): Effect.Effect<A, CompanionFailure> => Effect.tryPromise({ try: run, catch: commandFailed });

/** A defect (a throw outside attempt) becomes a failure, so a boundary that handles failures sees it too. */
export const defectsAsFailures = <A, R>(self: Effect.Effect<A, CompanionFailure, R>): Effect.Effect<A, CompanionFailure, R> =>
  self.pipe(Effect.catchDefect((defect) => Effect.fail(commandFailed(defect))));

const EXIT_CODE_BY_TAG = {
  UsageError: EXIT.USAGE,
  NotFoundError: EXIT.NOT_FOUND,
  JobRunningError: EXIT.RUNNING,
  JobWaitingError: EXIT.WAITING,
  CommandFailedError: EXIT.FAILED,
  OpenCodeError: EXIT.FAILED,
  StateError: EXIT.FAILED,
  GitError: EXIT.FAILED,
  LockTimeoutError: EXIT.FAILED,
  BudgetExceededError: EXIT.BUDGET,
  SizeExceededError: EXIT.FAILED,
  TimeoutExceededError: EXIT.FAILED,
  WorktreeConflictError: EXIT.FAILED,
  VerifyFailedError: EXIT.FAILED,
  PermissionNeededError: EXIT.FAILED,
  CapabilityMissingError: EXIT.FAILED,
} as const satisfies Record<CompanionFailure["_tag"], ExitCode>;

export function exitCodeOf(failure: CompanionFailure): ExitCode {
  return EXIT_CODE_BY_TAG[failure._tag];
}

/** Map an error thrown by a promise-based module (src/lib). */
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
    case EXIT.WAITING:
      return new JobWaitingError({ message });
    case EXIT.BUDGET:
      return new BudgetExceededError({ message, cause: error });
    default:
      return new CommandFailedError({ message, cause: error });
  }
}

const INTERRUPTED = "interrupted";

/** The error a promise-based caller expects for a failure: what was thrown, else a CompanionError with the failure's exit code. */
export function legacyErrorOfFailure(failure: CompanionFailure): Error {
  const original: unknown = "cause" in failure ? failure.cause : undefined;
  return original instanceof Error ? original : new CompanionError(failure.message, exitCodeOf(failure));
}

/** The error a promise-based caller expects from a program that failed; an interruption rejects with `interrupted`. */
export function legacyErrorOf(cause: Cause.Cause<CompanionFailure>, interrupted = INTERRUPTED): Error {
  const failure = Cause.findErrorOption(cause);
  if (Option.isSome(failure)) return legacyErrorOfFailure(failure.value);
  if (Cause.hasInterruptsOnly(cause)) return new CompanionError(interrupted);
  const defect = Cause.squash(cause);
  return defect instanceof Error ? defect : new Error(messageOf(defect));
}

export interface Outcome {
  readonly exitCode: ExitCode;
  /** One line for stderr; undefined when the command already reported. */
  readonly message?: string;
}

export interface FailureInfo {
  /** The failure's tag; `Interrupted` and `Defect` for a cause without a typed failure. */
  readonly tag: CompanionFailure["_tag"] | "Interrupted" | "Defect";
  readonly exitCode: ExitCode;
  /** One line. */
  readonly message: string;
}

/** The tag, exit code and message of a failed program's cause. */
export function failureInfo(cause: Cause.Cause<CompanionFailure>): FailureInfo {
  const failure = Cause.findErrorOption(cause);
  if (Option.isSome(failure)) return { tag: failure.value._tag, exitCode: exitCodeOf(failure.value), message: oneLine(failure.value.message) };
  if (Cause.hasInterruptsOnly(cause)) return { tag: "Interrupted", exitCode: EXIT.FAILED, message: INTERRUPTED };
  return { tag: "Defect", exitCode: EXIT.FAILED, message: oneLine(messageOf(Cause.squash(cause))) };
}

/** The process outcome of a finished command program. */
export function outcomeOf(exit: Exit.Exit<ExitCode, CompanionFailure>): Outcome {
  if (Exit.isSuccess(exit)) return { exitCode: exit.value };
  const { exitCode, message } = failureInfo(exit.cause);
  return { exitCode, message };
}
