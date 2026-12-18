---
description: Queue OpenCode tasks and run them one after another in the workspace, or list, remove and clear queued tasks
argument-hint: 'add [--title <text>] [task flags] <task> | list | run [--wait] [--stop-on-failure] | remove <item-id> | clear [--all]'
allowed-tools: Read, Write, Bash(sh:*)
---

User request: $ARGUMENTS

The queue runs tasks one after another in the workspace itself (not in worktrees), under one detached runner that also takes tasks added while it runs. Replace `<repo>` with the absolute path of the repository the user is working in.

- `add`: write the task's prompt, with the context it needs, to `<scratchpad>/opencode-queue-task.md`, then run the line below. Pass `--title` and the task flags (`--model`, `--verify`, `--escalate`, limits, ...) unchanged. `--isolate` is not supported; suggest `/opencode:fanout` for tasks that should run in worktrees.

  ```bash
  sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" queue add --cwd "<repo>" --prompt-file "<scratchpad>/opencode-queue-task.md" [--title "<title>"] [task flags]
  ```

- `list`, `remove <item-id>`, `clear [--all]`: run `sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" queue <action> --cwd "<repo>" [arguments]`. `clear` removes finished items; `--all` also removes queued ones. Only queued items can be removed.
- `run`: start the runner with `sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" queue run --cwd "<repo>" [--stop-on-failure]` and return its output. With `--wait` from the user, add `--wait` and use a Bash timeout of 600000 ms: it waits at most 570 s, and exit 2 means the runner still works; wait with `wait-and-result <queue-id> --cwd "<repo>" --max-wait 570` while it exits 2.

Return the command output verbatim. A queued task that stops at an OpenCode question or permission request makes `wait-and-result` on that task exit 5; show the `### Waiting for Input` block, ask the user, and reply with `/opencode:answer`. `cancel <queue-id>` stops the runner and its running task. If OpenCode is missing or unauthenticated, direct the user to `/opencode:setup`.
