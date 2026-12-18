---
description: Let a planner split a goal into tasks with disjoint file sets, then run them in parallel worktrees (fanout)
argument-hint: '[--apply] [--dry-run] [--max-tasks <n>] [--planner-model <model>] [--model <model>] [--verify "<cmd>"] [--background] [the goal]'
allowed-tools: Read, Write, AskUserQuestion, Bash(sh:*), Bash(git:*)
---

User request: $ARGUMENTS

`<repo>` is the absolute path of the git repository; pass `--cwd "<repo>"`. Write the goal to a file in your scratchpad and pass `--prompt-file`.

A read-only planner reads the code and answers with tasks, each with the files it may change. No file may be in two tasks; a plan that breaks this goes back to the planner once. The tasks then run as one `fanout`, each told to change only its own files.

1. Preview the split first with `--dry-run` when the goal is large or the user is unsure; show it and ask before the real run:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" fanout-split --cwd "<repo>" --dry-run --prompt-file "<scratchpad>/goal.md" [flags]
```

2. Run it, with a Bash timeout of 600000 ms, passing the user's flags (`--apply`, `--verify`, `--max-tasks`, `--planner-model`, `--model`, `--background`) unchanged:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" fanout-split --cwd "<repo>" --prompt-file "<scratchpad>/goal.md" [flags]
```

3. Return the fanout report verbatim and follow the `/opencode:fanout` rules for waiting (exit 2), `fanout diff|apply|discard <fanout-id>`, and conflicts.

Exit codes are the fanout's: 0 done, 1 a task failed or conflicted or no usable split, 2 still running, 3 bad arguments.
