---
name: opencode-runtime
description: Delegate directly to OpenCode when the user requests it, Claude is stuck, or a substantial debugging or implementation task needs a second pass. Use the companion runtime without a Claude subagent.
user-invocable: false
allowed-tools: Skill Read Write AskUserQuestion Bash
---

# OpenCode Runtime

Call the companion directly from the main Claude thread. OpenCode performs the investigation and implementation; Claude prepares context, dispatches, and returns the report.

Inside a subagent or a Workflow script, do not follow this skill: use the `opencode:opencode-worker` agent (writable) or the `opencode:opencode-investigator` agent (read-only) with `--cwd <absolute folder>` in its prompt. They wrap the same companion calls.

Always start the companion through the launcher, which picks Bun 1.4+ when it is installed and Node 22+ otherwise:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" <subcommand> [options]
```

Two rules for every call:

- Pass `--cwd "<repo>"`, where `<repo>` is the absolute path of the repository the work is for. The Bash tool's working directory resets between calls and is often not the repository.
- Never put the prompt on the command line. Write it to a file with the Write tool and pass `--prompt-file <absolute path>`. Quotes, `$`, `&`, `%`, backticks and newlines then reach OpenCode unchanged.

## Prepare and route

Invoke the inline `opencode:opencode-prompting` skill when preparing a prompt. Send the prepared prompt, not raw slash-command arguments. Keep routing selections separate from task text.

Unless the user supplied `--resume`, `--resume-job` or `--fresh`, check:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" task-resume-candidate --cwd "<repo>" --json
```

If `available: true`, ask once whether to continue the current OpenCode session (`--resume`) or start a new one (`--fresh`). Recommend continue for follow-ups, otherwise new. If unavailable, proceed.

- Pass explicit `--model` and `--agent` selections; otherwise leave them unset. `--model` takes `provider/model[#variant]` or a saved profile name. Without `--model` the companion uses `OPENCODE_PLUGIN_MODEL`, then the `commandModels` setting for the command, then the default saved with `config --set-model`, then the agent's configured model. A bad model id fails at once with exit code 3 and names the bad part.
- Map `--resume` to `--resume-last`. Pass `--resume-job <task-id>` unchanged; it continues that one task's session. For `--fresh`, omit both.
- Writable work is the default (`build` agent). For read-only work, select `--agent plan` (the companion enforces read-only permissions for this selection). Resolve a conflicting explicit agent selection with the user before dispatch.
- Foreground (`--wait`) is the default. `--background` selects a Claude background Bash waiter, not a Claude subagent.

## Dispatch once

Write the prepared prompt to a file in your scratchpad (for example `<scratchpad>/opencode-prompt.md`), then run:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" task --background --cwd "<repo>" --prompt-file "<scratchpad>/opencode-prompt.md"
```

Apply the routing selections above. Capture the `task-...` ID from the first stdout line (`OpenCode task started in background: <task-id>`). The companion's `--background` starts its tracked worker in both execution modes so each foreground wait can stay within Bash's execution limit. The worker reads the prompt from the job record, never from a command line.

## Foreground waiting

Call the following with a Bash timeout of 600000 ms, up to 20 rounds. The job ID is found from any folder, so `--cwd` is optional here:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" wait-and-result <task-id> --max-wait 480
```

`wait-and-result` reconciles server-side completion itself when a detached worker exited before saving its result. A dead worker alone does not mean the OpenCode session finished.

- Exit 0: the job completed. Return stdout verbatim; it starts with `## Job:`.
- Exit 1 with a `## Job:` report on stdout: the job failed or was cancelled. Return the report verbatim; stderr has the reason on one line.
- Exit 2: the job is still running (stdout is one JSON line with `status`, `elapsed`, `task_id`, `workspace`, `log_file`); wait again using the same task ID.
- Exit 5: OpenCode waits for input (see "Answering OpenCode" below). Answer, then wait again using the same task ID.
- Exit 3 (bad arguments) or 4 (job not found), or no report: report `ERROR: companion dispatch failed (<stderr line>)`.
- After 20 timeouts: report the task ID and that waiting timed out; the OpenCode job may still be running. Offer `/opencode:status`, `/opencode:result`, or `/opencode:cancel` rather than dispatching a duplicate job.

## Background waiting

Launch this shell loop through `Bash` with `run_in_background: true`, replacing `<task-id>` with the captured ID:

```bash
for ((round = 0; round < 20; round++)); do
  sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" wait-and-result <task-id> --max-wait 480
  code=$?
  if [ "$code" -ne 2 ]; then
    exit "$code"
  fi
done
printf '%s\n' 'OpenCode task <task-id> is still running after 20 wait rounds; check /opencode:status or /opencode:result.'
exit 2
```

Return a brief started acknowledgement with the OpenCode task ID. Let Claude's background Bash completion notification bring the result back; no extra Monitor or Agent is needed. On completion, return the terminal `## Job:` report verbatim. A timeout or waiter failure is not job completion; check status/result for the same ID before retrying anything. When the waiter ends with exit 5, OpenCode waits for input: answer it as below, then start the waiter again.

## Answering OpenCode

A background task may stop at an OpenCode question or permission request. The job status is then `waiting-input`, and `wait-and-result` and `result` exit with 5 and print the report with a `### Waiting for Input` block that lists each item: a question with its numbered options, or a permission request with its action and resources.

Show that block to the user and ask for the answer (use `AskUserQuestion` with the listed options when it fits). Never answer on the user's behalf. Then reply:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" answer <task-id> "<answer>"
```

- A permission request takes `once`, `always` or `reject`, optionally followed by a reason. `always` saves the approval in OpenCode for this project, so it stays after the job; send it only when the user asks for it.
- A question takes an option label, an option number, or free text when the question allows it (an option named by a number is matched by its name); a multi-select takes a comma-separated list; several fields take `--field <key>=<value>` each.
- `--reject [reason]` refuses a permission request or dismisses a question; `--item <id>` picks one of several items.
- Exit 0: the reply was sent. If it prints `Still waiting:`, ask the user about those items too; otherwise go back to waiting with the same task ID. Exit 3: the answer does not fit; the error names the options or fields.

The user can also reply with `/opencode:answer <task-id> <answer>`. To keep OpenCode from asking questions at all, start the task with `--no-questions`; permission requests are still relayed. When nobody can answer (a script or an unattended run), start it with `--unattended`: the question tool stays denied and a permission request fails the job at once, as a foreground task does.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success (job completed, command done) |
| 1 | Job failed or was cancelled, or OpenCode returned an error |
| 2 | Job still running (`wait-and-result` timed out, `result` on an active job) |
| 3 | Usage error: unknown option, bad `--cwd`, unreadable `--prompt-file`, bad model |
| 4 | Job not found, or the ID prefix matches more than one job |
| 5 | Job waits for input (`wait-and-result` or `result` on a `waiting-input` job); reply with `answer` |

Errors are one line on stderr, prefixed with `opencode-companion <subcommand>:`.

For progress inspection or failure handling, invoke the inline `opencode:opencode-result-handling` skill so its plugin paths resolve too. Report dispatch failures without substituting a Claude implementation.
