# Task options

Per-option details for `task`, `run`, `followup` and `review`. Read it when the user asks for one of these options or a flag fails.

## Model and agent

- `--model` takes `provider/model[#variant]` or a saved profile name. Without it the companion uses `OPENCODE_PLUGIN_MODEL`, then the `commandModels` setting for the command, then the default saved with `config --set-model`, then the agent's configured model. A bad model id fails at once with exit code 3 and names the bad part.
- `models` lists the models with price and context size; `config` shows and saves the default model, `profiles`, `commandModels` (`task`, `review`, `gate`, `verify`) and `escalate`. Use them to answer questions about which model runs; do not change settings unless the user asks.
- `--escalate` retries a failed task (also one whose `--verify` failed) with the next profile in the `escalate` setting; `--escalate=cheap,smart` gives the list for one call (always with `=`; `--escalate cheap,smart` fails with exit code 3). The retry resumes the same OpenCode session with a note about the failure and the original task. It is not used after a cancel, a budget or limit stop, a missing permission or an invalid request. `--max-cost` and `--max-steps` count for the whole chain. Pass it only when the user asks for it or a saved workflow uses it.
- With `--escalate`, keep using the first task ID: `run` and `wait-and-result` follow the retry jobs and print the report of the last attempt, `result` prints the last attempt's report (exit code 2 while a retry runs), and `cancel` stops the attempt that runs now.
- `--recipe <name>` wraps the prompt in a saved template and sets its default agent and model (explicit `--agent` and `--model` win). Built-in recipes: `tests`, `bugfix`, `refactor`, `docs`; the `recipes` setting adds or replaces recipes. Pass the target as the prompt, for example "the date parser in src/date.js".

## Sessions

- Map `--resume` to `--resume-last`. Pass `--resume-job <task-id>` unchanged; it continues that one task's session. For `--fresh`, omit both.
- `followup <task-id> --cwd "<repo>" --background --prompt-file <file>` continues a finished task with a new message. It keeps the job's session, agent, model and title, and takes the other task options; an explicit `--agent` / `--model` or a `--recipe` replaces the inherited agent and model.

## Limits and reports

- Watchdog flags, passed unchanged when the user gives them: `--max-cost <usd>`, `--max-steps <n>`, `--max-files <n>`, `--max-lines <n>`, `--timeout <duration>` (`90s`, `10m`, `1h30m`; a plain number is seconds; at most `24d`). The settings `budgets.perJobUSD`, `budgets.dailyUSD` and `limits.*` give defaults (`config --set budgets.dailyUSD=5`). The daily budget also stops `review` and skips the stop review gate. A task that passes a limit is stopped and fails with a stop reason that starts with `budget:`, `size:` or `timeout:`. A size or cost limit passed between two checks is listed in the report as passed after the run.
- `--summary` gives a short report: the `## Job:` header, a `Full Report` line with the path of the full report file, short lines of the other sections and the first lines of the output. Use it when Claude only needs the outcome; `--full` overrides a `reportMode: "summary"` setting. A task keeps the choice for later `wait-and-result` and `result` calls. Read the full file only when details are needed.
- `--title <text>` names the job in status, the report and notifications. Pass a short label when several jobs run at once. The prompt text never appears in status.
- `--name <name>` and `--tag <tag>` (repeatable) label a task or review. Every subcommand that takes a job also takes a reference: `last`, `@failed`, `@running`, `@completed`, `@cancelled`, `@latest-<type>` or `@<name>` (the newest match).
- `--notify` shows a desktop notification when the job ends, also when it fails before OpenCode starts (the `notify` setting makes it the default). `review` takes `--notify` and `--title` too.
- `--file <path>` (repeatable) attaches a file or folder to the prompt. Paths are relative to `--cwd` and must lie inside the workspace; a file may be at most 2 MiB. Prefer it to pasting file contents.

## Isolation and safety

- `--isolation auto` is the default: a write task gets its own worktree only when another write task already runs in place; `--isolation none` never does.
- `--isolate` or `--isolation worktree` always runs in a new git worktree on branch `opencode/<task-id>`; the repository stays untouched.
- `--allow-path '<glob>'` once per glob, in single quotes so the shell does not expand it: edits elsewhere are denied. `*` also matches `/`, a glob without `/` matches at any depth, and a leading `./` anchors it at the repository root.
- `--allow-protected` permits edits to `.env*`, lockfiles, migrations and the `protectedPaths` setting (denied by default); `--allow-secrets` skips the secret check. Never add either yourself.
- `undo <task-id> [--dry-run]` reverts the files OpenCode changed in a finished or cancelled task (or discards an isolated task's worktree). Files that others changed while the task ran are left alone and listed. It exits with 1 and writes nothing when a file changed after the task. Run it only when the user asks.
- `apply` writes nothing when a file conflicts (exit 1, the files are listed); `--keep` keeps the worktree folder to look at, and a later `discard` or `undo` removes it.

## Review

`review --cwd "<repo>"` takes no prompt file: `--focus "<text>"` for one concern, `--scope staged` for staged changes only, `--base <ref>` for a branch diff, `--adversarial` for a second model that challenges the changes, `--no-cache` to skip the cached review of the same changes. Return its `## Job:` report verbatim.
