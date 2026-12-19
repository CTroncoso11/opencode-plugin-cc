# Status JSON

Shape of `status --json`. Read it when you parse job fields.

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
