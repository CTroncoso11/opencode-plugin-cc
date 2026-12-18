---
description: Send non-agentic jobs (a diff review, file summaries) through a provider batch API: about half the price, answered later
argument-hint: 'submit --kind review|summary --model <provider/model> [--base <ref>] [--diff-file <path>]... [--file <path>]... [--focus <text>] | status [<id>] | results <id> | list'
disable-model-invocation: true
allowed-tools: Bash(sh:*)
---

Run the command and return output verbatim. Replace `<repo>` with the absolute path of the repository the user is working in.

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" costs batch --cwd "<repo>" $ARGUMENTS
```

- Batch is for jobs that need no tools and no waiting: `--kind review` reviews a diff (`--base`, or `--diff-file`), `--kind summary` summarizes each `--file`. The answer comes within a day (exit 2 until it is ready).
- It is available only with `batch.enabled` on (`/opencode:config --set batch.enabled=true`), an `anthropic/` or `openai/` model, and `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` in the environment. Otherwise the command says which of the three is missing. Any other provider has no batch API here: use `/opencode:review` or `/opencode:delegate` instead.
- The prompt is checked for secrets and sent to the provider. A batch holds at most `batch.maxTasks` jobs.
- `status` refreshes unfinished batches; `results <id>` prints the answers once the batch ended.
