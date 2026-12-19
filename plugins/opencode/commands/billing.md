---
description: Compare the costs the plugin recorded with the provider billing (OpenAI, Anthropic) when an admin key is set
argument-hint: '[--days <n>|--since <YYYY-MM-DD>] [--json]'
disable-model-invocation: true
allowed-tools: Bash(sh:*)
---

Run the command and return output verbatim. Replace `<repo>` with the absolute path of the repository the user is working in.

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" costs billing --cwd "<repo>" $ARGUMENTS
```

- Needs an admin key in the environment: `ANTHROPIC_ADMIN_KEY` or `OPENAI_ADMIN_KEY`, or the variable named in `billing.keys` (`--set billing.keys.openai=MY_VAR`). The key is read from the environment only and is never stored or printed.
- Without a key, or when the provider does not answer, the provider shows "not available" with the reason. Other providers have no billing API here.
- Recorded is what the plugin's jobs cost in every repository; billed is the whole organization, so a difference is normal when the key is used elsewhere.
