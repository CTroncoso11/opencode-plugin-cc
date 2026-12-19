---
description: Check whether a new plugin release exists and show how to update it
argument-hint: '[--offline] [--json]'
disable-model-invocation: true
allowed-tools: Bash(sh:*)
---

Run the update command and return output verbatim. Replace `<repo>` with the absolute path of the repository the user is working in.

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" update --cwd "<repo>" $ARGUMENTS
```

- It compares the installed plugin with the `release` branch. When a newer release exists, tell the user to run the printed `/plugin marketplace update` and `/plugin update` commands, then `/reload-plugins`. Do not run them yourself: they are Claude Code commands.
- `--offline` skips the network and only prints the installed version and the steps.
