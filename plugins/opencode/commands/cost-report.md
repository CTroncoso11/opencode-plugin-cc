---
description: Report recorded OpenCode costs grouped by model, command, repo and week, with CSV export
argument-hint: '[--by model,command,repo,week] [--days <n>|--since <YYYY-MM-DD>] [--all] [--csv] [--out <file>] [--json]'
disable-model-invocation: true
allowed-tools: Bash(sh:*)
---

Run the command and return output verbatim. Replace `<repo>` with the absolute path of the repository the user is working in.

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" costs report --cwd "<repo>" $ARGUMENTS
```

- `--by` takes one or more of `model`, `command`, `repo`, `week` (weeks start on Monday); the default is `model`. Several make one row per combination.
- Without `--all` only this repository counts; `--all` counts every repository. The default range is 7 days.
- `--csv` prints CSV only; `--out <file>` also saves it. The costs come from the plugin's audit log, one line per finished job.
