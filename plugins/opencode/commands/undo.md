---
description: Revert an OpenCode task's changes, or apply or discard an isolated task's worktree
argument-hint: '<task-id> [--dry-run] | apply <task-id> [--keep] | discard <task-id>'
disable-model-invocation: true
allowed-tools: Bash(sh:*)
---

Replace `<repo>` with the absolute path of the repository the user is working in (a job ID is found in any workspace).

- If `$ARGUMENTS` starts with `apply` or `discard`, run that subcommand with the rest of the arguments:

  ```bash
  sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" <apply|discard> --cwd "<repo>" <rest of the arguments>
  ```

- Otherwise run undo:

  ```bash
  sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" undo --cwd "<repo>" $ARGUMENTS
  ```

Return the output verbatim. If no task ID was given, tell the user to pass one (see `/opencode:status`) and run nothing.

- `undo <task-id>` reverts the files OpenCode changed in the repository during the task, also after `cancel`. Changes made before the task, and files others changed while it ran, stay (they are listed as left alone). For an isolated task (`--isolate`) it discards the worktree, or reverses the changes if they were already applied. `--dry-run` only lists the files.
- `apply <task-id>` copies an isolated task's changes into the repository's working tree; `--keep` keeps its worktree folder to look at. `discard <task-id>` removes the worktree and its branch; after `apply --keep` it removes only the kept folder and branch, and the applied changes stay.
- Exit 1 with a list of files means a conflict: those files changed after the task, and nothing was written. Show the list and stop; do not edit the files to force it.
