---
name: opencode-result-handling
description: Guidance for returning OpenCode terminal reports and inspecting task progress
user-invocable: false
---

# OpenCode Result Handling

## Returning Results

Return the companion's terminal report verbatim. It starts with `## Job: <id>` and always lists type, status, agent, model, duration, OpenCode session ID, workspace and files changed (from `git diff --stat` between the worktree before and after the job; changes made before the job are not counted; outside git, from OpenCode's session diff over the job's own prompts, or the files its write tools changed). A second list may follow with the job's title, recipe, the job it follows up (`Follow-up of`), attached files, the `opencode://session/<id>` link that opens the session in the OpenCode app, and the `followup` command that continues it. Then come the output or the error, the diff stat when files changed, and `### OpenCode Background Jobs` when the session started shells or subagents that run on their own (`ended` means OpenCode no longer lists the job). A `### Model Routing` section follows the header when a profile chose the model (`Profile: <name> (<source>)`) or when `--escalate` ran: `Escalated From: <job>` on a retry, `Escalated To: <job> (profile, model)` on the failed attempt it replaced, or `Not Escalated: <reason>` when no retry was started. The last attempt of a chain adds `Chain: <n> attempts, $<cost>, <steps> steps` for all attempts together. A retry's files changed count from the first attempt. `status` marks a replaced attempt with `escalated to <job>` and a retry with `retry of <job>`. The report is not a full session trace.

After the output come `### Usage` (cost in USD, input, output, reasoning and cache tokens, steps, and the cache hit rate with the estimated saving from cache reads) and, when limits were set or passed, `### Limits`. A job stopped by a watchdog failed; its status reads `failed (stopped: budget)` (or `size`, `timeout`), and its error and the `Stopped` line start with `budget:`, `size:` or `timeout:`. A `Size check` line says when the file and line limits were counted without git. Do not retry such a job without the user's consent, because a retry spends more.

Every finished job is also written to the workspace's audit log (`audit.jsonl` in the state dir). Stop review gates are logged there too. `/opencode:cost` (`cost` subcommand) shows the spend per day, model and workspace from that log and from the OpenCode server.

A summary report (`--summary`, or the `reportMode: "summary"` setting) has the same `## Job:` header plus a `Full Report` line and one line for each other report field (title, deep link, cost and tokens, limits that stopped the job or passed after the run, the verify result, the isolated worktree's state with its `apply` / `discard` next step, model routing, review cache), then the blocks that need an answer or a choice (`### Waiting for Input`, `### Plan awaiting approval`, the fanout, best-of or queue table), and only the first lines of the output. The `Full Report` line names a file with the full report. Return the summary verbatim too; read that file only when the user or the next step needs the details. A task started with `--summary` keeps it for later `result` and `wait-and-result` calls; `result <id> --full` prints the full report again.

A review report can add `Review Cache` (a reused review: `hit, reused <job> from <time>`, or `skipped (--no-cache)`), `Adversarial Model` and `Adversarial Session` lines, a `Focus:` or `Note:` line under `Target:` (a note explains a local `main`/`master` base or a fallback to the working tree when no base branch is usable), a `Nothing to review` body when git shows no change in the target, and a `## Adversarial Review` part (or an `Adversarial Review: failed: <reason>` line) after the review. Return them verbatim too.

Safety sections appear when they apply:

- `### Edit Rules`: the `--allow-path` globs, `--allow-protected`, and a warning with the files that changed outside the rules (shell commands are not limited by edit rules). Point such files out to the user.
- `### Isolated Worktree`: branch, path, state (`pending`, `applied`, `discarded`, `undone`), the saved patch file and, while pending, the diff. A pending worktree waits for `apply <task-id>` or `discard <task-id>`; ask the user which one.
- `### Undone`: the files that `undo` reverted, and the files it left alone because others changed them while the task ran.

Extra sections appear when they apply:

- `### Verify` (`--verify`): the command, `passed`, `passed on attempt <n>` or `failed (<n> attempts)`, and on failure the last 40 output lines. A failed verify also fails the job; the `### Error` section then starts with `Verify failed after <n> attempt(s)`.
- `### Plan awaiting approval` (`--plan-first`): the output is a plan and nothing was changed. Ask the user, then approve with `approve <job-id>` or revise with `task --resume-job <job-id> --plan-first` (see the `opencode-runtime` skill). Once approved the section reads `### Plan` and names the job that builds it; after a revision it names the revised plan job to approve instead.

Claude dispatches and waits directly through Bash. Return OpenCode's report rather than implementing a substitute solution.

## Parent Jobs

A `fanout`, `best-of` or `queue` report has no OpenCode session of its own. After the output it shows a table of its child task jobs: status, changes (`<n> file(s), +<added> -<removed>`), verify result, cost, and for best-of also tokens and duration. The last column says what happened to each child's changes: `in worktree` (not applied yet), `applied`, `picked`, `discarded`, `conflict: <files>` or `no changes`. The table reads each child job when the report prints, so after a cancel or a stopped coordinator it shows the children's real status. The header's model lists the models the children used; "Files Changed" lists what was applied to the workspace (for the queue, what its tasks changed). Return it verbatim; the commands under "Next:" are for the user to choose, not for Claude to run unasked. A foreground `fanout` or `best-of` that exits 2 is still running: wait with the `next` command from its JSON line.

## Resuming Sessions

`task --resume-last` reuses the latest task session in the workspace, filtered to the current Claude session when its ID is available. `task --resume-job <task-id>` reuses the session of that one finished task in the same workspace; use it when several jobs run in parallel. Tasks started by `fanout`, `best-of` or `queue` are never picked by `--resume-last`. `followup <task-id> --prompt-file <file>` does the same from any folder, keeps the job's agent, model and title, and records the new job's `parentJobId`.

## Inspecting Progress

Claude can inspect progress when needed while a background Bash waiter handles completion.

### Job Status

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" status <task-id> --json
```

A job ID is found from any folder, so `--cwd` is not needed with an ID. Without an ID, pass `--cwd "<repo>"` to list that workspace's jobs of the current Claude session. `--all` lists every Claude session's jobs in every workspace. Filters: `--status <status[,status]>` (a status, or `active` / `finished`), `--title <text>` (case-insensitive part of the title) and `--limit <n>` (at most n jobs, newest first).

The JSON shape is stable (`schemaVersion: 3`; version 3 added the usage, profile, routing, escalation, worktree, isolation, undone, queue, verify, planApproval and budget keys; version 2 added `title`, `parentJobId`, `progress`, `backgroundJobs` and `inbox`):

- `status <id> --json` prints `{ schemaVersion, workspaceRoot, job }`. When no job matches it prints `{ schemaVersion, workspaceRoot, job: null, error: "not_found" | "ambiguous" }` and exits 4.
- `status --json` prints `{ schemaVersion, workspaceRoot, running: Job[], latestFinished: Job | null, recent: Job[] }`.

Every `Job` has all of these keys; unknown values are `null`:

| Key | Meaning |
| --- | --- |
| `id`, `type` | Job ID and `task`, `review`, or a parent job: `fanout`, `best-of`, `queue` |
| `title` | `--title`, else `<recipe> recipe` for a recipe job, else `null` |
| `parentJobId` | The job this one follows up (`followup` or `--resume-job`), retries (`--escalate`) or belongs to (`fanout`, `best-of`, `queue`) |
| `status` | `pending`, `queued`, `running`, `waiting-input`, `completed`, `failed`, `cancelled` |
| `phase` | Last progress phase, such as `starting`, `investigating`, `waiting-input`, `finalizing` |
| `agent`, `model` | Agent and `provider/model#variant` used (requested model until OpenCode answers) |
| `workspace` | Workspace root the job runs in |
| `opencodeSessionId`, `claudeSessionId` | OpenCode session, and the Claude session that started the job |
| `createdAt`, `updatedAt`, `completedAt` | ISO timestamps |
| `elapsedMs`, `elapsed` | Duration in milliseconds and as text |
| `filesChanged` | `{ files: string[], stat: string \| null, lines: number, source: "git" \| "session" \| "tools" }` or `null` when unknown; `source` says how the changes were counted (git, the OpenCode session diff outside git, or OpenCode's edit and write tools); parent jobs and older records may lack `lines` and `source` |
| `errorMessage` | Why a job failed or was cancelled |
| `logFile` | The job's progress log |
| `progressPreview` | Last log lines of an active job |
| `breadcrumb` | Last tool call or text of a running OpenCode session |
| `progress` | Task progress, measured at most every 2 s while it runs: `{ updatedAt, steps, tool, files, tokens: { input, output, reasoning, cacheRead, cacheWrite }, costUSD }`; `files` are the files its write tools touched. When the task ends it holds the final totals (`files` from `filesChanged`, `tool` null), or is `null` when they cannot be measured; any value may be `null` |
| `backgroundJobs` | The session's OpenCode background jobs: `[{ id, kind, status, title, startedAt, completedAt, message }]`; `status` is `running`, `completed`, `error`, `cancelled` or `ended` (no longer listed) |
| `inbox` | What a `waiting-input` job waits on (empty otherwise): `{ id, kind: "question" \| "form", title, fields: [{ key, type, title, description, required, options: [{ value, label, description }], custom }] }` or `{ id, kind: "permission", action, resources, save, message }` |
| `usage` | `{ tokens: { input, output, reasoning, cacheRead, cacheWrite }, costUSD, steps, cacheHitRatio, cacheSavingsUSD? }` or `null` (cost and tokens of the run; the total of the chain for an escalated task is in `routing.chain.usage`) |
| `profile` | Model profile used: `routing.profile`, else the requested `--profile`, else `null` (`model` above is the model used) |
| `routing` | How the model was chosen: `{ profile?, source?, from?, root?, escalation?, chain? }` (every field optional) or `null` |
| `escalation` | Where an `--escalate` retry went: `{ to?, reason?, profile?, model? }` (`to: null` with a `reason` when there was none), or `null` |
| `worktree` | `--isolate` worktree: `{ path, branch, base }` or `null` |
| `isolation` | State of the isolated changes: `{ state: "pending" \| "applied" \| "discarded" \| "undone", files, stat, tree, patchFile, at }` or `null` |
| `undone` | `{ at, files?, skipped? }` after `undo`, else `null` |
| `queue` | `{ runner, itemId, itemStatus, position, queued }` for the queue runner job (`runner: true`, `queued` = items waiting) and for a job a queue item started (`position` = 1-based index of the item in the queue file), else `null` |
| `verify` | Last `--verify` outcome: `{ cmd, state: "passed" \| "failed" \| "pending", passed, attempts, retries }` (`retries` = `attempts - 1`, at least 0) or `null`; the command output is in `result` |
| `planApproval` | `--plan-first` state: `{ status, approvedBy?, approvedAt?, supersededBy? }` or `null` |
| `budget` | Always present: `{ limits, warnings, stopReason, stopKind, spentUSD, remainingUSD }`; `limits` is `{ maxCostUSD?, maxSteps?, maxFiles?, maxLines?, timeoutMs? }` or `null`, `warnings` the limit warnings, `stopReason` the watchdog reason, `stopKind` `"budget" \| "size" \| "timeout"` or `null`, `spentUSD` the cost so far (`usage.costUSD`, else the live cost of a running job), `remainingUSD` the cost limit minus `spentUSD` (at least 0) or `null` without a cost limit |
| `name` | The job's `--name` (`@<name>` finds its newest job) or `null` |
| `tags` | The job's `--tag` labels; `[]` without tags |

The prompt text is never part of the status output.

### Session Messages

Use the V2 CLI to inspect the session trace. It discovers the background service and supplies authentication; the service does not have a fixed port. In Git Bash on Windows, set `MSYS_NO_PATHCONV=1` so the path is not rewritten:

```bash
MSYS_NO_PATHCONV=1 opencode api get /api/session/<sessionId>/message
```

Get `<sessionId>` from the status response's `job.opencodeSessionId`. The response contains `data` (messages) and `cursor` (pagination). Messages have `type`, `time`, and assistant `content[]`:
- `type: "text"` → `part.text` is visible assistant output
- `type: "reasoning"` → reasoning, separate from visible output
- `type: "tool"` → `part.tool`, `part.input`, and `part.state` describe the invocation

A completed tool-call message does not mean the job finished. Use companion status for completion; V2 session outcomes are `succeeded`, `failed`, or `interrupted`.

### Waiting for Input

A job with status `waiting-input` is paused on an OpenCode question or permission request. `result` and `wait-and-result` exit with 5 and print the report with a `### Waiting for Input` block. Show that block to the user, ask for the answer, and send it with:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" answer <task-id> "<answer>"
```

Do not answer for the user. After the reply, wait for the result again with the same task ID.

## When to Ask the User

If session messages show repeated errors or prolonged lack of progress, ask whether to cancel or continue. Cancel only when the user requests it:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" cancel <task-id>
```
