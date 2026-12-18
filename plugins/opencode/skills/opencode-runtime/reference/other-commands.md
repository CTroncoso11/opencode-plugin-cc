# Exit codes and other subcommands

| Code | Meaning |
| --- | --- |
| 0 | Success (job completed, command done) |
| 1 | Job failed or was cancelled, or OpenCode returned an error |
| 2 | Job still running (`run` or `wait-and-result` reached `--max-wait`, `result` on an active job) |
| 3 | Usage error: unknown option, bad `--cwd`, unreadable `--prompt-file`, bad model, a prompt that looks like it has secrets |
| 4 | Job not found, or the ID prefix matches more than one job |
| 5 | Job waits for input; reply with `answer` |
| 6 | Stopped by the budget (the MCP tools report it in `exitCode`) |

Errors are one line on stderr, prefixed with `opencode-companion <subcommand>:`.

- `status <task-id>` shows a running task's live progress (step, current tool, files touched, tokens and cost) and its OpenCode background jobs; use it instead of reading the log.
- `prune [--days <n>] [--max-jobs <n>] [--dry-run] [--all] [--json]` removes old finished jobs with their logs. Run it only when the user asks; a light prune already runs after task runs.
- `setup` and `doctor` warn when the OpenCode server is newer than the bundled client (a newer major server cannot be used); pass it on to the user.
- `sync-rules --cwd "<repo>"` copies the repository's `CLAUDE.md` and `.claude/CLAUDE.md` (with `@path` imports inside the repository inlined) into a managed block of `AGENTS.md`. Text outside the block is kept. `--check` exits 1 when the block is out of date, `--dry-run` prints the result, `--remove` deletes the block, `--source <path>` (repeatable) and `--target <path>` choose other files. Run it only when the user asks.
- `statusline` prints one line (active jobs, today's spend) for a status bar.
