# Waiting and answering

Read it when a job runs longer than one call, runs in the background, or waits for input.

## Waiting longer

When `run` exits 2, call this with a Bash timeout of 600000 ms, up to 25 rounds (about 4 hours with the `run` call, the default job timeout). The job ID is found from any folder, so `--cwd` is optional here:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" wait-and-result <task-id> --max-wait 570
```

`wait-and-result` reconciles server-side completion itself when a detached worker exited before saving its result. A dead worker alone does not mean the OpenCode session finished. Its exit codes are the same as for `run`. After 25 rounds: report the task ID and that waiting timed out; the job may still run. Offer `/opencode:status`, `/opencode:result` or `/opencode:cancel` rather than a duplicate job. If a `run` call itself timed out, take the task ID from its stderr line and wait the same way; never start the task again.

## Background waiting

Start the job and capture the `task-...` ID from the first stdout line (`OpenCode task started in background: <task-id>`):

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" task --background --cwd "<repo>" --prompt-file "<scratchpad>/opencode-prompt.md"
```

Then launch this loop through `Bash` with `run_in_background: true`:

```bash
for ((round = 0; round < 25; round++)); do
  sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" wait-and-result <task-id> --max-wait 570
  code=$?
  if [ "$code" -ne 2 ]; then
    exit "$code"
  fi
done
printf '%s\n' 'OpenCode task <task-id> is still running after 25 wait rounds; check /opencode:status or /opencode:result.'
exit 2
```

Return a brief started acknowledgement with the task ID. Claude's background Bash completion notification brings the result back; no Monitor or Agent is needed. On completion, return the `## Job:` report verbatim. A timeout or waiter failure is not job completion; check status/result for the same ID before retrying. When the waiter ends with exit 5, answer as below, then start the waiter again.

## Answering OpenCode

A detached task (`run`, `task --background`, `followup`, `approve`, and the children of fanout, best-of and queue) may stop at an OpenCode question or permission request. The status is then `waiting-input`, and `wait-and-result` and `result` exit with 5 and print a `### Waiting for Input` block that lists each item: a question with numbered options, or a permission request with its action and resources.

Show that block to the user and ask for the answer (`AskUserQuestion` with the listed options when it fits). Never answer on the user's behalf. Then reply:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" answer <task-id> "<answer>"
```

- A permission request takes `once`, `always` or `reject`, optionally followed by a reason. `always` saves the approval in OpenCode for this project; send it only when the user asks.
- A question takes an option label, an option number, or free text when the question allows it; a multi-select takes a comma-separated list; several fields take `--field <key>=<value>` each.
- `--reject [reason]` refuses a permission request or dismisses a question; `--item <id>` picks one of several items. Dismissing a question ends OpenCode's step: the model can go on or ask again, or the job fails ("Step interrupted"). Check with `wait-and-result <task-id>`; if it failed, continue with `followup <task-id>` when the user wants to go on.
- Exit 0: the reply was sent. If it prints `Still waiting:`, ask about those items too; otherwise wait again with the same task ID. Exit 3: the answer does not fit; the error names the options or fields.

The user can also reply with `/opencode:answer <task-id> <answer>`. `--no-questions` keeps OpenCode from asking questions (permission requests are still relayed). When nobody can answer (a script or an unattended run), use `--unattended`: the question tool stays denied and a permission request fails the job at once.
