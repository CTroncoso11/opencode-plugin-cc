// Output of the subcommands that move a job's changes: apply, discard, undo.

export interface ChangeResult {
  readonly files: ReadonlyArray<string>;
  readonly conflicts: ReadonlyArray<string>;
  readonly skipped?: ReadonlyArray<string> | undefined;
  readonly ignored?: ReadonlyArray<string> | undefined;
  readonly unverified?: boolean | undefined;
  readonly leftover?: string | null | undefined;
}

export interface ChangeMessages {
  readonly done: (files: string) => string;
  readonly empty: string;
  readonly conflict?: string;
}

function fileCount(count: number): string {
  return `${count} file${count === 1 ? "" : "s"}`;
}

const NOTES = [
  ["skipped", "Left alone: these files changed while the job ran, but not by OpenCode."],
  ["ignored", "Not restored: OpenCode changed these files, but git ignores them, so no snapshot holds their old content."],
] as const;

const list = (heading: string | undefined, files: ReadonlyArray<string>) => [String(heading), ...files.map((file) => `- ${file}`)];

/**
 * The outcome as JSON with --json, or as text: one summary line, then the
 * files (or the conflicting files), then the files left alone.
 */
export function changeResultLines<R extends ChangeResult>(options: { readonly json?: boolean | undefined }, result: R, messages: ChangeMessages): string[] {
  if (options.json) return [JSON.stringify(result, null, 2)];
  if (result.conflicts.length > 0) return list(messages.conflict, result.conflicts);
  const lines = result.files.length === 0 ? [messages.empty] : list(messages.done(fileCount(result.files.length)), result.files);
  for (const [key, heading] of NOTES) {
    const files = result[key] ?? [];
    if (files.length > 0) lines.push(...list(heading, files));
  }
  if (result.unverified) {
    lines.push("Warning: the OpenCode server did not report which files the job changed, so this covers every change made in the workspace while the job ran.");
  }
  if (result.leftover) lines.push(`The folder ${result.leftover} is still in use and was not deleted; remove it later.`);
  return lines;
}

/** Print changeResultLines on stdout. */
export function printChangeResult<R extends ChangeResult>(options: { readonly json?: boolean | undefined }, result: R, messages: ChangeMessages): void {
  for (const line of changeResultLines(options, result, messages)) console.log(line);
}
