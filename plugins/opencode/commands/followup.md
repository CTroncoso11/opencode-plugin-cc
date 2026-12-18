---
description: Continue a finished OpenCode task's session with a new message
argument-hint: "<task-id> [--background] [--model <provider/model|profile>] [--recipe <name>] [--file <path>]... [--title <text>] [--notify] <message>"
allowed-tools: Skill Read Write AskUserQuestion Bash
---

User request: $ARGUMENTS

The first word is the task ID (or a unique prefix) of a finished OpenCode task. The rest is the message for that task's OpenCode session, plus optional routing flags. Ask for a missing task ID or message before dispatching; `/opencode:status` lists recent task IDs.

`followup` continues the job's own session with the same agent and model (unless `--agent` / `--model` is given, or a `--recipe` sets its own), keeps its title, and records the new job as a follow-up of the old one. It takes the same options as `task`, except `--resume-last`, `--resume-job` and `--fresh`. The job is found in any workspace; it runs in the workspace of the original job.

Invoke `Skill` with `skill: "opencode:opencode-runtime"` and follow its dispatch and waiting flow, with one change: start the job with `followup` instead of `task`. Write the message to a file and pass it with `--prompt-file`. Replace `<repo>` with the absolute path of the current repository; a relative `--file` path starts there:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" followup <task-id> --cwd "<repo>" --background --prompt-file "<scratchpad>/opencode-followup.md" [routing flags]
```

Then wait for the new task ID with `wait-and-result` as the skill describes. Default to foreground waiting unless `--background` was requested.

Return the companion's terminal OpenCode report verbatim, without commentary. If OpenCode is missing or unauthenticated, direct the user to `/opencode:setup`.
