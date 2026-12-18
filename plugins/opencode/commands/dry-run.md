---
description: Show the plan, the cost estimate and the files a write command would probably touch, without running it
argument-hint: '<task|run|followup|fanout|best-of> [--model <model>] [--models <a,b>] [--task <text>]... [--tasks-file <path>] [--file <path>]... [--json] [task text]'
disable-model-invocation: true
allowed-tools: Bash(sh:*)
---

Run the command and return output verbatim. Replace `<repo>` with the absolute path of the repository the user is working in.

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" costs dry-run --cwd "<repo>" $ARGUMENTS
```

- Nothing runs: no session, no worktree, no write. The first word is the command to preview.
- `fanout` takes `--task` (repeatable) or `--tasks-file`; `best-of` takes `--models a,b[,c]` and counts one run per model.
- The files are a guess from the words of the prompt and the tracked file names; the real plan is the agent's (`--plan-first`).
- `task --dry-run` prints the same preview for the same flags (`--model` profile, `--cheap-first`, `--escalate`, ...) and stops. A task names what chose its model and prices each escalation or fallback step.
