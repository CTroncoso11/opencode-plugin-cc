# Changelog

## 3.0.0

Version 3 adds cost control, model routing, safety, interactive jobs and
parallel flows on top of the v2 companion. The companion is now a thin
dispatcher with one file per subcommand, report sections, job hooks and one
settings file (`docs/v3-contract.md`).

### New subcommands

| Subcommand | What it does |
| --- | --- |
| `run` | `task --wait`: start a tracked task and block until it ends or `--max-wait` (default 570 s, at most 590) passes |
| `cost` | Spend per day, model and workspace from the audit log and the OpenCode server (`--days`, `--since`, `--all`, `--json`) |
| `models` | Server models with price, context, variants and the profiles that use them (`--all`, `--provider`, `--search`, `--json`) |
| `config` (extended) | Model routing section, `routing` in `--json`, `--set` checks models and profiles against the server |
| `prune` | Remove old jobs and their files (`--days`, `--max-jobs`, `--dry-run`, `--all`, `--json`) |
| `apply` | Apply an isolated task's worktree to the repository, conflict-safe (`--keep`, `--json`) |
| `discard` | Remove an isolated task's worktree and branch (`--json`) |
| `undo` | Revert the files OpenCode changed in a task, or undo an isolated task (`--dry-run`, `--json`) |
| `approve` | Approve a `--plan-first` plan and build it in the same session |
| `followup` | Continue a finished task's session with a new message, from any folder |
| `answer` | Answer a question or permission request a job waits on (`--field`, `--reject`, `--item`, `--json`) |
| `statusline` | One status-bar line with active jobs and today's spend, from local state only (`--json`, `--all`) |
| `sync-rules` | Copy `CLAUDE.md` rules into a managed block of `AGENTS.md` (`--check`, `--dry-run`, `--remove`, `--source`, `--target`) |
| `fanout` | Run several tasks in parallel worktrees; `fanout diff\|apply\|discard <id> [n...]` |
| `best-of` | Run one task on 2 to 5 models and compare; `best-of pick\|diff\|discard` |
| `queue` | `add`, `list`, `remove`, `clear`, `run` (`--wait`, `--stop-on-failure`): tasks one after another |

### New flags

`task` and `run`:

- Limits: `--max-cost <usd>`, `--max-steps <n>`, `--max-files <n>`,
  `--max-lines <n>`, `--timeout <duration>`. A watchdog stops the task with a
  `budget:`, `size:` or `timeout:` reason; `budgets.dailyUSD` blocks new work.
- Routing: `--model` takes a profile name; `--escalate[=<profiles>]` retries a
  failed run with the next profile in the same session.
- Reports: `--summary`, `--full`, `--max-wait <s>`.
- Safety: `--isolate`, `--allow-path <glob>` (repeatable), `--allow-protected`,
  `--allow-secrets`.
- Flows: `--plan-first`, `--approve` (with `--resume-job`), `--verify "<cmd>"`,
  `--verify-retries <n>`.
- UX: `--title <text>`, `--recipe <name>`, `--file <path>` (repeatable),
  `--notify`.
- Interactive: `--no-questions`, `--unattended`.

`review`: `--focus "<text>"`, `--scope staged`, `--adversarial`, `--no-cache`,
`--title`, `--notify`, `--summary`, `--full`, and `--model <profile>`.

`status`: `--all` (every session in every workspace), `--status <list>`,
`--title <text>`, `--limit <n>`.

`result` and `wait-and-result`: `--summary`, `--full`.

`fanout`, `best-of`: `--task` (repeatable), `--tasks-file`, `--models`,
`--concurrency`, `--apply`, `--setup "<cmd>"`, `--base <ref>`, `--background`,
`--max-wait`, plus every task flag for the children.

### New slash commands

`/opencode:cost`, `/opencode:undo`, `/opencode:followup`, `/opencode:models`,
`/opencode:config`, `/opencode:answer`, `/opencode:ship-task`,
`/opencode:fanout`. `/opencode:delegate`, `/opencode:review`,
`/opencode:status`, `/opencode:result` and `/opencode:setup` take the new flags.

### Other changes

- Session waits wake on the SDK event stream; polling stays as the fallback.
- `status` shows live progress (steps, tool, files, tokens, cost) and
  OpenCode background jobs; `status --json` is `schemaVersion: 2` with
  `title`, `parentJobId`, `progress`, `backgroundJobs` and `inbox`.
- Every report has `### Usage` (cost, tokens, steps, cache hit rate and
  saving); every finished job and stop gate goes to `audit.jsonl`.
- Files changed outside git come from the session diff or the write tools.
- The stop review gate skips unchanged trees, uses `gate.model` (then
  `commandModels.gate`, then the plan agent's model) and respects the daily
  budget.
- Reviews are cached per change set; a missing base branch falls back to the
  working tree with a note.
- Protected paths (`.env*`, lockfiles, migrations) are denied by default; a
  prompt with secrets is refused before anything is sent.
- Background jobs relay OpenCode questions and permission requests
  (`waiting-input`, exit code 5).
- Settings (`config`): `defaultModel`, `profiles`, `commandModels`,
  `escalate`, `budgets`, `limits`, `protectedPaths`, `gate`, `reportMode`,
  `notify`, `retention`, `crossReview`, `recipes`.
- `crossReview` asks Claude to review the diff of each finished write job.
- Setup retries the provider list and warns about a newer server than the
  bundled client; doctor checks it too.
- CI runs the tests on Node 22 and 24 against the pinned client, and weekly
  against the latest `@opencode/client`.
- New exit code 5: a job waits for input.
