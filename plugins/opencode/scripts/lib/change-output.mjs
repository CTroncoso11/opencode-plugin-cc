// Output of the subcommands that move a job's changes: apply, discard, undo.

/**
 * @param {number} count
 * @returns {string}
 */
function fileCount(count) {
  return `${count} file${count === 1 ? "" : "s"}`;
}

/**
 * Print the outcome as JSON with --json, or as text: one summary line, then
 * the files (or the conflicting files).
 * @param {{ json?: boolean }} options
 * @param {{ files: string[], conflicts: string[] } & Record<string, unknown>} result
 * @param {{ done: (files: string) => string, empty: string, conflict?: string }} messages
 */
export function printChangeResult(options, result, messages) {
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (result.conflicts.length > 0) {
    console.log(messages.conflict);
    for (const file of result.conflicts) console.log(`- ${file}`);
    return;
  }
  if (result.files.length === 0) {
    console.log(messages.empty);
  } else {
    console.log(messages.done(fileCount(result.files.length)));
    for (const file of result.files) console.log(`- ${file}`);
  }
  if (result.leftover) console.log(`The folder ${result.leftover} is still in use and was not deleted; remove it later.`);
}
