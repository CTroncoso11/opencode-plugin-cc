---
description: Show each step of an OpenCode task (model, tools, time, cost, diff) and roll the working tree back to any step
argument-hint: '<job-id> [--patch] [--json] | <job-id> --rollback <step> [--dry-run]'
disable-model-invocation: true
allowed-tools: Bash(sh:*)
---

Run the history command and return its output verbatim. Replace `<repo>` with the absolute path of the repository the user is working in (a job ID is found in any workspace).

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" history --cwd "<repo>" $ARGUMENTS
```

If no job ID was given, tell the user to pass one (see `/opencode:status`) and run nothing.

- `history <job-id>` lists the steps of a task run: the model, the tools it called, its time, tokens and cost, and the diff stat of the files it changed. `--patch` shows the full diff of each step. `--json` gives the steps and the job's control data (time breakdown, stall, checkpoints).
- `history <job-id> --rollback <step>` restores the files the job changed after that step to their state after it; `0` is the state before the run. Changes made by others stay. `--dry-run` only lists the files. The job must be finished.
- Exit 1 with a list of files means a conflict: those files changed after the job, and nothing was written. Show the list and stop; do not edit the files to force it.
