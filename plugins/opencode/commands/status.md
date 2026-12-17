---
description: Show running and recent OpenCode jobs for the current repository
argument-hint: '[job-id-prefix] [--all]'
disable-model-invocation: true
allowed-tools: Bash(sh:*)
---

Run the status command and return output verbatim. A running task shows its progress (step, current tool, files touched, tokens and cost so far) and the OpenCode background jobs of its session. Replace `<repo>` with the absolute path of the repository the user is working in.

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" status --cwd "<repo>" $ARGUMENTS
```
