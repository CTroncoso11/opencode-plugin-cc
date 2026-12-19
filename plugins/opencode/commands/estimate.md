---
description: Estimate the tokens and cost of a task or a review before it runs, and warn above the thresholds
argument-hint: '[--kind task|review] [--model <model>] [--file <path>]... [--base <ref>] [--output-tokens <n>] [--json] <task text>'
disable-model-invocation: true
allowed-tools: Bash(sh:*)
---

Run the command and return output verbatim. Replace `<repo>` with the absolute path of the repository the user is working in.

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" costs estimate --cwd "<repo>" $ARGUMENTS
```

- Nothing runs and no OpenCode session starts. The estimate counts the prompt, `--file` attachments and, for `--kind review`, the diff against `--base` (or HEAD).
- The price comes from the model list of the running OpenCode server, or from `pricing.fallback`. Without a price the cost is "unknown".
- A warning shows when the estimate passes `estimate.warnUSD` or `estimate.warnTokens` (`/opencode:config --set estimate.warnUSD=1`).
- `task --estimate` and `run --estimate` print the same estimate and stop.
