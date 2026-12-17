---
description: List the OpenCode models with price, context size and variants, and show which profiles and commands use them
argument-hint: '[--provider <id>] [--search <text>] [--all] [--json]'
disable-model-invocation: true
allowed-tools: Bash(sh:*)
---

Run the models command and return its output verbatim. Replace `<repo>` with the absolute path of the repository the user is working in (workspace settings can change the profiles).

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" models --cwd "<repo>" $ARGUMENTS
```

- By default only enabled chat models are listed. `--all` adds disabled, deprecated and non-chat models.
- `--provider <id>` keeps one provider; `--search <text>` matches the model id or name.
- Prices are USD per 1M tokens: input / output / cache read. `free` means OpenCode reports no price.
- The "Used as" column names the server default and the profiles that point at the model. The "Model routing" part shows the model each command (task, review, gate, verify) uses and why.
- To save a profile or a command default, use `/opencode:config`.
