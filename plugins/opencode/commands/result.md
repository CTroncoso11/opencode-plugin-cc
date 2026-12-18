---
description: Show final output for a finished OpenCode job, including session ID for resuming
argument-hint: '[job-id-prefix] [--summary|--full]'
disable-model-invocation: true
allowed-tools: Bash(sh:*)
---

Run the result command and return output verbatim. Replace `<repo>` with the absolute path of the repository the user is working in (a job ID is found in any workspace; without an ID the newest finished or waiting job of this workspace is shown).

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" result --cwd "<repo>" $ARGUMENTS
```

- For a task started with `--escalate`, the first task ID shows the report of the last attempt. While a retry still runs, the command exits with code 2; use `wait-and-result`.
- `--summary` prints a short report and writes the full one to the file named in its `Full Report` line; `--full` overrides a `reportMode: "summary"` setting. Without either flag, a task started with `--summary` prints a summary again.
- Do not fix any issues mentioned in the result output.
- Exit 5 means the job waits for input: the report lists the questions or permission requests. Ask the user and reply with `/opencode:answer <job-id> <answer>`; never answer for the user.
- A report that ends with `### Plan awaiting approval` waits for the user's decision: approve it with `/opencode:approve <job-id> [notes]` only when the user asks.
