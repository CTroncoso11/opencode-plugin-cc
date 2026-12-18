---
description: Answer a question or permission request that an OpenCode job waits on
argument-hint: '<job-id-prefix> <answer> [--item <id>] [--field <key>=<value>] [--reject]'
allowed-tools: Bash
---

Reply to what a `waiting-input` OpenCode job asks, then keep waiting for its result. Replace `<repo>` with the absolute path of the repository the user is working in (a job ID is found in any workspace).

If `$ARGUMENTS` has no job ID or no answer, run `status --cwd "<repo>"`, show the waiting questions verbatim, and ask the user for the answer. Never invent an answer: send only what the user said.

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" answer --cwd "<repo>" $ARGUMENTS
```

- A permission request takes `once`, `always` or `reject`, optionally followed by a reason (`allow always` also means `always`). `always` saves the approval in OpenCode for this project, so it stays after the job; send it only when the user says `always`.
- A question takes an option label, an option number, or free text when the question allows it. An option named by a number (for example `3`) is matched by its name, not by its position. A multi-select takes a comma-separated list. A question with several fields takes `--field <key>=<value>` per field.
- `--reject [reason]` refuses a permission request or dismisses a question. `--item <id>` picks one of several waiting items. Dismissing a question ends OpenCode's step: the model can go on or ask again, or the job fails ("Step interrupted"); the output says how to check with `wait-and-result` and continue with `followup`.

Return the command output verbatim.

- Exit 0 and the output says `OpenCode continues`: start this waiter with `Bash` and `run_in_background: true`, replacing `<task-id>` with the job ID, and return when it is started. Its completion brings back the report; return it verbatim.

  ```bash
  for ((round = 0; round < 25; round++)); do
    sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" wait-and-result <task-id> --max-wait 570
    code=$?
    if [ "$code" -ne 2 ]; then
      exit "$code"
    fi
  done
  exit 2
  ```

- Exit 0 and the output lists `Still waiting:` items: show them and ask the user for the next answer.
- Exit 0 and the output says the question was dismissed: return the output; do not start a waiter.
- The waiter exits 2 after its 25 rounds: the job may still run. Report the job ID and offer `/opencode:status`, `/opencode:result` or `/opencode:cancel`.
- Exit 5 from the waiter: OpenCode asked something new. Show the `### Waiting for Input` block and ask the user.
- Exit 3: the answer does not fit the question (the error names the options or fields). Show the error and ask again.
- Exit 1 or 4: the job is not waiting, or it was not found. Return the error line.
