// Output of the subcommands that move a job's changes: apply, discard, undo.

/**
 * @param {number} count
 * @returns {string}
 */
function fileCount(count) {
  return `${count} file${count === 1 ? "" : "s"}`;
}

const NOTES = [
  ["skipped", "Left alone: these files changed while the job ran, but not by OpenCode."],
  ["ignored", "Not restored: OpenCode changed these files, but git ignores them, so no snapshot holds their old content."],
];

/**
 * @param {string} heading
 * @param {string[]} files
 */
function printList(heading, files) {
  console.log(heading);
  for (const file of files) console.log(`- ${file}`);
}

/**
 * Print the outcome as JSON with --json, or as text: one summary line, then
 * the files (or the conflicting files), then the files left alone.
 * @param {{ json?: boolean }} options
 * @param {{ files: string[], conflicts: string[], skipped?: string[], ignored?: string[], unverified?: boolean, leftover?: string|null } & Record<string, unknown>} result
 * @param {{ done: (files: string) => string, empty: string, conflict?: string }} messages
 */
export function printChangeResult(options, result, messages) {
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (result.conflicts.length > 0) {
    printList(messages.conflict, result.conflicts);
    return;
  }
  if (result.files.length === 0) console.log(messages.empty);
  else printList(messages.done(fileCount(result.files.length)), result.files);
  for (const [key, heading] of NOTES) {
    if (result[key]?.length > 0) printList(heading, result[key]);
  }
  if (result.unverified) {
    console.log("Warning: the OpenCode server did not report which files the job changed, so this covers every change made in the workspace while the job ran.");
  }
  if (result.leftover) console.log(`The folder ${result.leftover} is still in use and was not deleted; remove it later.`);
}
