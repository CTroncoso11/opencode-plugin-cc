---
description: Show or set the weekly and monthly budget of this project, with alerts at 50, 80 and 100 percent
argument-hint: '[--set-weekly <usd|off>] [--set-monthly <usd|off>] [--scope workspace|global] [--check] [--json]'
disable-model-invocation: true
allowed-tools: Bash(sh:*)
---

Run the command and return output verbatim. Replace `<repo>` with the absolute path of the repository the user is working in.

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" costs budget --cwd "<repo>" $ARGUMENTS
```

- Without options it shows the spend since Monday and since the first of the month against each budget, for this project only.
- `--set-weekly 20 --set-monthly 60` saves the budgets (`off` removes one), and the alert percents 50, 80 and 100 when none are set. `--scope workspace` (default) is for this repository; `--scope global` for every repository.
- Alerts are written to the job log (and a desktop notification when `notify` is on) when a job ends and the spend passes a percent. Each percent alerts once per week or month. `--check` raises the pending alerts now.
- Budgets only alert. They never stop a job; use `--max-cost` or the daily budget for that.
