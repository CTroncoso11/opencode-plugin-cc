---
name: opencode-result-handling
description: Guidance for returning OpenCode terminal reports and inspecting task progress
user-invocable: false
---

# OpenCode Result Handling

## Returning Results

Return the companion's terminal report verbatim. It starts with `## Job: <id>` and lists type, status, agent, model, duration, OpenCode session ID, workspace and files changed, then the output or the error, and `### Usage`. Claude dispatches and waits directly through Bash. Return OpenCode's report rather than implementing a substitute solution.

A job stopped by a watchdog failed; its status reads `failed (stopped: budget)` (or `size`, `timeout`), and its error starts with `budget:`, `size:` or `timeout:`. Do not retry such a job without the user's consent, because a retry spends more.

Sections that need Claude to act:

- `### Isolated Worktree`: branch, path, state (`pending`, `applied`, `discarded`, `undone`, `published`), the patch file and, while pending, the diff. A pending worktree waits for `apply <task-id>` or `discard <task-id>`; ask the user which one. `published`: `open-pr` pushed the branch and opened the pull request (its URL is in the report); nothing is left to apply.
- `### Edit Rules`: warns about files changed outside the `--allow-path` rules. Point such files out to the user.
- `### Verify`: the `--verify` result. A failed verify also fails the job.
- `### Plan awaiting approval` (`--plan-first`): the output is a plan and nothing was changed. Ask the user, then `approve <job-id>`, or revise with `task --resume-job <job-id> --plan-first` (see the `opencode-runtime` skill).
- `### Waiting for Input`: see below.
- A fanout, best-of or queue report has a table of child jobs. Return it verbatim; the commands under "Next:" are for the user to choose, not for Claude to run unasked.

Sections not listed here (`### Model Routing`, `### Usage`, `### Limits`, summary and review reports, `### Undone`, `### OpenCode Background Jobs`) are in `reference/report-sections.md`. A summary report (`--summary`) has a `Full Report` line naming the full file: return the summary verbatim, and read the file only when details are needed.

## Resuming Sessions

`task --resume-last` reuses the latest task session in the workspace (filtered to the current Claude session when known). `task --resume-job <task-id>` reuses that one finished task's session; use it when several jobs run in parallel. Tasks started by `fanout`, `best-of` or `queue` are never picked by `--resume-last`. `followup <task-id> --prompt-file <file>` does the same from any folder, keeps the job's agent, model and title, and records the new job's `parentJobId`.

## Inspecting Progress

Claude can inspect progress when needed while a background Bash waiter handles completion.

### Job Status

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" status <task-id> --json
```

A job ID is found from any folder, so `--cwd` is not needed with an ID. Without an ID, pass `--cwd "<repo>"` to list that workspace's jobs of the current Claude session; `--all` lists every session's jobs in every workspace. Filters: `--status <status[,status]>` (a status, or `active` / `finished`), `--title <text>` and `--limit <n>`.

- `status <id> --json` prints `{ schemaVersion, workspaceRoot, job }`. When no job matches it prints `job: null` with `error: "not_found" | "ambiguous"` and exits 4.
- `status --json` prints `{ schemaVersion, workspaceRoot, running: Job[], latestFinished: Job | null, recent: Job[] }`.
- `job.status` is `pending`, `queued`, `running`, `waiting-input`, `completed`, `failed` or `cancelled`. `job.progress` has live steps, tool, files, tokens and cost; `job.opencodeSessionId` names the session.

The full key list (`schemaVersion: 3`) is in `reference/status-json.md`. The prompt text is never part of the status output.

### Session Messages

Use the V2 CLI to inspect the session trace. In Git Bash on Windows, set `MSYS_NO_PATHCONV=1` so the path is not rewritten:

```bash
MSYS_NO_PATHCONV=1 opencode api get /api/session/<sessionId>/message
```

Get `<sessionId>` from `job.opencodeSessionId`. The response has `data` (messages) and `cursor`. Messages have `type`, `time`, and assistant `content[]`: `text` is visible output, `reasoning` is separate from it, `tool` describes an invocation (`part.tool`, `part.input`, `part.state`). A completed tool-call message does not mean the job finished: use companion status for completion.

### Waiting for Input

A job with status `waiting-input` is paused on an OpenCode question or permission request. `result` and `wait-and-result` exit with 5 and print a `### Waiting for Input` block. Show it to the user, ask for the answer, and send it:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" answer <task-id> "<answer>"
```

Do not answer for the user. After the reply, wait for the result again with the same task ID.

## When to Ask the User

If session messages show repeated errors or prolonged lack of progress, ask whether to cancel or continue. Cancel only when the user requests it:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" cancel <task-id>
```
