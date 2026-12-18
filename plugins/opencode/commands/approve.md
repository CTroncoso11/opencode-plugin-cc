---
description: Approve a pending OpenCode plan (from --plan-first) and build it in the same session
argument-hint: '<plan-job-id> [--model <provider/model|profile>] [--verify "<cmd>"] [--verify-retries <n>] [--background] [notes]'
allowed-tools: Skill Read Write AskUserQuestion Bash
---

User request: $ARGUMENTS

The first word is the ID (or a unique prefix) of a `--plan-first` task whose report ends with `### Plan awaiting approval`. The rest are optional notes for the build, plus routing flags. If no ID is given, run `status --cwd "<repo>"` and ask the user which plan to approve. Approve only when the user asked for it; never approve on your own.

`approve` continues the plan's OpenCode session with the `build` agent. It inherits the plan job's flags (`--verify`, `--verify-retries`, `--model`, limits, an isolated worktree, the `--cwd` folder); `--model`, `--verify` and `--verify-retries` here override them.

Replace `<repo>` with the absolute path of the repository the user is working in. Write the notes, when there are any, to a file in your scratchpad. Run, with a Bash timeout of 600000 ms:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" approve <plan-job-id> --cwd "<repo>" --wait [--prompt-file "<scratchpad>/opencode-approval.md"] [routing flags]
```

`--wait` blocks like `run`: at most 570 s (`--max-wait <s>`, at most 590). With `--background` from the user, use `--background` instead of `--wait` and wait as the `opencode:opencode-runtime` skill describes ("Background waiting").

- Exit 0 or 1 with a `## Job:` report: return it verbatim.
- Exit 2: the build still runs. Wait with `wait-and-result <build-task-id> --cwd "<repo>" --max-wait 570` (Bash timeout 600000 ms) while it exits 2, as the runtime skill describes; the build task ID is in the `OpenCode task started: <task-id>` stderr line.
- Exit 5: OpenCode waits for input. Show the `### Waiting for Input` block, ask the user, and reply with `/opencode:answer`.
- Exit 3: the job is not a pending plan (already approved, revised, or not a `--plan-first` task); the error says which. Return it.

For an isolated build, after the report ask the user whether to apply the changes (`/opencode:undo apply <task-id>`) or discard them (`/opencode:undo discard <task-id>`). If OpenCode is missing or unauthenticated, direct the user to `/opencode:setup`.
