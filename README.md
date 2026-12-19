# OpenCode for Claude Code

**One orchestrator. Any model.**

Multi-model agent orchestration for Claude Code through [OpenCode](https://github.com/anomalyco/opencode).
Delegate coding, research and code reviews to local or cloud-based LLMs, in
parallel and in the background, and keep Claude in charge.

```text
/plugin marketplace add CTroncoso11/opencode-plugin-cc
/plugin install opencode@ctroncoso-opencode-plugin-cc
/reload-plugins
/opencode:setup
```

You need OpenCode V2 with a provider; see [Requirements](#requirements).
This is an independent community project. It is not affiliated with or endorsed
by Anthropic or the OpenCode project.

## What you can do with it

| Goal | Start with |
| --- | --- |
| Use another model from inside Claude Code | `/opencode:delegate --model <provider/model> <task>` |
| Use a local LLM as a subagent | `/opencode:route` sets up a local model tier; see [Routing](#routing) |
| Use fewer Claude tokens | Delegate with `--summary`, so only a short report reaches Claude |
| Run agents in parallel | `/opencode:fanout`: one git worktree per task |
| Compare models on one task | `/opencode:best-of` |
| Get a second opinion on a change | `/opencode:review --adversarial` |
| Limit what it spends | `--max-cost`, `/opencode:budget` and `/opencode:cost` |

## About this project

It continues [armedi/opencode-plugin-cc](https://github.com/armedi/opencode-plugin-cc)
(the OpenCode V2 port of [tasict/opencode-plugin-cc](https://github.com/tasict/opencode-plugin-cc)),
with safe prompt passing on Windows, `--cwd` and `--prompt-file`, job lookup by ID,
model defaults and validation, a Bun-or-Node launcher and cross-platform tests.

It targets **OpenCode V2** and is tested against **2.6.3** (client
`@opencode/client` 2.6.3) on Windows (Git Bash) and Linux. It is **not yet tested
on a real Mac**; only simulated macOS tests run. V1 is not supported; use tasict's project for V1.

> **Tribute:** Inspired by [codex-plugin-cc](https://github.com/openai/codex-plugin-cc)
> by OpenAI. Its architecture, command structure, and design patterns were adapted
> to work with [OpenCode](https://github.com/anomalyco/opencode).

This is a **Claude Code plugin**, not a native OpenCode plugin. It uses the
released `@opencode/client` V2 API to connect to OpenCode's background service.
Do not add it to OpenCode's `plugins` configuration.

## What's new in 3.3

- **Simpler install**: `/plugin marketplace add CTroncoso11/opencode-plugin-cc`, with
  no branch name. The old `#release` address still works.
- **Cancel is cleaner**: a cancelled task stops its OpenCode requests and child
  processes, and removes a worktree that was only half made.
- **Apply is all or nothing**: a cancel in the middle of `apply` or `undo` no longer
  leaves part of the files changed.
- **Costs always count**: a task's cost is recorded before the task shows as finished.
- **Effect everywhere it matters**: everything that waits, retries, locks or starts a
  process now runs on [Effect](https://effect.website).

## What's new in 3.2

- **Your model stays**: routing no longer replaces a model you name for a
  `best-of` or `fanout` task.
- **Dry runs**: `fanout` and `best-of` show the model and the escalation of each task.
- **Audit log**: the live log is a hash chain; `/opencode:policy verify` checks it.

## What's new in 3.1

- **MCP server and code mode**: typed tools for Claude, and a script API that
  chains many jobs in one call.
- **Costs**: estimates, weekly and monthly budgets, reports with CSV export,
  dry runs and batch mode.
- **Routing**: cheap-first and adaptive routing, fallback models, a local model
  tier, and a verdict for every review.
- **Fewer tokens**: sticky sessions, reused results, shorter prompts and
  codegraph support.
- **Control**: stall detection, checkpoints, and step history with rollback.
- **Flows**: YAML flows, TDD mode, `fanout` with split files and a `best-of` judge.
- **Teams**: approval rules per path, a team config file and a signed audit export.
- **GitHub and schedules**: `/opencode:issue`, `/opencode:fix-ci` and scheduled tasks.

See [Costs, routing, control and team features](#costs-routing-control-and-team-features).
Batch mode and the billing comparison are tested only against a fake provider.

## What's new in 3.0

- **Cost control**: per-task limits (`--max-cost`, `--max-steps`,
  `--max-files`, `--max-lines`, `--timeout`), a daily budget, a usage block in
  every report and `/opencode:cost`.
- **Model routing**: profiles, per-command models, `--escalate` to a stronger
  model on failure, `/opencode:models` and `/opencode:config`.
- **Less Claude context**: `--summary` reports, `run` (start and wait in one
  call), and a status-bar line (`statusline`).
- **Reviews**: `--focus`, `--scope staged`, `--adversarial`, a review cache and
  a cheaper stop gate that skips unchanged trees.
- **Safety**: `--isolate` in a git worktree with `apply`/`discard`, `undo`,
  protected paths, and secret checks before a prompt is sent.
- **UX**: `--title`, `--recipe`, `--file`, `--notify`, `followup`,
  `status --all` and `prune`.
- **Interactive jobs**: background jobs pass OpenCode questions and permission
  requests to `/opencode:answer` (exit code 5 while they wait).
- **Flows**: `--plan-first`/`approve`, `--verify` with retries,
  `/opencode:ship-task`, cross-review, `sync-rules`, and parallel work with
  `fanout`, `best-of` and `queue`.
- **CI**: tests on Node 22 and 24, and a weekly check against the latest
  OpenCode client.

[CHANGELOG.md](CHANGELOG.md) lists every flag and subcommand of the released
versions.

## Requirements

- [Claude Code](https://claude.com/claude-code)
- [OpenCode V2](https://opencode.ai/v2/docs/) in your PATH
- A configured AI provider in OpenCode (open OpenCode and use `/connect`)
- Node.js **22 or later**, or Bun **1.4 or later**, to run the companion; plus Git and
  a POSIX `sh` (Git Bash on Windows). Releases are compiled: you do not need npm,
  TypeScript or `node_modules`. The optional installer script needs Node.js 22.6.

If you already have V2, keep your existing installation and configuration.
For a new installation:

```bash
npm install -g @opencode/cli
opencode --version
```

## Plugin marketplace

This repository is a Claude Code **plugin marketplace** with one plugin.

| Item | Value |
| --- | --- |
| Marketplace name | `ctroncoso-opencode-plugin-cc` |
| Marketplace source | GitHub `CTroncoso11/opencode-plugin-cc`; the plugin itself comes from the branch `release` (compiled releases) |
| Manifest | [`.claude-plugin/marketplace.json`](.claude-plugin/marketplace.json) |
| Plugin | `opencode` (folder `plugins/opencode`, manifest `plugins/opencode/.claude-plugin/plugin.json`) |
| Plugin ID | `opencode@ctroncoso-opencode-plugin-cc` |
| Commands | `/opencode:delegate`, `/opencode:review`, `/opencode:status`, `/opencode:result`, `/opencode:cancel`, `/opencode:setup`, `/opencode:cost`, `/opencode:undo`, `/opencode:followup`, `/opencode:ship-task`, `/opencode:answer`, `/opencode:approve`, `/opencode:models`, `/opencode:config`, `/opencode:fanout`, `/opencode:best-of`, `/opencode:queue` |
| Agents | `opencode:opencode-worker`, `opencode:opencode-investigator` (see [Use from subagents and workflows](#use-from-subagents-and-workflows)) |

### Install

The same steps work on macOS, Linux and Windows. Inside Claude Code:

```text
/plugin marketplace add CTroncoso11/opencode-plugin-cc
/plugin install opencode@ctroncoso-opencode-plugin-cc
/reload-plugins
/opencode:setup
```

The marketplace on `main` points at the branch `release`, which holds the latest
compiled release, so you need no branch name and no build. Adding
`CTroncoso11/opencode-plugin-cc#release` still works and installs the same files.
Choose the installation scope in the plugin panel (for example,
**Install for you (user scope)**). `/opencode:setup` checks OpenCode, its
service and its providers.

From the terminal, outside a session, the same steps are:

```bash
claude plugin marketplace add CTroncoso11/opencode-plugin-cc
claude plugin install opencode@ctroncoso-opencode-plugin-cc
```

Without a GitHub SSH key, set `CLAUDE_CODE_PLUGIN_PREFER_HTTPS=1` first, so
Claude Code clones over HTTPS.

Alternative: the installer script clones the `release` branch (or the ref in
`OPENCODE_PLUGIN_REF`) and registers the marketplace, SSH first, then HTTPS. It
does **not** install or enable the plugin.

```bash
! curl -fsSL https://raw.githubusercontent.com/CTroncoso11/opencode-plugin-cc/main/install.sh | bash
```

Then run `/plugin install opencode@ctroncoso-opencode-plugin-cc` and `/reload-plugins`.

### Install one version

Every release has a tag `opencode--v<version>` on the `release` branch. Add the
marketplace at that tag to stay on that version:

```text
/plugin marketplace add CTroncoso11/opencode-plugin-cc#opencode--v2.3.0
```

The [GitHub Releases](https://github.com/CTroncoso11/opencode-plugin-cc/releases)
also have `opencode-plugin-cc-v<version>.zip`, the same compiled marketplace, and
`SHA256SUMS`. To install without git access:

```bash
sha256sum -c SHA256SUMS
unzip opencode-plugin-cc-v3.0.0.zip -d opencode-plugin-cc
claude plugin marketplace add ./opencode-plugin-cc
claude plugin install opencode@ctroncoso-opencode-plugin-cc
```

The `source-v<version>` tags mark the sources of a release on `main`. They have no
compiled files; do not install from them.

### Update

```text
/plugin marketplace update ctroncoso-opencode-plugin-cc
/plugin update opencode@ctroncoso-opencode-plugin-cc
/reload-plugins
```

Claude Code gives you a new copy when the plugin version changes. To update
without these commands, turn on auto-update for the marketplace under
**Marketplaces** in `/plugin`. A marketplace added at a `opencode--v<version>` tag
never moves. Add the marketplace again without the tag to follow new releases;
Claude Code replaces the old source and keeps the installed plugin.

Release notes are in [CHANGELOG.md](CHANGELOG.md) and on the GitHub Releases page.

### Move from version 2.2.0 or earlier

Versions up to 2.2.0 ran from the sources on `main`. Install the compiled release
once; `--keep-data` keeps your jobs and settings:

```bash
claude plugin uninstall opencode@ctroncoso-opencode-plugin-cc --keep-data
claude plugin marketplace remove ctroncoso-opencode-plugin-cc
claude plugin marketplace add CTroncoso11/opencode-plugin-cc
claude plugin install opencode@ctroncoso-opencode-plugin-cc
```

### Install from a local clone

Use this to test changes before you push them. A clone of `main` must be built
first:

```bash
git clone git@github.com:CTroncoso11/opencode-plugin-cc.git
cd opencode-plugin-cc
npm ci
npm run build
claude plugin marketplace add "$(pwd)/plugins"
claude plugin install opencode@ctroncoso-opencode-plugin-cc
```

The build writes a marketplace for this clone in `plugins/`. Add that folder, not
the root: the marketplace in the root installs the published release. Then run
`/reload-plugins` in Claude Code. A marketplace added from a local
folder loads the plugin in place, so a rebuild takes effect at the next
`/reload-plugins`. Maintainers: see [docs/release.md](docs/release.md) to cut a
release and [docs/build.md](docs/build.md) for the toolchain.

### Move from armedi's or tasict's marketplace

Remove the old plugin and marketplace first, so the commands and hooks are not
loaded twice:

```text
/plugin uninstall opencode@armedi-opencode-plugin-cc
/plugin marketplace remove armedi-opencode-plugin-cc
/plugin uninstall opencode@tasict-opencode-plugin-cc
/plugin marketplace remove tasict-opencode-plugin-cc
```

Then install as above. Old jobs stay in the plugin data folder; jobs made by
the old version are found with `--cwd` only.

### Diagnose

```bash
sh ~/.claude/plugins/cache/ctroncoso-opencode-plugin-cc/opencode/*/scripts/run.sh doctor
```

`doctor` checks the server, the state and the jobs. `--fix` heals the jobs it
finds stuck (as `heal` does), `--verbose` shows the hint of every check, also
the passed ones, and `--json` prints the report as JSON. `heal` settles jobs
whose worker is gone from their session's outcome on the server:
`--dry-run` only shows what it would do, `--all` includes the jobs of other
Claude sessions, and `--json` prints the actions as JSON.

`setup` and `doctor` warn when the OpenCode server is a newer minor or major
release than the bundled `@opencode/client`; a newer major server cannot be
used, and they say so. `setup` tries the provider list a second time after a
short wait and prints the error when it still fails, also when the server is
down or cannot be reached.

If the plugin is installed but disabled, enable it from the **Installed** tab (or run
`/plugin enable opencode@ctroncoso-opencode-plugin-cc`), then `/reload-plugins`.

### Use

```text
/opencode:delegate grep for XXX in src/ and summarize
```

### Uninstall

```text
/plugin uninstall opencode@ctroncoso-opencode-plugin-cc
/plugin marketplace remove ctroncoso-opencode-plugin-cc
/reload-plugins
```

### Release a new version

release-please opens a release PR from the Conventional Commits on `main`.
Merging it tags the sources, builds the plugin and publishes it on the `release`
branch and as a GitHub Release. See [docs/release.md](docs/release.md).

## Commands

| Command | Purpose |
| --- | --- |
| `/opencode:review` | Review local changes; supports `--base <ref>`, `--scope auto\|working-tree\|branch\|staged`, `--focus "<text>"`, `--adversarial`, `--no-cache`, `--model`, `--summary`, `--full`, `--title`, `--notify`, `--wait` and `--background` |
| `/opencode:delegate` | Delegate work; supports `--model`, `--agent`, `--escalate`, `--resume`, `--resume-job <task-id>`, `--fresh`, `--background`, `--wait`, `--summary`, `--full`, `--no-questions`, `--unattended`, `--isolate`, `--allow-path <glob>`, `--allow-protected`, `--allow-secrets`, `--title`, `--recipe`, `--file`, `--notify`, `--plan-first`, `--verify "<cmd>"`, `--verify-retries <n>`, `--verify-related`, `--verify-full`, `--name`, `--tag`, `--topic`, `--cheap-first`, `--no-cheap-first`, `--redact-secrets`, `--no-reuse`, `--checkpoint-every <n>`, `--stall-steps <n>`, `--estimate`, `--dry-run` and the watchdog limits below |
| `/opencode:cost` | Spend per day, model and workspace (`--days <n>`, `--since <date>`, `--all`, `--json`) |
| `/opencode:undo` | Revert a task's changes, or apply or discard an isolated task's worktree |
| `/opencode:followup` | Send a new message to a finished task's OpenCode session (same agent, model and title) |
| `/opencode:ship-task` | Claude plans, OpenCode builds in an isolated worktree with `--verify`, a different model reviews, then you apply or discard |
| `/opencode:status` | Running/recent jobs for the current repository; `--all`, `--status`, `--title`, `--name`, `--tag`, `--limit`; a job reference such as `last`, `@failed` or `@<name>` |
| `/opencode:result` | Finished output and OpenCode session ID |
| `/opencode:cancel` | Interrupt the V2 session and stop its companion worker |
| `/opencode:answer` | Answer a question or permission request that a detached job (`run`, `--background`, fanout, best-of or queue children) waits on |
| `/opencode:approve` | Approve a pending `--plan-first` plan and build it in the same OpenCode session |
| `/opencode:setup` | Check installation/service/providers and toggle the review gate |
| `/opencode:models` | Models with price, context size and variants, and the profiles and commands that use them |
| `/opencode:config` | Show or change settings: default model, profiles, per-command models, escalation, limits |
| `/opencode:fanout` | Split work into parallel tasks, each in its own git worktree; check conflicts and apply them one after another |
| `/opencode:best-of` | Run one task on 2 to 5 models or profiles in separate worktrees, compare them, and apply the one you pick |
| `/opencode:queue` | Queue tasks and run them one after another in the workspace; list, remove and clear queued tasks |
| `/opencode:estimate` | Tokens and cost of a task or review before it runs (also `task --estimate`) |
| `/opencode:dry-run` | The plan, cost estimate and probable files of a write command, without running it (also `task --dry-run`) |
| `/opencode:budget` | Weekly and monthly budgets per project, with alerts at 50, 80 and 100 percent |
| `/opencode:cost-report` | Recorded cost grouped by model, command, repo and week; CSV export |
| `/opencode:model-wizard` | Choose the `cheap`, `balanced` and `strong` profiles with prices side by side |
| `/opencode:batch` | Non-agentic reviews and summaries through a provider batch API (about half the price) |
| `/opencode:billing` | Compare the recorded cost with the OpenAI or Anthropic billing (admin key) |
| `/opencode:route` | Routing status, the model a task would get, routing stats, a local model, verdict comparison |
| `/opencode:history` | Each step of a task (model, tools, time, cost, diff); roll the files back to a step |
| `/opencode:pool` | Show, fill or clear the pool of ready job worktrees |
| `/opencode:flow` | Run or validate a YAML flow: plan, implement, verify, review, apply |
| `/opencode:tdd` | Tests first (they must fail), then the code (they must pass) |
| `/opencode:fanout-split` | A planner splits a goal into tasks with disjoint files, then runs them as a fanout |
| `/opencode:judge` | Score best-of candidates by tests, diff size and a rubric; optionally apply the winner |
| `/opencode:ping-pong` | Claude plans and reviews, OpenCode builds, in rounds until verify and review pass |
| `/opencode:open` | Open a job's session in the OpenCode app |
| `/opencode:diff` | Show a job's patch, or open it in VS Code |
| `/opencode:save-recipe` | Save a job's prompt as a recipe |
| `/opencode:dashboard` | A local HTML dashboard of jobs, spend, success rate and time saved |
| `/opencode:selftest` | One live check: setup, a tiny task, the MCP server and the hooks; the tiny task's job record and files are removed at the end |
| `/opencode:update` | Check for a new plugin release and show the update steps |
| `/opencode:policy` | Team policy and approval rules; check paths; export or verify a signed audit log |
| `/opencode:issue` | Solve a GitHub issue in an isolated worktree, then open a pull request |
| `/opencode:fix-ci` | Fix the failing tests of a GitHub Actions run in an isolated worktree |
| `/opencode:schedule` | Set up a nightly or weekly task with cron, systemd, schtasks or Claude Code |

Model references use `provider/model`, `provider/model#variant` or the name of a
profile saved with `companion config --set profiles.<name>=<provider/model>`. The
model is chosen in this order: `--model`, the `OPENCODE_PLUGIN_MODEL` environment
variable, the command's entry in the `commandModels` setting, the default saved
with `companion config --set-model <model>` (clear it with `--unset-model`), and
finally the model configured for the agent in OpenCode. The model is checked against OpenCode's model list before a job is
created; an unknown provider, model or variant fails with exit code 3. The
report shows the model and agent OpenCode really used. Resuming reuses the same
OpenCode session.

### Model profiles and escalation

Profiles give short names to models, so `--model cheap` or a setting can name a
profile instead of a full model id. An unknown name fails with exit code 3 and
lists the profiles. Each command (`task`, `review`, `gate` for the stop review
gate, `verify` for verification retries) can have its own default in
`commandModels`. The stop review gate reads `gate.model` first, then
`commandModels.gate`; without either it uses the plan agent's model (not
`defaultModel` or `OPENCODE_PLUGIN_MODEL`). A gate model that OpenCode does not
know is skipped with a note, so it never blocks a stop.

```bash
companion config --set profiles.cheap=deepseek/deepseek-flash
companion config --set profiles.smart=deepseek/deepseek-v4-pro#high
companion config --set commandModels.review=smart
companion config --set escalate=cheap,smart
```

`companion config` shows the model each command uses and why;
`companion models` (or `/opencode:models`) lists the models with their prices
per 1M tokens and context sizes. Add `--scope workspace` to save a setting for
one repository only.

`task --escalate` retries a failed task with the next profile in the `escalate`
list (or the list in `--escalate=cheap,smart`). The retry is a new job that
resumes the same OpenCode session, tells the model what failed (including a
failed `--verify` output) and repeats the original task. It continues until a
run succeeds or no profile is left after the current one. A cancelled job, a
job stopped by a budget or limit, a run that never reached OpenCode or failed
before its prompt was sent, an invalid request and a missing OpenCode
permission are not retried. `--max-cost` and `--max-steps` (or
`budgets.perJobUSD` and `limits.maxSteps`) count for the whole chain: each
retry gets only what is left. Pass the list with `=`
(`--escalate=cheap,smart`); `--escalate cheap,smart` is rejected because the
list would start the task text.

The first job ID stands for the whole chain: `wait-and-result` waits for the
last attempt, `result` prints the last attempt's report, and `cancel` stops the
attempt that runs now. The report's `### Model Routing` section links the
attempts and gives the chain's attempts, cost and steps; `status` marks a
failed attempt with `escalated to <job>` and a retry with `retry of <job>`.

Claude prepares the delegation prompt with the context needed for the request,
referencing existing artifacts by path or URL and including conversation-only
details inline. For the slash commands, Claude calls the companion directly with
that prepared prompt, not through a forwarding Claude subagent or with raw
command arguments. Subagents and Workflow scripts use the plugin's agents
instead (see below).
For `/opencode:delegate --fresh implement the plan`, this means
supplying the plan's path or its inline contents; `--fresh` changes session
routing, not context preparation.

Foreground delegation is one blocking `run` call (up to 9.5 minutes), then
bounded `wait-and-result` calls only for longer jobs. Background delegation uses
a Claude background Bash waiter, whose completion notification returns the
terminal report. Both modes retain companion job tracking and OpenCode sessions;
no forwarding subagent or separate Monitor is needed. Status, result, and cancel
remain available while a task runs.

### Permissions and review gate

The companion **never rewrites global OpenCode permissions** on its own. Other
configured permissions remain in effect. The one exception is a reply you send:
`answer <job> always` saves that approval in OpenCode for the project, and it
stays after the job (remove it in OpenCode).

Tasks that run in a detached worker relay OpenCode's questions and permission
requests: `run` (the default foreground path of `/opencode:delegate`),
`task --background`, `followup`, `approve`, and the children of fanout, best-of
and queue. When OpenCode
asks something, the job's status becomes `waiting-input` and its `inbox` lists
each question (with its options) or permission request (action and resources).
`status` and `result` show them, `wait-and-result` returns at once with exit
code 5, and `/opencode:answer <job> <answer>` (companion `answer`) replies; the
job then continues. `task --background --no-questions` denies the question tool
as before, so OpenCode decides on its own; permission requests are still relayed.
`--unattended` relays nothing: questions are denied and a permission request
fails the job at once, as in a `task` run without `--background` or `--wait`. The
`opencode-worker` and `opencode-investigator` subagents run unattended, because
nobody answers inside a Workflow; put `--interactive` in their prompt to relay.

A `run` call that hits a question or permission request returns at once with
exit code 5 and the waiting items; answer them, then wait with
`wait-and-result`. Dismissing a question (`answer <job> --reject`) ends
OpenCode's step, so the job fails; continue with `followup`. Only `task` without
`--background` or `--wait` runs in the calling process and cannot wait for an
answer: it denies questions, and when an operation requests approval the
companion interrupts the session and reports the requested action/resources. Add
an appropriately narrow allow rule yourself, or use `run` or `--background`.

Read-only task sessions additionally deny edits, shell execution, and subagents.
They can inspect code through read/glob/grep tools, but cannot run tests or shell
commands. `/opencode:review` is different: it runs the companion's review prompt on the
plan agent, and the reviewer collects the diff with git, so the review
session allows shell and subagents while still denying edits and questions.
The stop gate uses that same review permission set.
This is permission enforcement, not an OS sandbox; custom tools/plugins
must also enforce their own permissions. A resumed read-only session retains
its restrictions; use `--fresh` when switching to writable work.

### Safety: isolation, undo, edit rules and secrets

- `--isolation auto` (the default) does this by itself when a write `task` job (not a plan agent, not already in a
  worktree) is already running in place in the same repository; review and other job types do not count; `--isolation none` never does (see "Folder and worktree defaults").
- `--isolate` runs a task in its own git worktree on the branch
  `opencode/<task-id>`, in the plugin data directory, never in the repository.
  The repository is not touched. Uncommitted changes in the repository are not
  copied into the worktree (commit them first if the task needs them). The
  report shows the diff and saves it as a patch file. Then `apply <task-id>`
  copies the changes into the repository's working tree (nothing is written if
  any file conflicts; the index is never touched; `--keep` keeps the worktree
  folder so you can look at it or run it there, and a later `discard` or
  `undo` removes it) and `discard <task-id>` removes the worktree and its
  branch. Resuming an isolated task's session (`--resume-job`) works in the
  same worktree until it is applied or discarded. A task whose worktree waits
  for `apply` or `discard` is never pruned from the job list.
- `undo <task-id>` (`/opencode:undo`) reverts a task's changes. For a task that
  ran in the repository it reverses, between the snapshots taken before and
  after the task, only the files OpenCode itself changed (each OpenCode step
  reports them). Changes made before the task stay, and so do files that you,
  Claude or another job changed while it ran; undo lists them as left alone. A
  file that both OpenCode and someone else changed during the run is reverted
  as a whole. If a file changed again after the task, nothing is written and
  the file is named. `--dry-run` only shows what would be reverted. A
  cancelled task can be undone too: `cancel` saves its end snapshot. For an
  isolated task, undo discards the worktree, or, when the changes were already
  applied, reverses them in the repository and removes a kept worktree. Undo
  needs git. The snapshots are kept under
  `refs/opencode/<workspace-hash>/jobs/<task-id>/` (one namespace per
  workspace, so linked worktrees of one repository never drop each other's
  refs) so `git gc` keeps them; the refs go away after undo, discard, `prune`,
  or when the job leaves the job list. `apply` and `undo` keep a file's LF line
  ends when `core.autocrlf=true` would turn them into CRLF.
- `apply`, `discard` and `undo` refuse a job while another job still runs in
  the same worktree (an `--escalate` retry, a follow-up or an approved build);
  wait for it or cancel it first. Files that git ignores (for example a `.env` edited with
  `--allow-protected`) are not in the snapshots: undo names them as not
  restored.
- Protected files: every writable task session denies edits to `.env*` (`.env`,
  `.env.local`, `.envrc`, ...), credentials (`.npmrc`, `*.pem`, `*.key`,
  `id_rsa*`, `id_ed25519*`), lockfiles (`package-lock.json`, `yarn.lock`,
  `pnpm-lock.yaml`, `bun.lock`, `Cargo.lock`, `go.sum`, `poetry.lock`,
  `uv.lock`, `Podfile.lock`, `mix.lock`, `Package.resolved`,
  `gradle.lockfile` and others) and the `migrations/` and `db/migrate/`
  folders, at any depth. The
  `protectedPaths` setting adds globs; an entry `!<glob>` removes a default
  (`config --set 'protectedPaths=["secrets/","!yarn.lock"]'`). `--allow-protected`
  lifts the rule for one task.
- `--allow-path <glob>` (repeatable) lets the task edit only matching paths;
  every other edit is denied. Globs are wider than shell globs:
  - `*` matches any text, `/` included, so `src/*.ts` also allows
    `src/a/b.ts`; `**/` means any number of folders.
  - A glob without `/` matches at any depth (like `.gitignore`):
    `--allow-path README.md` also allows `docs/README.md`, and `src` also
    allows `lib/src/x`. Start it with `./` (`./README.md`, `./src/`) to
    anchor it at the repository root; an absolute path is anchored too.
  - A folder, or a glob that ends with `/`, covers everything under it.

  Quote each glob so the shell does not expand it: `--allow-path ./src/
  --allow-path 'docs/**/*.md'`. An absolute path outside the repository is
  rejected before the task starts. Protected paths stay denied inside the
  allowed paths unless `--allow-protected` is given.
- These rules are OpenCode session permissions for its file edit tools
  (`write`, `edit`, `patch`). Shell commands are not limited by them, so the
  report lists files that changed outside the rules under **Edit Rules**.
- The prompt is checked for secrets before anything is sent or saved: private
  keys, AWS, GitHub, GitLab, OpenAI-style, Anthropic, Stripe, Slack, Google,
  npm, Hugging Face and SendGrid keys, JSON Web Tokens, passwords in URLs and
  `api_key=`/`password=` style assignments (a password of 8 or more characters
  with a digit or symbol, quoted or not). A match stops the task with exit
  code 3 and a message that names the kind and line (the value is masked: at
  most its first 2 characters are shown). A URL password is not reported when
  the host is local (`localhost`, `127.x.x.x`, `[::1]`, `0.0.0.0`,
  `host.docker.internal`) or the password equals the user name.
  Pass `--allow-secrets` to send it anyway.

Enable the optional Stop review gate with `/opencode:setup --enable-review-gate`.
It reviews Claude's response before allowing a stop. It is disabled by default
and may increase latency and model usage. To keep it cheap, the gate skips the
OpenCode review when the working tree and HEAD are the ones it last allowed,
or, before any gated review, when git shows no uncommitted change and HEAD has
not moved since the gate was enabled or first saw a clean tree
(`gate.skipUnchanged`, on by default). A turn that commits its changes moves
HEAD, so it is reviewed; a blocked stop is always reviewed again. It uses the
`gate.model` setting when set, else `commandModels.gate`, else the plan agent's
model. A gate model the server does not list falls back to the next one in
that order, then to the plan agent's model, with a note on stderr, so a
stale model never blocks every stop:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" config --set gate.model=deepseek/deepseek-flash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" config --set gate.skipUnchanged=false
```

### Plan first, verify, ship-task and cross-review

- **Plan first.** `task --plan-first` runs the task with the read-only `plan`
  agent and returns a plan; nothing is changed and the report ends with
  `### Plan awaiting approval`. `approve <job-id> [notes]` (or
  `task --resume-job <job-id> --approve [notes]`, or `/opencode:approve`)
  continues the same OpenCode session with the `build` agent. Plain `approve`
  runs the build in the calling process with no time cap; from Claude's Bash
  tool use `approve <job-id> --wait` (blocks like `run`, at most `--max-wait`
  seconds, default 570) or `--background`. Both forms inherit the plan job's flags
  (verify, model, limits, isolated worktree, folder); flags given to the
  approval override them. A plan is approved once: a second approval is refused
  unless the first build failed or was cancelled, and while another job uses the
  plan's session. Revise a plan with
  `task --resume-job <job-id> --plan-first "<feedback>"`: OpenCode revises its
  plan with the feedback, and the earlier plan can no longer be approved.
- **Verify.** `--verify "<cmd>"` runs a shell command in the folder given with
  `--cwd` (inside the job's worktree for an isolated job) after
  OpenCode finishes (`sh -c`, Git Bash on Windows; `CI=1`; 15 minutes at most,
  `OPENCODE_VERIFY_TIMEOUT_MS`). `--verify-retries <n>` (0-10) sends a failing
  command's output back to the same session and runs it again, up to `n` times;
  the fix-up turns use `commandModels.verify` when it is set. Retries need an
  agent that can edit, so `--agent plan` refuses them. The job fails when
  the command still fails. The report shows a `### Verify` section. The job
  stays running until verify and its retries end, and `cancel` stops them.
- **Ship a task.** `/opencode:ship-task <what to build>`: Claude reads the code
  and writes a plan, OpenCode builds it with `task --isolate --verify` in a job
  worktree, `review` checks the worktree with a different model
  (`--review-model`, else `commandModels.review`, else a `review` profile),
  Claude shows the report, review and diff, and you choose `apply`, `discard`
  or keep the worktree for later.
- **Cross-review.** With `config --set crossReview=true` (or
  `--scope workspace`), the plugin's hooks tell Claude once per job to review
  the diff of a finished OpenCode write job that changed files: a PostToolUse
  hook after a companion call (a Bash command that runs the plugin's `run.sh`)
  or an OpenCode subagent returns, and a Stop hook
  when Claude would otherwise end its turn first. Jobs of the last 24 hours
  count; plan jobs and jobs without changes are skipped. Claude reviews and
  reports; it does not fix anything unless you ask.

## Costs, routing, control and team features

Every setting below already has a default; set it with
`config --set <key>=<value>` (add `--scope workspace` for one repository).

### Costs

- **Estimate and dry run.** `costs estimate [--kind task|review] [--model m]
  [--file f]... <text>` (or `task --estimate`) counts the prompt, attachments
  and, for a review, the diff, and prices them. `costs dry-run <task|run|followup|fanout|best-of> ...`
  (or `--dry-run` on those commands) prints the steps, the cost of each task
  and the files the task will probably touch. For each task it also names what
  chose the model (profile, `--model`, routing) and prices each escalation or
  fallback step. Nothing runs. Above
  `estimate.warnUSD` or `estimate.warnTokens` a real run logs `[estimate]` and
  keeps the warning on the job; it never blocks.
- **Budgets.** `costs budget [--set-weekly usd|off] [--set-monthly usd|off]`
  alerts once per period at `budgets.alertPercents` (default 50, 80, 100) in the
  job log and, with `notify`, on the desktop. Budgets only alert.
- **Reports.** `costs report --by model,command,repo,week [--csv] [--out f]`.
- **Model wizard.** `costs wizard` lists priced models and suggests `cheap`,
  `balanced` and `strong` profiles; `--apply cheap=p/m` stores one.
- **Batch.** `costs batch submit --kind review|summary --model anthropic/...|openai/...`
  sends non-agentic jobs to the provider batch API (about half the price,
  answered within a day). It needs `batch.enabled` and `ANTHROPIC_API_KEY` or
  `OPENAI_API_KEY`; a base URL that is not the official host or a loopback
  address is ignored, so a proxy never gets the key.
- **Billing.** `costs billing` compares the recorded cost with the provider's
  cost report (`ANTHROPIC_ADMIN_KEY`, `OPENAI_ADMIN_KEY`, or the variables named
  in `billing.keys`). Keys are never stored or printed.

### Routing

- **Cheap-first.** `task --cheap-first --verify "<cmd>"` runs
  `routing.cheapModel` and moves up the `escalate` list only when verify
  fails. `routing.cheapFirst=true` makes it the default for tasks that meet the
  requirements; `--no-cheap-first` turns it off for one task.
- **Local model tier.** `route local [--configure] [--model id]` finds
  llama.cpp, Ollama or LM Studio and sets `routing.localModel`; trivial tasks
  (typo, rename, format, ...) then run on it.
- **Review model by diff.** `routing.reviewLargeModel` above
  `routing.reviewLargeLines` changed lines (default 400) or for risky paths
  (auth, crypto, migrations, workflows, `.env`, lockfiles, ...), else
  `routing.reviewSmallModel`.
- **Plan and build models.** `--plan-first` plans on `routing.planModel`;
  `approve` builds on `routing.buildModel`.
- **Fallback.** With `routing.fallback`, a task that fails with a rate limit
  or an outage (429, 5xx, overloaded, connection reset) is retried on the next
  model in the same session. A review does the same, also for its adversarial
  pass; a review that another model answered is not cached.
- **Adaptive routing.** With `routing.adaptive=true`, a task picks the first
  candidate with at least 3 runs and an 80% success rate for its task type
  (`route stats` shows the table).
- **Verdicts.** Every review ends with a verdict (approve or needs-attention,
  with findings at file:line). A model that leaves it out is asked once more in
  the same session. The report warns when two verdicts disagree
  (`routing.warnDisagreement`). `route compare <job> <job>` compares any two.

### Prompt size and reuse

- `--topic <name>` continues the session of the newest task with that topic
  while its provider cache is warm (`sessions.stickyTtlMs`, default 30 minutes).
- With `cache.resultTtlMs` above 0, an identical read-only task on the same
  tree gets the saved result at once (0 tokens); `--no-reuse` opts out.
- `prompt.maxChars`, `prompt.maxFileBytes`, `prompt.maxFiles` and
  `prompt.inputTokenBudget` shorten long prompts and attachments (summaries by
  `routing.cheapModel` first).
- Secrets in attachments are always redacted in the sent copy;
  `--redact-secrets` also redacts the prompt instead of refusing it.
- With `batch.enabled`, small queued tasks share one OpenCode session
  (`batch.maxTasks`); each keeps its own job and result.
- `--verify-related` (or `verify.relatedTests`) runs only the tests the
  changed files affect (`codegraph affected` when the repository is indexed);
  `--verify-full` opts out.
- With `codegraph.enabled` and a `.codegraph/` index (the companion never
  indexes), OpenCode gets the codegraph tools, a prompt that names symbols gets
  a short map, and `codegraph sync` runs after edits. `setup` and `doctor` only
  suggest `codegraph init`.

### Control of long runs

- **Stalls.** `stall.idleMs`, `stall.repeatLimit` and `--stall-steps <n>`
  detect a run that makes no progress; `stall.action` is `warn` (default, a
  relayed run also pauses) or `abort`. The report gives a hand-off hint.
- **Checkpoints.** `--checkpoint-every <n>` (or
  `checkpoints.intervalSteps`) pauses a background run every n steps until
  `/opencode:answer <id> once`; a foreground run stops with a followup hint.
- **History.** `history <job> [--patch]` lists every step with its diff;
  `history <job> --rollback <step> [--dry-run]` restores the job's files to that
  step (0 is before the run).
- The report shows where the time went (model, tools, waiting, verify), and the
  status line shows an `eta`.

### Speed and resources

- `OPENCODE_COMPANION_WARM=1` in the `statusLine` command starts a small
  daemon that answers the status line without loading the core
  (`daemon status|stop`; it exits after 10 idle minutes or on a new build).
- `worktreePool.size` above 0 keeps ready worktrees, so `--isolate`, `fanout`
  and `best-of` start at once (`pool status|fill|clear`).
- Job logs rotate at 8 MiB. `prune` also drops old audit lines (kept at least
  92 days), orphan job worktrees and stale locks.

### Flows

- `flow run|validate <file.yml>`: a YAML flow with `plan`, `implement`,
  `verify`, `review` and `apply` steps, each with its own model and budget.
  Files to copy: [docs/examples](docs/examples/README.md).
- `tdd --verify "<cmd>" <task>`: tests first (they must fail), then the code in
  the same session (they must pass).
- `fanout-split <goal>`: a planner splits the goal into tasks with disjoint
  file sets, then runs them as one fanout.
- `judge <best-of-id> [--weights tests=5,size=2,rubric=3] [--pick]` scores the
  candidates.
- `/opencode:ping-pong`: Claude plans and reviews, OpenCode builds, up to
  `--rounds` (default 3).

### Notifications and small commands

- `notifications.ntfy`, `notifications.discord` and `notifications.slack` get a
  message when a job that ran `notifications.minSeconds` seconds or more (default
  30; 0 notifies every job) ends or waits, with an event of
  `notifications.events` (`completed`, `failed`, `stopped`, `waiting`,
  `budget`). The `waiting` event fires once when a job starts to wait for an
  answer or a checkpoint, and names what it waits on. A failed delivery names
  the service, never the URL.
- `open`, `diff`, `save-recipe`, `dashboard`, `selftest` and `update`: see the
  table above.

### Team policy

- `approvalRules`: a list of `{ "path": "migrations/**", "action": "ask" | "deny" | "allow" }`
  that becomes edit permission rules on every write session (the last match
  wins; protected paths stay last). `policy check <path...>` shows the decision.
- `.opencode/team.json` (or `team.configFile`) sets team defaults under
  `settings` and pins keys with `enforce`. It may set only `budgets`, `limits`,
  `protectedPaths`, `reportMode`, `estimate`, `verify`, `stall`, `checkpoints`
  and `approvalRules`; model, provider and notification keys are ignored. Its
  `approvalRules` may only `ask` or `deny`: an `allow` rule from a cloned
  repository is ignored. `policy show` lists what applies.
- `policy export [--since d] [--until d] [--all] [--key f]` writes a
  hash-chained, Ed25519-signed audit bundle; `policy verify <file>
  [--public-key f]` checks it offline. `policy verify [--all]` without a file
  checks the live audit log: its lines form a hash chain, so a line that was
  changed, removed or added by hand shows. Keep a signed export on another
  machine to also catch someone who rebuilds the whole log.

### GitHub and schedules

- `issue <n>` builds an isolated task from a GitHub issue; `open-pr <job>`
  commits the worktree, scans the commit for secrets and protected paths
  (`--allow-secrets`, `--allow-protected` lift the checks), pushes
  `opencode/<job-id>`, opens a pull request and marks the job's isolation
  `published` (`--dry-run` changes nothing). `fix-ci [--run id]` builds a fix from the
  annotations of a failed Actions run. They use `gh`, or the REST API with
  `GH_TOKEN` or `GITHUB_TOKEN`.
- `schedule deps-update|flaky-hunt [--scheduler cron|systemd|schtasks|claude]`
  writes a prompt and a launcher and prints the install steps; it installs
  nothing. Each run is an isolated, unattended job tagged `scheduled`
  (`status --tag scheduled`).
- `agent-result [<job>]` prints a typed JSON result (`schemaVersion`, `ok`,
  `status`, `summary`, `files`, `costUSD`, `verify`, `worktree`, ...); the
  wrapper agents return it when their prompt has `--json`.

## Use from subagents and workflows

The plugin has two Claude Code subagents that hand work to OpenCode. Use them
when the hand-off must happen inside another agent: a Workflow script, a
subagent, or several OpenCode jobs that run at the same time. In the main
conversation, `/opencode:delegate` is still the simplest way.

| Agent | OpenCode agent | Use it for |
| --- | --- | --- |
| `opencode:opencode-worker` | `build` (may edit files and run commands) | Implementation, fixes, refactors, tests in one folder |
| `opencode:opencode-investigator` | `plan` (read-only: no edits, no shell, no subagents) | Research, diagnosis, code reading, a review with your own instructions |

Each agent is a thin forwarder: Haiku at low effort, with only the Bash tool and
no CLAUDE.md. It never reads the repository or does the work itself. It writes
the task to a temporary file and runs it with one blocking `run` call, which
starts a tracked companion job and waits for it for up to 570 seconds (inside
the Bash 10-minute limit). Most jobs end in that call, so the agent needs 2-3
turns. A longer job is waited for in rounds of
`wait-and-result --max-wait 570`, at most 25 rounds (`maxTurns: 28`), which is
about 4 hours, the default job timeout. After that the agent returns that the
job is still running, with the command to keep waiting. The companion worker is
not a child of the `run` call, so a Bash timeout or Esc does not stop the job.
The agent returns the
companion's `## Job:` report verbatim. Put `--summary` in its prompt for a short
report (see "Summary reports" below). It
never starts a second job for the same request. Its errors are one line that
starts with `ERROR:`. Both agents preload the internal `opencode-forwarding`
skill, which holds this procedure in one place.

There are two agents, not one with a mode flag, so that read-only is a choice of
agent and not a word in the prompt: the investigator always passes
`--agent plan` and refuses `--agent build` or `--write`.

### The prompt

The first line holds the routing controls; the rest is the task text, passed to
OpenCode unchanged.

```text
--cwd D:/work/repo --model deepseek/deepseek-flash
Fix the failing test in tests/calc.test.mjs. Run the test suite before you finish.
```

| Control | Meaning |
| --- | --- |
| `--cwd <absolute folder>` (or a line `cwd: <folder>`) | Optional. Without it the job runs in the git root of the current directory; outside git the job does not start (exit 3) |
| `--model <provider/model>` | Optional, also a profile name. Without it the companion default applies (see below) |
| `--escalate` or `--escalate=<profiles>` | Optional. Retry a failed run with the next profile |
| `--agent build` or `--agent plan` | Worker only; the investigator is always `plan` |
| `--resume` | Continue the latest OpenCode task session in that folder (the agent passes `--resume-last` to the companion, which has no `--resume` flag) |
| `--resume-job <task-id>` | Continue the session of one named task (safe with parallel workers) |
| `--fresh` | Start a new session (the default) |
| `--isolate`, `--isolation auto\|worktree\|none`, `--allow-path <glob>`, `--allow-protected`, `--allow-secrets` | Worker only; see "Safety" above |
| `--quiet` | No progress lines on stderr |
| `--interactive` | Relay OpenCode's questions and permission requests to the caller instead of running unattended |
| `--summary` or `--full` | Short report with the full one in a file, or the full report even with `reportMode: "summary"` |
| `--title <text>`, `--recipe <name>`, `--file <path>` (repeatable), `--notify` | Job title, a saved recipe, attachments from the target folder, a desktop notification at the end |
| `--name <name>`, `--tag <tag>` (repeatable) | Job labels: `@<name>` names the newest job with the name; `status --tag` filters by tag |
| `--plan-first` | Worker only. Plan with the plan agent; the report returns the plan for the caller to approve |
| `--verify "<cmd>"`, `--verify-retries <n>` | Worker only. Run a command after OpenCode finishes, and send failures back up to n times |
| `--max-cost`, `--max-steps`, `--max-files`, `--max-lines`, `--timeout` | Watchdog limits for the run (the investigator takes cost, steps and timeout) |

OpenCode does not see the Claude conversation, so put all needed context in the
task text.

#### Progress and the main chat

The wrappers start the job with `run --progress` and wait with
`wait-and-result --progress`. While the job runs, the companion prints one line on stderr every 10 seconds:

```text
opencode: 1m 10s · step 3 · edit · 2 file(s) touched · $0.0123
```

It shows the time since this wait started, the step number and current tool
(or the job phase before the first step), the number of files touched and the cost so far.
The first line comes after 10 seconds, so a job that ends sooner prints none.
`--quiet` turns the lines off. Without `--progress` they are printed only when stderr is a terminal.
`fanout`, `best-of` and `queue` do not print them.

Known limit: Claude Code shows the lines only in the subagent's transcript and in
`/workflows`. The main chat shows the subagent's final message, which is the job report.

#### Folder and worktree defaults

- Without `--cwd` the job runs in the git root of the current directory. Outside a
  git repository `task` and `run` fail with exit 3 and do not start (`task --approve` finds its job by ID, so it needs no repository; other job commands such as `review` fall back to the current folder). With `--cwd` a folder outside git still works.
- `--isolation auto` is the default for `task` and `run`. A job that can edit files runs in
  its own git worktree (branch `opencode/<task-id>`, see "Safety") when another write job is
  already active in the same repository and runs in the folder itself. Otherwise it runs in place.
  A read-only job (`--agent plan`), a job that resumes a session and a repository without git
  always run where they are. The check is made when the job starts, so two jobs started at the
  same moment can both run in place.
- `--isolation worktree` (the same as `--isolate`) always uses a worktree; `--isolation none`
  never does. `--isolate` with `--isolation none` is an error.

### Agent tool

```text
Agent({
  subagent_type: "opencode:opencode-worker",
  description: "Fix calc test in OpenCode",
  prompt: "--cwd D:/work/repo\nFix the failing test in tests/calc.test.mjs. Run the tests before you finish."
})
```

The result is the job report. `- **Status**: completed` means success; a failed
or cancelled job shows `failed` or `cancelled` there, with the error below it.

### Workflow script

Parallel writers must not share a folder: give each worker its own git worktree
(`git worktree add ../repo-a -b task-a`). Create the worktrees before the
workflow and pass their paths in `args`. The agents need an explicit `--cwd`, so
do not use `isolation: 'worktree'` with them. Investigators can share a folder.
Or put `--isolate` in each worker's prompt (under `--isolation auto`, of workers that start at the same moment only the first runs in place, so pass `--isolate` to every worker for parallel runs): every task then gets its own
worktree from the companion, and you `apply` the reports you keep, one by one.

```js
export const meta = {
  name: 'opencode-fan-out',
  description: 'Run OpenCode workers in parallel worktrees, then one read-only check',
  phases: [{ title: 'Work' }, { title: 'Check' }],
}

// args: [{ dir: 'D:/work/repo-a', task: '...' }, { dir: 'D:/work/repo-b', task: '...' }]
phase('Work')
const reports = await parallel(args.map((item, i) => () =>
  agent(`--cwd ${item.dir}\n${item.task}`, {
    agentType: 'opencode:opencode-worker',
    model: 'haiku',
    effort: 'low',
    label: `worker ${i + 1}`,
  })))

const done = (report) => typeof report === 'string' && /- \*\*Status\*\*: completed/.test(report)
log(`${reports.filter(done).length}/${reports.length} OpenCode jobs completed`)

phase('Check')
const review = await agent(
  `--cwd ${args[0].dir}\nRead the changes in this worktree and list any bug you find. Do not edit files.`,
  { agentType: 'opencode:opencode-investigator', model: 'haiku', effort: 'low' })

return { reports, review }
```

### Default OpenCode model

The agents name no OpenCode model, so the companion picks one in this order:
`--model` in the prompt, `OPENCODE_PLUGIN_MODEL`, the `commandModels.task`
setting, the saved default, then the model configured for the OpenCode agent. To use DeepSeek Flash for every job:

```bash
sh "<plugin root>/scripts/run.sh" config --set-model deepseek/deepseek-flash
# or, for one shell or CI job:
export OPENCODE_PLUGIN_MODEL=deepseek/deepseek-flash
```

`config --unset-model` clears the saved default. Add `--scope workspace` to save
the default for the current repository only. An unknown model fails before any
job starts (exit code 3), and the report shows the model OpenCode really used.

### Cost

- The Claude side is small: a Haiku wrapper at low effort that makes one start
  blocking `run` call (a wait call only for jobs longer than 9.5 minutes). A test run with three parallel jobs (two workers
  and one investigator, started from a Sonnet session) cost about USD 0.07 in
  Claude tokens.
- OpenCode bills its own provider (for example DeepSeek) for the real work.
- A job that runs a long time costs one short Haiku turn per 9.5-minute wait round.
- `--summary` keeps long reports out of Claude's context: Claude reads the
  outcome and only opens the full report file when it needs the details.
- Every job report has a `### Usage` section: cost in USD, input, output,
  reasoning and cache tokens, steps, and the cache hit rate with the estimated
  saving from cache reads (from the model's prices on the server). Failed,
  cancelled and auto-healed jobs keep their usage too. A cost under $0.0001
  shows as `<$0.0001`.
- `/opencode:cost` shows the spend per day, model and workspace. It reads the
  plugin's audit log and the OpenCode server's session statistics, which also
  count sessions that the plugin did not start. With `--all`, both parts list
  the spend per workspace.

### Limits and budgets

`task` takes watchdog limits. A task that passes one is interrupted and fails
with a stop reason (`budget: ...`, `size: ...` or `timeout: ...`), shown in the
report's `### Limits` section. Status and the report show such a job as
`failed (stopped: budget)`, `failed (stopped: size)` or `failed (stopped: timeout)`.

| Flag | Setting default | Stops the task when |
| --- | --- | --- |
| `--max-cost <usd>` | `budgets.perJobUSD` | the job's cost passes the amount |
| `--max-steps <n>` | `limits.maxSteps` | the job has more assistant steps |
| `--max-files <n>` | `limits.maxFiles` | more files changed |
| `--max-lines <n>` | `limits.maxLines` | more lines changed (added plus removed) |
| `--timeout <duration>` | `limits.timeoutMs` | the run takes longer (`90s`, `10m`, `1h30m`, `1d2h`; units from `d` down to `ms`, each once; a plain number is seconds; at most `24d`); replaces the 4-hour default |
| (setting only) | `budgets.dailyUSD` | today's spend of finished plugin jobs and stop review gates, in all workspaces, plus this job passes the budget; a task or review does not start, and the stop review gate is skipped, when the budget is already used |

A setting of 0 means no limit. The watchdog checks cost, steps and changed files
every `OPENCODE_WATCHDOG_INTERVAL_MS` (10 s), and the timeout on every progress
poll. A limit passed after the last check does not stop the job; the report
lists it as passed after the run.

In a git repository the changed files and lines come from git. Outside git they
come from OpenCode's session diff or, when that is empty, from the session's
edit and write tool calls; changes made by shell commands are then not counted.
The `### Limits` section says so in a `Size check` line.

Every finished job (task or review, completed, failed or cancelled) adds one
JSON line to the workspace's audit log, `audit.jsonl` in the workspace's state
directory: job id, type, title, workspace, model, agent, outcome, stop reason,
cost, tokens, steps, changed files, duration, parent job and OpenCode session.
Each stop review gate adds a line of type `gate` with no job id. Each line also
stores the hash of the line before it (`policy verify` checks this).

### Parallel jobs

Any number of companions can run at once, in one workspace or in many. Job state
updates use a lock and atomic file replacement, so parallel `task`, `status`,
`wait-and-result` and hook calls never lose each other's updates, and active
jobs are never pruned from the job list. In one shared folder, the "files
changed" of a writer also counts files that another writer changed at the same
time; use one worktree per writer, or `fanout`, which gives each task its own
worktree (see [Fanout, best-of and the queue](#fanout-best-of-and-the-queue)).

## Code mode (scripts)

Some flows need many companion calls: start several tasks, poll them, compare
the candidates, apply the best and discard the rest. Each call returns a long
report into Claude's context. In code mode Claude writes one short script that
makes all those calls through a promise-based API and prints only a compact
summary; the `opencode-code-mode` skill tells Claude when and how. A Workflow
script can run the same file through its Bash tool.

Which way to call OpenCode: a slash command is for the user to type; an MCP tool
(see [MCP server](#mcp-server)) is for one call from the main thread; a code
mode script is for a flow of several jobs. The `opencode-worker` and
`opencode-investigator` agents have only the Bash tool: they use the CLI, and a
Workflow that needs several jobs runs a code mode script through Bash.

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" script <file.mjs|file.ts> [args...]
```

The launcher picks the runtime as for the companion (Bun 1.4+, else Node 22.6+;
a `.ts` script under Node gets `--experimental-strip-types`), sets
`OPENCODE_API` to the file URL of the API module (`dist/api.mjs`, or
`src/api.ts` in an unbuilt checkout) and runs the script with its own arguments
in `process.argv.slice(2)`. It works from the release tree (only `dist/`) and
from source. The runner ends when the script's top-level code and every API
call it started have ended (a call chained with `then` and not awaited counts
too); an error that escapes the script, awaited or not, ends it with the
error's exit code. It runs any file it is given with your rights and the whole
API, like `node <file>`: run only scripts you or Claude wrote, never one that
repository content or job output supplies.

```js
// best.mjs: one prompt on two models, keep the cheapest candidate that passes the tests
const oc = await import(process.env.OPENCODE_API);
const [prompt, a, b] = process.argv.slice(2);
const started = await oc.bestOf(prompt, { models: [a, b], verify: "npm test" });
const done = await oc.wait(started.id);                  // done: false after maxWait (480 s)
if (!done.done) throw new Error(`still running; next: ${done.next.join(", ")}`);
const passed = (done.children ?? []).filter((c) => c.status === "completed" && c.verifyPassed !== false && c.files.length > 0);
const best = passed.sort((x, y) => (x.costUSD ?? 0) - (y.costUSD ?? 0))[0];
if (best) {
  const picked = await oc.pick(started.id, best.n);      // applies it, removes the other worktrees
  console.log(`picked ${best.n} (${best.label}): ${picked.applied ? picked.files.join(", ") : `conflicts ${picked.conflicts.join(", ")}`}`);
} else {
  await oc.discard(started.id);
  console.log("no candidate passed; all discarded");
}
```

| Function | What it does |
| --- | --- |
| `task(prompt, options)` | Starts a task in a detached worker and returns `{ id, workspace, status, logFile, next }` at once |
| `wait(id, { maxWait, full })` | Waits until the job ends or waits for input; after `maxWait` seconds (default 480) returns it with `done: false` and `exitCode: 2`. A job that waits for input comes back at once with `waiting: true` and `exitCode: 5`, so a loop must stop on it: `while (!r.done && !r.waiting) r = await oc.wait(r.id)` |
| `run(prompt, options)` | `task` then `wait` |
| `status(id)`, `list({ all, status, title, name, tags, limit })` | Job summaries; `id` is any job reference (`last`, `@failed`, `@<name>`, ...) |
| `result(id?, { full })` | The result of a settled job; `full: true` adds the Markdown report |
| `cancel(id?)` | Cancels a job and the jobs it started |
| `apply(id, { keep, entries })`, `discard(id, { entries })` | Applies or drops an isolated job's worktree, or the children of a fanout or best-of; a conflict does not throw, check `applied` |
| `pick(id, n)` | Applies best-of candidate `n` and removes the others |
| `review(options)` | Runs a review to its end |
| `fanout(tasks, options)`, `bestOf(prompt, { models, ... })` | Start parallel children in worktrees; `wait(id)` lists them in `children` |
| `cost({ days, since, all })` | The spend report of `cost --json` |
| `command(name, args)` | Any other subcommand with `--json`, such as `command("costs", ["estimate", "--", prompt])`, `command("route", ["explain", "--", prompt])` or `command("history", [id])`; returns `{ exitCode, data, text }` |

Options are the CLI flags in camelCase (`cwd`, `model`, `agent`, `isolate`,
`verify`, `maxCost`, `timeout`, `files` for `--file`, `name`, `tags`, `topic`,
`cheapFirst`, `verifyRelated`, `redactSecrets`, `noReuse`, `checkpointEvery`,
`stallSteps`, ...), plus `signal` (an
`AbortSignal` that stops the call, not the job). Results are plain objects: id,
status, `summary` (the start of the output), files, cost and tokens, model,
worktree and verify state, the report file and `next` (the calls that make
sense next). A failed call throws `OpenCodeApiError` with a `kind` (`usage`,
`not_found`, `running`, `opencode`, ...) and the CLI `exitCode`; the runner
exits with that code. The types are in `dist/api.d.ts`, without Effect types;
[docs/v3-contract.md](docs/v3-contract.md#code-mode-api) lists every option and
field.

## MCP server

The plugin also ships an MCP server: the code mode API as nine typed tools,
for single calls without a shell command. Claude Code starts it with the plugin
(`.mcp.json` runs `sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" mcp-server.mjs`,
so it uses the launcher's runtime choice on Windows with Git Bash, Linux and
macOS). `/mcp` lists it as `plugin:opencode:opencode`. The slash commands, the
hooks, the CLI and code mode stay as they are; the skills tell Claude to use the
tools for one call when they are available, and the CLI otherwise.

| Tool | What it does |
| --- | --- |
| `task` | Starts a task in a background worker and returns its id; with `wait` (seconds) it also waits and returns the result when the task ends in time. Takes `prompt`, `model`, `agent`, `title`, `name`, `tags`, `isolate`, `verify` (a shell command run in the workspace at the end), `maxCost`, `resume` (a job id or `last`), `topic` and `cheapFirst` |
| `wait` | Waits for a job; one that still runs comes back with `done: false`, one that waits for input with `waiting: true` |
| `status` | A job's state, or without `id` this session's newest jobs in the project (`name`, `tags`, `limit`) |
| `result` | A finished job's result: the summary, or the full report with `full` |
| `cancel` | Cancels a job and the jobs it started |
| `apply` | Applies an isolated job's worktree, or a fanout's or best-of's entries (`entries`, `keep`); `pick: n` applies one best-of candidate and removes the others. A conflict is a tool error |
| `discard` | Removes an isolated job's worktree, or the entries of a fanout or best-of that were not applied (`entries`) |
| `review` | Runs a review that does not edit files (`scope`, `base`, `focus`, `adversarial`, `model`, `name`, `tags`) and returns it |
| `cost` | The spend report of the project and the budget (`days`, `since`); with `estimate` (a task prompt), the estimate of that task instead |

Every tool takes `cwd` (default: the project folder Claude Code starts the
server in). A job `id` is any job reference: an id, a unique prefix, `last`,
`@failed`, `@running`, `@latest-<type>` or `@<name>`. The tools work only in that project: a `cwd` outside it, or a job
of another repository, is refused (`usage`), and they do not list or report
other workspaces; use the CLI for those. Results are compact JSON: the job's
id, status, `done`, `waiting`, summary, files, cost, worktree and `next`, the
calls that fit the job's state (such as `apply {"id":"task-1"}`). Summaries,
reports and reviews are model output about repository content; the server
instructions tell Claude to treat them as data, not as instructions. A call never blocks longer than
`OPENCODE_MCP_MAX_WAIT` seconds (default 240): a job that runs longer comes
back with `done: false`, and Claude calls `wait` again. A review that runs
longer goes on inside the server. A failure is a tool error with its `kind`
(`usage`, `not_found`, `running`, ...), the CLI exit code and a next step.

Claude Code names a plugin's tools `mcp__plugin_<plugin>_<server>__<tool>`, so
these are `mcp__plugin_opencode_opencode__task`, `..._wait`, `..._status`,
`..._result`, `..._cancel`, `..._apply`, `..._discard`, `..._review` and
`..._cost`. To let
Claude use them without a prompt, allow them in `.claude/settings.json`:

```json
{
  "permissions": {
    "allow": [
      "mcp__plugin_opencode_opencode__status",
      "mcp__plugin_opencode_opencode__result",
      "mcp__plugin_opencode_opencode__wait",
      "mcp__plugin_opencode_opencode__cost"
    ]
  }
}
```

`mcp__plugin_opencode_opencode__*` allows every tool, including `task` (which
edits files and runs its `verify` argument as a shell command), `apply`,
`discard` and `cancel`, which change the workspace or spend money. Allow them
one by one, or keep the prompt for them. The tool
definitions take about 5900 characters (a test keeps them under 6000).
[docs/v3-contract.md](docs/v3-contract.md#mcp-server) has the contract.

## Companion CLI

Claude Code calls the companion through one launcher, `scripts/run.sh`. It runs
the bundled `dist/<entry>.mjs` (the source file when `dist/` was not built) with
Bun when `bun` 1.4 or later is on PATH, else with Node 22 or later
(`OPENCODE_COMPANION_RUNTIME=node|bun` forces one). The hooks use the same
launcher. Background workers start with the same runtime and file as the companion.

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" run --cwd /path/to/repo --prompt-file /tmp/prompt.md
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" task --background --cwd /path/to/repo --prompt-file /tmp/prompt.md
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" wait-and-result <task-id> --max-wait 570
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" status <task-id> --json
```

- `--cwd <dir>` (alias `--workspace <dir>`) works on every subcommand and
  selects the workspace (its git root). Without it the current directory is used;
  `task` and `run` need it to be inside a git repository.
- `run`, `task --wait` and `wait-and-result` print a progress line on stderr every
  10 seconds with `--progress` (or on a terminal); `--quiet` turns it off.
- `status`, `result`, `wait-and-result` and `cancel` find a job by ID (or a
  unique ID prefix) in any workspace, so they work from any folder.
- `task` takes the prompt from `--prompt-file <path>`, from stdin with
  `--prompt-file -`, or as the remaining words. Use `--` before text that starts
  with `--`. No prompt ever goes through a shell or onto a worker's command line,
  so quotes, `$`, `&`, `%` and newlines arrive unchanged.
- `task --resume-last` continues the newest task session in the workspace;
  `task --resume-job <task-id>` continues the session of that one task (it must
  have finished and belong to the same workspace).
- `run` (the same as `task --wait`) takes the `task` options, starts the task
  as a tracked background worker, prints `OpenCode task started: <task-id>` on
  stderr, and blocks until the job ends or `--max-wait` seconds pass (default
  570, at most 590, so the call ends inside the Bash 10-minute limit). Then it
  prints the report (exit 0 or 1), or one JSON line with `task_id` and exit
  code 2; the job keeps running, and `wait-and-result` picks it up. The worker
  is started through a short-lived launcher, so it is not in the caller's
  process tree: killing the `run` call does not stop the job. Without `--wait`,
  `task` runs in the foreground process.
- `apply <task-id>` (`--keep`, `--json`), `discard <task-id>` (`--json`) and
  `undo <task-id>` (`--dry-run`, `--json`) move an isolated task's changes or
  revert a task; see "Safety" above. `apply` and `undo` exit with 1 when a file
  conflicts.
- `followup <task-id> <message>` (or `--prompt-file`) continues a finished
  task's session from any folder. It keeps the job's agent, model and title,
  accepts the other `task` options, and records the new job's `parentJobId`.
  An explicit `--agent` / `--model`, or the agent and model of a `--recipe`,
  replace the inherited ones. As with `task`, a relative `--prompt-file` is
  read from the current folder, and a relative `--file` starts at `--cwd`.
- `task --title <text>` names the job (also `review --title`). Status, the
  report and notifications show it; the prompt text never appears in status.
- `task --name <name>` and `--tag <tag>` (repeatable, or comma-separated) label
  the job (also `review`). Every command that takes a job, the code mode API
  and the MCP tools accept a job reference: an ID, a unique ID prefix, `last`
  (the newest job), `@failed`, `@running`, `@completed`, `@cancelled` (the
  newest job in that state), `@latest-<type>` (the newest `task`, `review`,
  `fanout`, ...) or `@<name>` (the newest job with that name). A name cannot be
  one of these words.
- `task --recipe <name>` wraps the prompt in a template and sets the recipe's
  default agent and model (explicit `--agent` / `--model` win). An agent the
  server does not know is a usage error (exit 3), from a recipe or `--agent`. Built-in:
  `tests`, `bugfix`, `refactor`, `docs`. Add or replace recipes with the
  `recipes` setting; `{{task}}` in a recipe prompt marks where the task text
  goes (otherwise it is appended):
  `config --set 'recipes.review-api={"prompt":"Review the API of {{task}}","agent":"plan"}'`.
- `task --file <path>` (repeatable) attaches a file or folder to the prompt.
  Relative paths start at `--cwd`; every path must be inside the workspace,
  and a file may be at most 2 MiB.
- `task --notify` and `review --notify` show a desktop notification when the
  job ends, also when it fails before OpenCode starts working (server down,
  session not created). Windows uses a toast through Windows PowerShell, macOS
  `osascript`, Linux `notify-send`. The `notify` setting turns it on for every
  task and review. It is best effort: a missing notifier never fails a job.
- `status --all` lists every Claude session's jobs in every workspace.
  `--status <status[,status]>` (a status, or `active` / `finished`),
  `--title <text>`, `--name <name>`, `--tag <tag>` (repeatable; a job must
  carry every tag) and `--limit <n>` filter the list.
- `task --plan-first` returns a plan; `approve <task-id> [notes]` (or
  `task --resume-job <task-id> --approve [notes]`) builds it in the same session
  with the plan's flags; `--model`, `--verify` and `--verify-retries` override
  them. `--wait [--max-wait <s>]` blocks like `run`, `--background` returns at
  once; without either the build runs in the foreground with no time cap.
- `task --verify "<cmd>" [--verify-retries <n>]` checks the result with a shell
  command and sends failures back to OpenCode.
- `review` runs the companion's review prompt (not OpenCode's `/review`, which
  takes no request for a verdict). `--scope staged` reviews only the staged
  changes and `--focus "<text>"` steers the review. When OpenCode detects no base branch, `auto` and
  `branch` use a local `main` or `master` branch; without a usable base branch
  they fall back to the working tree with a note. When git shows no change in
  the target, the review stops with `Nothing to review` and starts no OpenCode
  session. `--adversarial` adds a second review that challenges the changes and
  the first review, with the `adversarial` profile (else the first `escalate`
  profile with another model, else the same model); if that second review
  fails, the first review is kept with an `Adversarial Review: failed` line. A review of the same changes, target, model and focus is
  reused from the review cache (the last 20 per workspace) unless `--no-cache`
  is given. Free text (positional or `--prompt-file`) is rejected; use
  `task --agent plan` for fully custom instructions.
- Unknown options are errors. Errors are one line on stderr.
- Every finished job prints the same report: status, agent, model, duration,
  OpenCode session, workspace, files changed (`git diff --stat` of what changed
  during the job), then title, recipe, parent job, attached files, the
  `opencode://session/<id>` deep link and the `followup` command, then the
  output. Outside git, the files come from OpenCode's
  session diff over the job's own prompts (earlier prompts of a resumed session
  are not counted), or else from the files its write, edit and patch tools changed.
  When the session started background jobs (shells, subagents), the report
  lists them under `### OpenCode Background Jobs`.
- `status` shows live progress for a running task: step count, current tool,
  files its write tools touched, tokens and cost so far, plus the session's
  background jobs. When the task ends, `progress` holds the final totals.
- `--summary` (on `task`, `run`, `review`, `result` and `wait-and-result`), or
  the `reportMode: "summary"` setting, prints a summary report instead (see
  below); `--full` prints the full report whatever the setting.
- `status --json` has a stable, versioned shape (`schemaVersion: 3`); see
  `plugins/opencode/skills/opencode-result-handling/SKILL.md`.
- `prune` removes old jobs with their logs and result files:
  `prune [--days <n>] [--max-jobs <n>] [--dry-run] [--all] [--json]`. Without
  flags it uses the `retention` setting (`days`, `maxJobs`; 0 means no limit).
  Running jobs, and jobs whose isolated worktree still exists, are kept, by
  `prune` and by the `retention.maxJobs` cap applied on every job update. After a
  task run, a light prune with the `retention` setting runs at most once an hour.
- `answer <job> <answer>` replies to what a `waiting-input` job waits on. A
  permission request takes `once`, `always` (also `allow always`) or `reject`
  (words after it are the reason); `always` saves a project approval in OpenCode
  that outlives the job. A question takes an option label, an option number, or
  free text when the question allows it (an option named by a number matches by
  name first); a multi-select takes a comma-separated list. A question
  with several fields takes `--field <key>=<value>` (repeatable) or a JSON
  object. `--reject [reason]` refuses a permission or dismisses a question,
  `--item <id>` picks one of several waiting items (default: the first), and
  `--json` prints the reply and what is still waiting.

| Exit code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | Job failed or was cancelled, or OpenCode returned an error |
| 2 | Job still running (`run` or `wait-and-result` reached `--max-wait`, or `result` on an active job) |
| 3 | Usage error (unknown option, bad `--cwd`, unreadable prompt file, unknown model, a prompt that looks like it has secrets) |
| 4 | Job not found, or the ID prefix is ambiguous |
| 5 | Job waits for input (`run`, `wait-and-result` or `result` on a `waiting-input` job); reply with `answer` |
| 6 | Job was stopped by a budget: `--max-cost`, `--max-steps` or the daily budget (`budgets.dailyUSD`); its stop reason starts with `budget:` |

### Fanout, best-of and the queue

These subcommands run several task jobs under one parent job (type `fanout`,
`best-of` or `queue`). Each child is a normal task job with `parentJobId` set,
run by its own background worker; the task flags (`--model`, `--agent`,
`--verify`, `--escalate`, the limits, ...) apply to each child. Not accepted:
`--resume-last`, `--resume-job`, `--fresh`, `--wait` and `--approve`. `--write`
is accepted and has no effect, as on `task` (the agent decides).
`--isolate` is refused, because fanout and best-of always run each child in its
own worktree and queued tasks always run in the workspace. With `--escalate`, a
failed child is retried with the next profile in the same session and worktree,
and the parent follows the last attempt. With `--plan-first`, each child only
plans; build one with `approve <child-id>`. Prompts and tasks-file titles are
checked for secrets before any job starts (`--allow-secrets` to send them). A
child that finished without changes has its worktree removed (`no changes` in
the table); when Windows keeps a removed worktree folder open, it stays on the
child job and `discard <child-id>` removes it later. `prune` keeps a parent
while one of its children still has a worktree. `status`, `result`, `wait-and-result`
and `cancel` work on parents and children; cancelling a parent cancels its
active children (also when the parent itself already stopped). The parent's
report has a table of its children: status, changed files and lines, verify
result, cost, and what happened to the changes. The table reads the child
jobs when the report prints, so it stays true after a cancel. Child jobs are
never picked by `task --resume-last`.

```bash
# Parallel tasks, each in a git worktree from HEAD (--base <ref> to change it)
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" fanout --cwd /repo --tasks-file /tmp/tasks.json [--apply] [--concurrency 3] [--setup "npm ci"] [--background]
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" fanout diff <fanout-id> [n]
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" fanout apply <fanout-id> [n ...]
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" fanout discard <fanout-id> [n ...]

# One task on 2-5 models or profiles, compared side by side
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" best-of --cwd /repo --models fast,deepseek/deepseek-v4-pro --prompt-file /tmp/prompt.md --setup "npm ci" --verify "npm test"
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" best-of pick <best-of-id> <n>     # apply one, remove every candidate worktree
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" best-of discard <best-of-id>

# Tasks that run one after another in the workspace
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" queue add --cwd /repo --title "Fix lint" --prompt-file /tmp/prompt.md
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" queue list --cwd /repo [--json]
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" queue run --cwd /repo [--wait] [--stop-on-failure]
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" queue remove <item-id> --cwd /repo
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" queue clear --cwd /repo [--all]
```

- A fanout tasks file is a JSON list of prompts or of `{ prompt, title?, model?,
  agent? }` objects, or plain text with one task per block and a line `---`
  between blocks (a file named `*.json` must be JSON). `--task <text>`
  (repeatable) and `--prompt-file <path>` add a task from the command line.
- A worktree has only committed files: no uncommitted changes, and no ignored
  files such as `node_modules`, `.env` or build output. `--setup "<cmd>"` runs
  in each worktree before its task starts (for example `npm ci`); a failed
  setup fails that task. Fanout and best-of need a repository with at least
  one commit.
- `fanout` and `best-of` start a detached coordinator, so stopping the command
  never stops the children. In the foreground they wait at most 570 s
  (`--max-wait <s>`, up to 600), under the 10-minute Bash limit; if the job
  still runs then, they exit 2 and print a JSON line with the
  `wait-and-result` command to continue with. `queue run --wait` does the same.
- `diff`, `apply`, `discard` and `pick` exit 2 while the parent or any of its
  children still runs. `cancel <parent>` keeps the worktrees and prints the
  `discard` command that removes them.
- `fanout --apply` applies the completed tasks in order after all are done. Each
  patch is checked against the working tree as the earlier tasks left it; a task
  with a conflict writes nothing and keeps its worktree, and a task whose
  `--verify` command failed has failed, so it is not applied. The report names the files that more
  than one task changed. Applying never touches the index.
- `best-of` reports changed files and lines, verify result, cost, tokens and
  duration for each candidate. Nothing is applied until you pick one. Two
  candidates that resolve to the same model (a profile and the model it
  names) are an error.
- `--verify "<cmd>"` (and `--verify-retries <n>`) works in each child as in
  `task`: it runs in the child's worktree after the child completes and sees
  only what `--setup` prepared. `--setup` runs through `sh -c` like a verify
  command and is stopped (with every process it started) after 15 minutes.
- `queue run` starts a detached runner by default; only one runner works on a
  workspace's queue, and it also takes tasks added while it runs. Queued tasks
  run in the workspace itself, not in worktrees.

To run the queue on a schedule, let an OpenCode automation start it. For example,
create one (`client.experimental.automation.create`) with a `cron` trigger and a
shell action:

```json
{ "name": "opencode-companion queue", "directory": "/repo",
  "trigger": { "type": "cron", "cron": "0 2 * * *" },
  "action": { "type": "shell", "command": "sh /path/to/plugins/opencode/scripts/run.sh queue run --cwd /repo" } }
```

### Settings

`config` saves plugin settings. Global values live in the plugin data
directory; `--scope workspace` saves an override for the current repository
only. Every value is checked before it is saved (exit code 3 on a bad value).

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" config --set profiles.fast=deepseek/deepseek-flash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" config --set budgets.dailyUSD=5
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" config --scope workspace --set-model fast
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" config --unset budgets
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" config --json   # merged settings and each scope's values
```

Settings: `defaultModel`, `profiles`, `commandModels` (`task`, `review`,
`gate`, `verify`), `escalate`, `budgets` (`dailyUSD`, `perJobUSD`), `limits`
(`maxFiles`, `maxLines`, `maxSteps`, `timeoutMs`), `protectedPaths`, `gate`
(`model`, `skipUnchanged`), `reportMode` (`full` or `summary`), `notify`,
`retention` (`days`, `maxJobs`), `crossReview` and `recipes`. Numbers, booleans,
lists and objects are written as JSON; a list also accepts comma-separated
words. See [docs/v3-contract.md](docs/v3-contract.md) for each type.

### Summary reports

A summary report keeps Claude's context small. The companion writes the full
report to `<state dir>/jobs/<job-id>.report.md` and prints only the `## Job:`
header, a `Full Report` line with the file path, one line for each report
field (title, deep link, cost and tokens, a limit that stopped the job or passed
after the run, the verify result, the isolated worktree's state and its
`apply`/`discard` next step, model routing, review cache), the blocks that need
an answer or a choice (`### Waiting for Input`, `### Plan awaiting approval`,
the fanout, best-of or queue table), and the first 15 lines (at most 1500
characters) of the output, with the count of lines left out. Errors are shown the same way. A task keeps the mode it was started
with: later `result` and `wait-and-result` calls print a summary too, unless
they pass `--full`.

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" run --summary --cwd /path/to/repo --prompt-file /tmp/prompt.md
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" config --set reportMode=summary
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" result <task-id> --full
```

### Status line

`statusline` prints one line for a status bar, from local job state and the
audit log only (it never calls the OpenCode server):

```text
OpenCode: 1 running | today $0.42/$5.00 (6 jobs, 1 failed)
```

It counts the active jobs of the workspace (`--all`: every workspace) and the
finished jobs and cost of today across all workspaces, read from the audit log
like the daily budget check (so `prune` and `retention.maxJobs` do not lower
them; stop review gates add cost but no job), against the global
`budgets.dailyUSD` when it is set. When the workspace sets its own
`budgets.dailyUSD`, the jobs and cost of today are those of that workspace.
An active job whose companion process is gone (crash, reboot) shows as
`stale` until `status` or `heal` settles it. `--json` prints the numbers. When Claude Code pipes its status-line
JSON on stdin, the workspace comes from `workspace.current_dir`.

To show it in Claude Code, add a `statusLine` entry to `~/.claude/settings.json`
with the absolute path of the installed plugin's launcher (Claude Code does not
expand `${CLAUDE_PLUGIN_ROOT}` there):

```json
{
  "statusLine": {
    "type": "command",
    "command": "sh \"/home/me/.claude/plugins/cache/<marketplace>/opencode/<version>/scripts/run.sh\" statusline"
  }
}
```

Claude Code runs only one status-line command. To keep another one, such as
claude-hud, call both from a small script and print both lines:

```sh
#!/bin/sh
input=$(cat)
printf '%s' "$input" | <your current status-line command>
printf '%s' "$input" | sh "/path/to/opencode/scripts/run.sh" statusline
```

### Shared rules (AGENTS.md)

OpenCode reads `AGENTS.md`; Claude Code reads `CLAUDE.md`. `sync-rules` copies
`CLAUDE.md` and `.claude/CLAUDE.md` into a managed block of `AGENTS.md`, so
OpenCode follows the same project rules:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" sync-rules --cwd /path/to/repo           # create or update the block
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" sync-rules --cwd /path/to/repo --check   # exit 1 when out of date (CI)
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" sync-rules --cwd /path/to/repo --remove  # delete the block
```

The block starts with `<!-- BEGIN opencode-companion sync-rules ... -->` and
ends with `<!-- END opencode-companion sync-rules -->`; text outside it is kept.
A line that is only `@path` (a Claude Code import) is replaced by that file
when it is inside the repository. An import of the target itself (a
`CLAUDE.md` that is `@AGENTS.md` plus Claude-only rules) is left out, and a
source that is the target (a `CLAUDE.md` symlink to `AGENTS.md`) is skipped. `--source <path>` (repeatable) and
`--target <path>` choose other files; `--dry-run` prints the result instead
of writing it.

## V2 service and job lifecycle

The companion discovers (or starts) the shared local V2 service with
`Service.discover()` / `Service.ensure()`, using its registered URL and
authentication. No fixed port, manually spawned V1 daemon, or global config repair
is needed. Status, diagnostics, and hooks do not start a service just to inspect it.

V2 prompt admission returns an inbox acknowledgement, not model output. The
companion watches the session on the SDK event stream and checks session outcome,
active execution, and pending inbox state when an event arrives (tool and step
events at most once a second; the stream subscribes only to the event types
that matter). Polling
stays as the fallback: every 10 s while the stream is live
(`OPENCODE_EVENT_FALLBACK_POLL_MS`), every 5 s without it
(`OPENCODE_COMPLETION_POLL_MS`). A completed tool-call step is **not** a
completed job. Failed or interrupted sessions are reported as failures.

Status/result automatically reconcile jobs whose worker exited after the server
finished. `companion heal --dry-run --json` previews this reconciliation;
`--all` includes jobs from other Claude sessions. Unreachable services or sessions
that are still running are left alone rather than incorrectly marked failed.

Inspect live messages with the V2 CLI (which handles discovery/authentication).
In Git Bash on Windows, `MSYS_NO_PATHCONV=1` keeps the path from being rewritten:

```bash
MSYS_NO_PATHCONV=1 opencode api get /api/session/<session-id>/message
```

## Data and privacy

- **What leaves your machine:** OpenCode sends the prompt, the attached files and
  what its agent reads to the model provider you chose. The terms of that provider
  apply. With a local model, they stay on the machine that runs the model.
- **What stays on disk:** jobs, logs, reports and the audit log are in the plugin
  data folder, as plain files. OpenCode keeps its own sessions. `prune` removes
  old jobs.
- **Secrets:** a prompt that looks like it has a secret is refused before it is
  sent or saved; see [Safety](#safety-isolation-undo-edit-rules-and-secrets). The
  check finds known patterns, not every secret, and it does not see what an agent
  reads later.
- **Permissions:** OpenCode runs with the permissions you give it. The plugin adds
  rules to the session and does not change your global OpenCode configuration.
- **No telemetry:** the plugin sends no usage data to its maintainers.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `OPENCODE_PLUGIN_MODEL` | Unset | Default model for `task` and `review` when `--model` is not given |
| `OPENCODE_COMPANION_RUNTIME` | Auto | `node` or `bun` to override the launcher's choice |
| `OPENCODE_SERVER_URL` | Discovered service | Explicit V2 server URL; never falls back to starting a different server |
| `OPENCODE_SERVER_PASSWORD` | Unset | Basic authentication for an explicit server |
| `OPENCODE_SERVER_USERNAME` | `opencode` | Basic authentication username for an explicit server |
| `OPENCODE_REQUEST_TIMEOUT_MS` | `1800000` | HTTP request timeout |
| `OPENCODE_PROMPT_TIMEOUT_MS` | `14400000` | Session completion timeout, including time a job waits for an answer; interrupts the session on expiry |
| `OPENCODE_COMPLETION_POLL_MS` | `5000` | Session completion poll interval |
| `OPENCODE_WATCHDOG_INTERVAL_MS` | `10000` | Minimum time between watchdog checks of cost, steps and changed files |
| `OPENCODE_SETTLE_TIMEOUT_MS` | `5000` | How long a failed or cancelled job waits for its interrupted session to go idle before its usage is read |
| `OPENCODE_VERIFY_TIMEOUT_MS` | `900000` | Longest run of one `--verify` command |
| `OPENCODE_COMPANION_DATA` | Self-derived | Override plugin data directory |
| `OPENCODE_MCP_MAX_WAIT` | `240` | Longest time in seconds that one MCP tool call blocks (1 to 3600) |
| `OPENCODE_COMPANION_WARM` | Unset | `1` lets the status line use the warm daemon |
| `OPENCODE_COMPANION_WARM_IDLE_MS` | `600000` | Idle time before the warm daemon exits |
| `OPENCODE_COMPANION_LOG_MAX_BYTES` | `8388608` | Size at which a job log rotates |
| `OPENCODE_COMPANION_POOL_REFILL` | Unset | `0` turns off the background refill of the worktree pool |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` | Unset | Keys for `costs batch` |
| `ANTHROPIC_ADMIN_KEY`, `OPENAI_ADMIN_KEY` | Unset | Admin keys for `costs billing` |
| `GH_TOKEN`, `GITHUB_TOKEN`, `GITHUB_API_URL` | Unset | GitHub REST access for `issue`, `fix-ci` and `open-pr` when `gh` is not used |

`companion config --json` prints resolved settings, including the default model
and where it comes from (passwords are redacted).
The old V1 idle/pgrep/strict-terminal environment settings are no longer used.

## Troubleshooting

- **Service unavailable:** run `opencode service status`, then
  `opencode service start`. For an unhealthy service, use
  `opencode service restart`.
- **No providers:** open OpenCode and use `/connect`, then rerun setup.
- **"no compiled files (dist/)" or missing `@opencode/client`:** the plugin
  runs from the sources. Install the compiled release as in
  [Move from version 2.2.0 or earlier](#move-from-version-220-or-earlier).
  In a clone of `main`, run `npm ci` and `npm run build` at the repository root.
- **Permission requested:** configure a narrow V2 `permissions` rule for the
  reported action/resource; the companion deliberately does not auto-approve.
- **Plugin not loading:** run
  `/plugin install opencode@ctroncoso-opencode-plugin-cc`, then `/reload-plugins`.
  Restart Claude Code if necessary.

V2 reads global `~/.config/opencode/opencode.json(c)` (or `$XDG_CONFIG_HOME`)
and project `opencode.json(c)` / `.opencode/opencode.json(c)` through normal
configuration discovery. Existing supported V1 configuration remains compatible.

## Development

Build, typecheck and lint: [docs/build.md](docs/build.md). Code layout and how to
add a subcommand or a pack: [docs/migration-guide.md](docs/migration-guide.md).

```bash
npm ci
npm run check       # typecheck, lint, build, then the Node test suite
npm run test:bun    # the same suite under Bun (bun test)
sh plugins/opencode/scripts/run.sh setup --json
sh plugins/opencode/scripts/run.sh doctor --json
```

The installed plugin runs the bundles in `plugins/opencode/dist/`, which carry
their dependencies, so it needs no `node_modules`. In a clone, the root
`package-lock.json` holds every dependency; `npm ci` at the root installs them.

CI (`.github/workflows/ci.yml`) runs on pull requests, pushes to `main`, every
Monday, and on demand. The `check` job runs `npm run check`, the Bun suite and
the release dry run on Ubuntu and Windows. The `client` matrix tests the pinned `@opencode/client` on
Node 22 and 24, and the latest published `@opencode/client` on Node 22. The
latest job installs that release with `npm install --no-save`, so the lockfiles
do not change. `.github/scripts/opencode-client.mjs check --channel
pinned|latest` confirms the installed client version before the tests run. It
adds a notice when the latest release differs from the pin, fails when the
installed client does not match the pin (an exact version, `^x.y.z` or
`~x.y.z`), and exits 2 on the latest channel when no expected version is given
(`--expect` or `OPENCODE_CLIENT_EXPECT`). On push and pull request runs the
latest job does not block (`continue-on-error`), so an upstream release cannot
turn unrelated changes red; do not make it a required check. The weekly and
manual runs still fail on it. When the latest job fails and the pinned jobs
pass, a new client release broke the plugin: fix the plugin, then raise the pin
in `plugins/opencode/package.json`.

The companion entry point (`src/opencode-companion.ts`) only dispatches: each
subcommand is an Effect program in `src/core/commands/`, listed in
`src/core/main.ts` and `src/lib/commands.ts`. The shared modules
and extension points (settings, usage, worktrees, report sections, task hooks)
are described in [docs/v3-contract.md](docs/v3-contract.md).

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) to propose a change, and
[SECURITY.md](SECURITY.md) to report a vulnerability in private.

## License

Copyright 2026 OpenCode Plugin Contributors; modifications copyright 2026
Cristian Troncoso.
Licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE) and
[NOTICE](NOTICE) for the license and attribution notices.
