---
description: Show or change the OpenCode companion settings (default model, profiles, per-command models, escalation, limits)
argument-hint: '[--set <key>=<value>|--unset <key>|--set-model <model|profile>|--unset-model] [--scope global|workspace] [--json]'
disable-model-invocation: true
allowed-tools: Bash(sh:*)
---

Run the config command and return its output verbatim. Replace `<repo>` with the absolute path of the repository the user is working in.

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" config --cwd "<repo>" $ARGUMENTS
```

- Without a change option it only shows the settings, the model each command uses, the profiles and the escalate list.
- One change per call. `--scope global` (the default) changes the plugin settings; `--scope workspace` saves an override for this repository only.
- A model value is `provider/model`, `provider/model#variant` or a profile name. When the OpenCode service runs, the model is checked against its model list (in a folder OpenCode is still loading, the check waits for the full list); a bad value fails with exit code 3 and nothing is saved. When OpenCode lists no models, the value is saved with a warning on stderr.
- The stop review gate uses `gate.model`, then `commandModels.gate`, then the plan agent's model.

Examples:

| Goal | Arguments |
| --- | --- |
| Save a profile | `--set profiles.cheap=deepseek/deepseek-flash` |
| Default model (or profile) | `--set-model cheap` |
| Model for one command | `--set commandModels.review=smart` (`task`, `review`, `gate`, `verify`) |
| Model for the stop review gate | `--set gate.model=cheap` |
| Escalation order | `--set escalate=cheap,smart` |
| Limits | `--set limits.maxFiles=20` |
| Remove a setting | `--unset commandModels.review` |

Use `/opencode:models` to see the model ids, prices and context sizes.
