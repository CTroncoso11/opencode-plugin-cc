// Output of the subcommands that move a job's changes: apply, discard, undo.

const fileCount = (count: number): string => `${count} file${count === 1 ? "" : "s"}`;

const NOTES = [
  ["skipped", "Left alone: these files changed while the job ran, but not by OpenCode."],
  ["ignored", "Not restored: OpenCode changed these files, but git ignores them, so no snapshot holds their old content."],
] as const;

function printList(heading: string, files: ReadonlyArray<string>): void {
  console.log(heading);
  for (const file of files) console.log(`- ${file}`);
}

export interface ChangeResult {
  readonly files: ReadonlyArray<string>;
  readonly conflicts: ReadonlyArray<string>;
  readonly skipped?: ReadonlyArray<string> | undefined;
  readonly ignored?: ReadonlyArray<string> | undefined;
  readonly unverified?: boolean | undefined;
  readonly leftover?: string | null | undefined;
  readonly [key: string]: unknown;
}

export interface ChangeMessages {
  readonly done: (files: string) => string;
  readonly empty: string;
  readonly conflict?: string;
}

/**
 * Print the outcome as JSON with --json, or as text: one summary line, then
 * the files (or the conflicting files), then the files left alone.
 */
export function printChangeResult(options: { readonly json?: unknown }, result: ChangeResult, messages: ChangeMessages): void {
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (result.conflicts.length > 0) {
    printList(messages.conflict ?? "Conflicting files:", result.conflicts);
    return;
  }
  if (result.files.length === 0) console.log(messages.empty);
  else printList(messages.done(fileCount(result.files.length)), result.files);
  for (const [key, heading] of NOTES) {
    const files = result[key];
    if (files && files.length > 0) printList(heading, files);
  }
  if (result.unverified) {
    console.log("Warning: the OpenCode server did not report which files the job changed, so this covers every change made in the workspace while the job ran.");
  }
  if (result.leftover) console.log(`The folder ${result.leftover} is still in use and was not deleted; remove it later.`);
}
