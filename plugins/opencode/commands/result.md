---
description: Show final output for a finished OpenCode job, including session ID for resuming
argument-hint: '[job-id-prefix]'
disable-model-invocation: true
allowed-tools: Bash(sh:*)
---

Run the result command and return output verbatim. Replace `<repo>` with the absolute path of the repository the user is working in (a job ID is found in any workspace; without an ID the newest finished or waiting job of this workspace is shown).

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" result --cwd "<repo>" $ARGUMENTS
```

- Do not fix any issues mentioned in the result output.
- Exit 5 means the job waits for input: the report lists the questions or permission requests. Ask the user and reply with `/opencode:answer <job-id> <answer>`; never answer for the user.
