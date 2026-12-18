---
description: Show running and recent OpenCode jobs for the current repository
argument-hint: '[job-id-prefix] [--all] [--status <status[,status]>] [--title <text>] [--limit <n>]'
disable-model-invocation: true
allowed-tools: Bash(sh:*)
---

Run the status command and return output verbatim. A running task shows its progress (step, current tool, files touched, tokens and cost so far) and the OpenCode background jobs of its session. Replace `<repo>` with the absolute path of the repository the user is working in.

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" status --cwd "<repo>" $ARGUMENTS
```

Without options it lists this Claude session's jobs in the repository. `--all` lists every session's jobs in every workspace. `--status` keeps jobs with these statuses (`running`, `completed`, `failed`, `cancelled`, ..., or the groups `active` and `finished`), `--title` keeps jobs whose title contains the text, and `--limit` caps how many jobs are listed.

A job shown as `waiting for input` lists what OpenCode asks; the user replies with `/opencode:answer <job-id> <answer>`.
