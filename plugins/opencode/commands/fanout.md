---
description: Run several OpenCode tasks in parallel, each in its own git worktree, then check for conflicts and apply them one after another
argument-hint: '[--apply] [--background] [--concurrency <n>] [--model <model|profile>] [--setup "<cmd>"] [--verify "<cmd>"] [what each task should do]'
allowed-tools: Read, Write, AskUserQuestion, Bash(sh:*), Bash(git:*)
---

User request: $ARGUMENTS

Split the request into independent tasks that touch different files where possible. Each task runs in its own git worktree from `HEAD`, so a task must not depend on another task's result. Ask the user if the split is not clear.

A worktree has only committed files: no uncommitted changes and no ignored files such as `node_modules`, `.env` or build output. When the tasks or `--verify` need them, add `--setup "<cmd>"` (for example `--setup "npm ci"`); it runs in each worktree before its task starts, and a failed setup fails that task.

1. Write the tasks to a JSON file in your scratchpad: a list of `{ "title": "<short title>", "prompt": "<full prompt with the context it needs>" }` objects. A task may add `"model"` (a model or profile name) or `"agent"`.
2. Run, with a Bash timeout of 600000 ms, replacing `<repo>` with the absolute repository path and passing the user's flags (`--apply`, `--concurrency`, `--model`, `--setup`, `--verify`, other task flags) unchanged:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" fanout --cwd "<repo>" --tasks-file "<scratchpad>/fanout-tasks.json" [flags]
```

   The tasks run under a detached coordinator, so stopping this command never stops them. The command waits at most 570 s (`--max-wait <s>` changes it). If the fanout is still running then, it exits 2 and its last line is JSON with `"status":"running"` and the next command: wait with `sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" wait-and-result <fanout-id> --cwd "<repo>" --max-wait 570` (repeat while it exits 2). With `--background` it returns at once; wait the same way.
3. Return the `## Job:` report verbatim. Its table lists each task's status, changed files, verify result, cost and what happened to its changes; "Files changed by more than one task" names possible conflicts.
4. Without `--apply`, the changes stay in the task worktrees. Show them with `fanout diff <fanout-id> [n]`. Ask the user before you run `fanout apply <fanout-id> [n ...]` (applies one task after the other into the working tree; a task with a conflict writes nothing and keeps its worktree) or `fanout discard <fanout-id> [n ...]` (removes the worktrees).

Exit codes: 0 every task completed (and applied, with `--apply`); 1 a task failed or had a conflict; 2 still running after the wait; 3 bad arguments, not a git repository, or a repository with no commits. `fanout apply|discard|diff` exit 2 while the fanout or one of its tasks still runs.

To stop a fanout, run `cancel <fanout-id>`; it also cancels the running tasks and keeps their worktrees. Remove them with `fanout discard <fanout-id>` when the user agrees. If OpenCode is missing or unauthenticated, direct the user to `/opencode:setup`.
