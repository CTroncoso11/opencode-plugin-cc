---
description: Choose a model for each profile (cheap, balanced, strong) with the prices side by side
argument-hint: '[--provider <name>] [--search <text>] [--scope global|workspace]'
disable-model-invocation: true
allowed-tools: AskUserQuestion, Bash(sh:*)
---

User request: $ARGUMENTS

Replace `<repo>` with the absolute path of the repository the user is working in.

1. Show the models and the suggestions. Return the table verbatim.

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" costs wizard --cwd "<repo>" $ARGUMENTS
```

2. Ask the user which model each profile should use (`cheap`, `balanced`, `strong`, or their own profile names), with AskUserQuestion. Offer the suggested model first and its price in the option text. Skip this step when the table says no prices are available.
3. Store the answers. `--apply` is repeatable; `--apply-suggested` stores the suggestions as they are. The default scope is global; `--scope workspace` saves for this repository only.

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" costs wizard --cwd "<repo>" --apply cheap=<provider/model> --apply strong=<provider/model>
```

Prices are USD per 1M tokens from the OpenCode server's model list; the server must be running. Use a profile with `--model <profile>`, or make it the default with `/opencode:config --set-model <profile>`.
