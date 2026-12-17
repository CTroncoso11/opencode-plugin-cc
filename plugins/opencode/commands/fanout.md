---
description: Run several OpenCode tasks in parallel, each in its own git worktree, then check for conflicts and apply them one after another
argument-hint: '[--apply] [--background] [--concurrency <n>] [--model <model|profile>] [--verify "<cmd>"] [what each task should do]'
allowed-tools: Read, Write, AskUserQuestion, Bash(sh:*), Bash(git:*)
---

User request: $ARGUMENTS

Split the request into independent tasks that touch different files where possible. Each task runs in its own git worktree from `HEAD` (uncommitted changes are not in the worktrees), so a task must not depend on another task's result. Ask the user if the split is not clear.

1. Write the tasks to a JSON file in your scratchpad: a list of `{ "title": "<short title>", "prompt": "<full prompt with the context it needs>" }` objects. A task may add `"model"` (a model or profile name) or `"agent"`.
2. Run, with a Bash timeout of 600000 ms, replacing `<repo>` with the absolute repository path and passing the user's flags (`--apply`, `--concurrency`, `--model`, `--verify`, other task flags) unchanged:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" fanout --cwd "<repo>" --tasks-file "<scratchpad>/fanout-tasks.json" [flags]
```

   For long work add `--background`, capture the `fanout-...` ID from the first line, and wait with `sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" wait-and-result <fanout-id> --max-wait 480` (repeat while it exits 2).
3. Return the `## Job:` report verbatim. Its table lists each task's status, changed files, verify result, cost and what happened to its changes; "Files changed by more than one task" names possible conflicts.
4. Without `--apply`, the changes stay in the task worktrees. Show them with `fanout diff <fanout-id> [n]`. Ask the user before you run `fanout apply <fanout-id> [n ...]` (applies one task after the other into the working tree; a task with a conflict writes nothing and keeps its worktree) or `fanout discard <fanout-id> [n ...]` (removes the worktrees).

Exit codes: 0 every task completed (and applied, with `--apply`); 1 a task failed or had a conflict; 3 bad arguments or not a git repository. If OpenCode is missing or unauthenticated, direct the user to `/opencode:setup`.
