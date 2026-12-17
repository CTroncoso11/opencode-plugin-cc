---
description: Show OpenCode spend per day, model and workspace, and the daily budget
argument-hint: '[--days <n>|--since <YYYY-MM-DD>] [--all] [--json]'
disable-model-invocation: true
allowed-tools: Bash(sh:*)
---

Run the cost command and return output verbatim. Replace `<repo>` with the absolute path of the repository the user is working in.

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" cost --cwd "<repo>" $ARGUMENTS
```

- The report covers the last 7 days by default. `--days <n>` (1 to 90) or `--since <YYYY-MM-DD>` changes the range.
- Without `--all`, only this workspace is counted. `--all` counts every workspace and lists the spend per workspace from both sources.
- "Plugin jobs" comes from the plugin's audit log (one line per finished job or stop review gate). "OpenCode server" comes from the server's session statistics and also counts sessions that the plugin did not start.
