---
description: Write a local HTML dashboard of OpenCode jobs, spend, success rate and time saved, and open it
argument-hint: '[--days <n>] [--all] [--no-open] [--out <file>] [--json]'
disable-model-invocation: true
allowed-tools: Bash(sh:*)
---

Run the dashboard command and return output verbatim. Replace `<repo>` with the absolute path of the repository the user is working in.

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" dashboard --cwd "<repo>" $ARGUMENTS
```

- The page covers the last 30 days by default (`--days` takes 1 to 90). `--all` counts every workspace. `--no-open` only writes the file; `--out` chooses where. `--json` prints the numbers instead.
- It reads the stored jobs, so jobs removed by retention are not counted. Time saved is the run time of completed jobs.
