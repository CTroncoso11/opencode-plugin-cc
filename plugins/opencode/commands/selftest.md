---
description: Run one live check of OpenCode setup, a tiny task, the MCP server and the hooks
argument-hint: '[--skip-task] [--model <model>] [--max-wait <seconds>] [--json]'
disable-model-invocation: true
allowed-tools: Bash(sh:*)
---

Run the selftest command and return output verbatim. Replace `<repo>` with the absolute path of the repository the user is working in.

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" selftest --cwd "<repo>" $ARGUMENTS
```

- It runs `setup`, a tiny read-only task (this costs a few tokens; `--skip-task` leaves it out), the plugin's MCP server over stdio and its hooks, and prints PASS, FAIL or SKIP for each.
- Exit 1 means a check failed. Show the output and stop; do not try to fix the setup.
