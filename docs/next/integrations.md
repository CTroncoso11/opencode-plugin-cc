# Integrations pack

Typed agent results, GitHub issues, CI fixes and scheduled tasks. Code:
`core/domain/agent-result.ts`, `core/domain/github.ts`, `core/domain/schedule.ts`,
`core/services/GitHub.ts` and `core/commands/{agent-result,issue,fix-ci,open-pr,schedule}.ts`
(under `plugins/opencode/src/`). Slash commands: `/opencode:issue`,
`/opencode:fix-ci`, `/opencode:schedule`.

## 41. Typed JSON results for the wrapper agents

`opencode-worker` and `opencode-investigator` return the Markdown report. With
`--json` in the prompt they return one JSON object instead, so a Workflow
script reads fields and does not parse text. The agents run
`agent-result <task-id>` after the job ends (the `opencode-forwarding` skill,
section "Return JSON").

```bash
sh run.sh agent-result [<job>|last] [--cwd <dir>]
```

Without a job it takes the newest finished job. The exit code is the one of
`result`: 0 completed, 1 failed or cancelled, 5 waiting for input, 6 budget, 2
still running (nothing printed), 4 not found. The JSON is printed for 0, 1, 5 and 6.

| Key | Type | Meaning |
| --- | --- | --- |
| `schemaVersion` | `1` | Bumped when a key changes meaning. New keys are added at the end |
| `jobId` | string | The settled attempt (the retry after `--escalate`) |
| `ok` | boolean | `status` is `completed` |
| `status` | `completed` `failed` `cancelled` `waiting` `running` `unknown` | |
| `exitCode` | number | See above |
| `title`, `name`, `model`, `agent` | string or null | |
| `tags` | string[] | `--tag` labels |
| `workspace` | string | |
| `summary` | string or null | OpenCode's final answer; null while waiting |
| `error` | string or null | The error of a failed job |
| `files` | string[] | Files the job changed |
| `diffStat` | string or null | `git diff --stat` text |
| `costUSD`, `steps`, `tokens` | number or null; `tokens` is `{ input, output, reasoning, cacheRead, cacheWrite }` | |
| `elapsedMs` | number or null | |
| `verify` | `{ cmd, state: passed|failed|pending, passed, attempts, retries }` or null | `--verify` outcome |
| `worktree` | `{ path, branch, base, state }` or null | Isolated worktree; `state` is `pending`, `applied`, `discarded` or `undone` |
| `waiting` | InboxItem[] | Questions and permission requests the job waits on |
| `reportFile` | string or null | The full Markdown report, written to disk |

The Schema is `AgentResult` in `core/domain/agent-result.ts`; `AGENT_RESULT_KEYS`
lists the keys in output order.

## 42. `/opencode:issue <n>`

```bash
sh run.sh issue <n> [--repo owner/name] [--out <file>] [--json]
sh run.sh open-pr <job> [--issue <n>] [--title t] [--base b] [--draft] [--no-push] [--dry-run] [--repo owner/name] [--json]
```

`issue` reads the issue and up to 30 comments and builds the prompt (`--out`
writes it to a file, else `--json` returns it in `prompt`). A pull request
number is refused. The command then runs `task --background --isolate` with
that prompt, waits, shows `agent-result`, and on approval runs `open-pr`.

`open-pr` needs a completed job with a pending isolated worktree. It commits
everything in the worktree (message: the title), pushes `opencode/<job-id>` to
`origin`, then creates the pull request with `Closes #<n>`, the summary, the
files, the diff stat, the verify result, the model and the cost. The base is
`--base` or the default branch. `--dry-run` prints what it would do and changes
nothing. The branch must live in the same repository (no forks).

## 43. `/opencode:fix-ci`

```bash
sh run.sh fix-ci [--run <id>] [--branch <name>] [--repo owner/name] [--out <file>] [--json]
```

Without `--run` it takes the latest failed run of the current branch (or
`--branch`). It reads the failed jobs of the run and their check-run
annotations (file, lines, level, message; notices are left out), and builds a
prompt that asks for the cause to be fixed and forbids skipping or loosening a
test. The command then builds in an isolated worktree like `/opencode:issue`,
shows the result and offers `Apply`, `Open pull request` or `Discard`.

## GitHub access

One service, `GitHub` (`core/services/GitHub.ts`), serves `issue`, `fix-ci` and
`open-pr`. It uses the `gh` CLI when it is installed and `GITHUB_API_URL` is not
set. Otherwise it calls the REST API with the token of `GH_TOKEN` or
`GITHUB_TOKEN` (`GITHUB_API_URL` selects a GitHub Enterprise or test server).
The token is read from the environment and never stored or printed. The
repository is `--repo owner/name` or the `origin` remote.

## 44. Scheduled tasks

```bash
sh run.sh schedule [list|deps-update|flaky-hunt] [--scheduler cron|systemd|schtasks|claude]
  [--at HH:MM] [--day mon..sun] [--name <id>] [--model <m>] [--max-cost <usd>] [--verify "<cmd>"] [--json]
```

| Preset | Default | Task |
| --- | --- | --- |
| `deps-update` | every day 02:00 | Update outdated dependencies (patch and minor first, majors one by one), run tests after each, undo what breaks |
| `flaky-hunt` | Monday 03:00 | Run the suite 5 times or more, find tests that fail sometimes, fix the cause (no retries, skips or longer timeouts) |

`schedule` writes `<name>.md` (the prompt; edit it freely) and `<name>.sh` (the
launcher) into `schedules/` of the workspace's state folder, and prints the
install commands. It installs nothing. The launcher runs
`task --background --isolate --unattended --name <name> --tag scheduled ...`
(with `--verify ... --verify-retries 2` when given), so every run is a normal
job in its own worktree: nothing touches the working tree until the user runs
`apply`. See the runs with `status --tag scheduled`; `--max-cost` limits each run.

| Scheduler | Install | Notes |
| --- | --- | --- |
| `cron` (default off Windows) | one crontab line | Needs `sh`; the line runs the launcher |
| `systemd` | a user service and timer | `Persistent=true` runs a missed run at the next start |
| `schtasks` (default on Windows) | one `schtasks /Create` command | Needs `sh.exe` (Git for Windows) on PATH; the launcher keeps `/TR` under the 261 character limit |
| `claude` | a prompt for Claude Code's scheduling (`/loop`, `CronCreate`) | Runs only while that session is open. A cloud routine (`/schedule`) runs on other machines without this OpenCode and folder: use the OS schedulers for local work |

The computer must be on and the OpenCode server reachable at the run time
(the companion starts it when needed).

## For the API and MCP integration

Expose these without new logic (each is an Effect program with its own `layer`):

- `agentResult(ref, workspace)` in `core/commands/agent-result.ts` returns `{ result: AgentResult, exitCode }`. The API `result`/`wait` calls can add `typed: AgentResult`, and an MCP tool `opencode_result` can return it as `structuredContent` (the Schema is the output schema).
- `issue` and `fixCi` compute `IssueContext` and `CiContext` (exported types). Suggested MCP tools: `opencode_issue { number, repo? }` and `opencode_fix_ci { run?, branch?, repo? }`, each returning the context and starting the task with `isolate: true` and the `prompt`.
- `openPr` returns `OpenedPr`. Suggested MCP tool `opencode_open_pr { job, issue?, title?, base?, draft?, dryRun? }`; treat it like `apply`: it needs the user's approval (it pushes and opens a pull request).
- `schedule` returns `ScheduleOutput` (`install`, `uninstall`, `when`, `launcher`, `promptFile`); an MCP tool `opencode_schedule { preset, scheduler?, at?, day?, verify? }` is read-only apart from the two files it writes.
- Jobs started by a schedule carry the tag `scheduled`, so the existing `tag` filter lists them.
