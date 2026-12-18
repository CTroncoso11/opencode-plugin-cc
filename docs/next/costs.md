# Costs pack

Seven cost features on the shared base. One companion subcommand, `costs`, with
a subcommand for each; `task --estimate` and `task --dry-run` on the task
commands. No setting was added: everything reads the keys of the base
([README](README.md#settings)).

Code: `src/core/commands/costs.ts` (dispatch), `src/core/costs/*.ts` (one
program per subcommand), `src/core/domain/{cost-report,cost-budget,dry-run,
model-wizard,batch,billing,http}.ts` (pure logic), `src/core/services/{CostLedger,
CostStore,Http}.ts` (services), `src/lib/job-hooks/costs.ts` (hooks). Slash
commands: `estimate`, `dry-run`, `budget`, `cost-report`, `model-wizard`,
`batch`, `billing`.

## Usage

### Estimate before a run (`--estimate`)

```
costs estimate [--kind task|review] [--model m] [--file path]... [--base ref] [--output-tokens n] [--json] <text>
task --estimate [--model m] [--file path]... <text>
```

Counts the prompt, `--file` attachments and (for `--kind review`) the diff,
prices them with the shared price table and prints the cost. Nothing runs.
It warns above `estimate.warnUSD` or `estimate.warnTokens`. A real run with
either threshold set also logs the warning in the job log (`[estimate]`) and
saves it on the job as `estimateWarnings`; it never blocks the run.

### Weekly and monthly budgets (`costs budget`)

```
costs budget [--set-weekly usd|off] [--set-monthly usd|off] [--scope workspace|global] [--check] [--json]
```

Per project: the spend of this workspace's audit log since Monday (local) and
since the 1st of the month. `--set-*` writes `budgets.weeklyUSD` and
`budgets.monthlyUSD` (the workspace by default). Alerts fire at the percents of
`budgets.alertPercents`, by default 50, 80 and 100. When a task or review ends (`onJobFinished`), the hook
adds the job's own cost (the audit line is written after the listeners run),
and for each percent reached and not alerted before it writes `[budget] ...`
to the job log and, with `notify` on, a desktop notification. Raised alerts are
kept in `<data dir>/budget-alerts.json` (one entry per workspace, period and
period start), so each percent alerts once per week or month. Budgets only
alert; they never stop a job. `--check` raises the pending alerts without a job.

### Cost reports (`costs report`)

```
costs report [--by model,command,repo,week] [--days n|--since YYYY-MM-DD] [--all] [--csv] [--out file] [--json]
```

Groups the audit log by one or more dimensions (a row per combination, costliest
first; by week, oldest first). Weeks are named by their Monday. `--csv` prints
CSV only (`model,week,cost_usd,jobs,tokens`); `--out` also writes the file.

### Model wizard (`costs wizard`)

```
costs wizard [--provider p] [--search text] [--limit n] [--json]
costs wizard --apply cheap=p/m --apply strong=p/n [--scope global|workspace]
costs wizard --apply-suggested
```

Lists the priced models (USD per 1M tokens, spread over the price range) and
suggests `cheap`, `balanced` and `strong` by blended price. `--apply` stores
`profiles.<name>` after checking the model is in the price table. It needs the
OpenCode server to be running for prices (or `pricing.fallback`). The slash
command asks the user for each profile with AskUserQuestion, then applies.

### Dry run (`costs dry-run`)

```
costs dry-run <task|run|followup|fanout|best-of> [--model m] [--models a,b] [--task t]... [--tasks-file f] [--file p]... [--json] [text]
task --dry-run <text>
followup <job> --dry-run <text>
fanout --dry-run --task t... | best-of --dry-run --models a,b <text>
```

`--estimate` and `--dry-run` work on task, run, followup, fanout and best-of (on
fanout and best-of both print the dry run). Commands that act on an existing
job (approve, apply, undo, queue) spend nothing new, so they have no preview.
A resumed or `--plan-first` run says what the estimate leaves out.

Prints the outline of the steps, the estimated cost of every task (best-of: one
run per model), the total, and the files it would probably touch. The file guess
scores the tracked files (`git ls-files`) against the prompt: a path named in
the prompt (10), a file name (6), shared words (1 each, 2 for the file stem).
The real plan is the agent's (`--plan-first`). No session, worktree or write.

### Batch (`costs batch`)

```
costs batch submit --kind review|summary --model p/m [--base ref] [--diff-file f]... [--file f]... [--focus t]
costs batch status [id] | list | results <id> [--json]
```

Non-agentic jobs through the provider batch API (about half the price, answered
within a day): `review` of a diff (`--diff-file`, or `git diff` against `--base`
or HEAD), `summary` of each `--file`. Providers: Anthropic (Message Batches) and
OpenAI (Files plus Batches, `/v1/chat/completions`). It is available only when
`batch.enabled` is on, the model is `anthropic/...` or `openai/...`, and
`ANTHROPIC_API_KEY` or `OPENAI_API_KEY` is set; otherwise the command fails with
`Batch is not available: <which one is missing>` (exit 1). `ANTHROPIC_BASE_URL` and
`OPENAI_BASE_URL` count only when they name the official host or a loopback
address; any other value is ignored so a proxy never receives the key (the same
holds for `costs billing`). A batch reads `--file`, `--diff-file` and
`--prompt-file` only inside the workspace, and `list` shows this workspace (all
with `--all`). Prompts are scanned for secrets. At
most `batch.maxTasks` jobs per batch, and 400,000 characters per diff. Batches
are kept in `<data dir>/batches.json`; `status` and `results` refresh the state
from the provider. `results` exits 2 while the batch is not finished.

### Billing check (`costs billing`)

```
costs billing [--days n|--since YYYY-MM-DD] [--json]
```

Compares the plugin's recorded cost per provider (the model prefix, every
workspace) with the provider's own cost report: Anthropic
`/v1/organizations/cost_report` (amounts in cents) and OpenAI
`/v1/organization/costs`. The admin key is read from `ANTHROPIC_ADMIN_KEY` or
`OPENAI_ADMIN_KEY`, or from the variable named in `billing.keys`; it is never
stored or printed. Without a key, or when the provider fails, the provider shows
`not available` with the reason and the command still exits 0.

## For integration

- Core programs (Effect, no Promise): `estimatePrompt`, `dryRunOf`,
  `budgetStatuses`, `raiseBudgetAlerts`, `groupRecords` / `groupsToCsv`,
  `compareBilling` (call it from `cost` when `billing.compare` is on), the batch
  programs. Services to provide: `CostLedger`, `AlertStore`, `BatchStore`, `Http`
  (fakes in `tests/core/costs-support.ts`).
- API / MCP: expose the subcommands as tools that run `costs <name> --json` and
  return the parsed JSON: `costs_estimate`, `costs_dry_run`, `costs_budget`,
  `costs_report` (`by`, `days`, `since`, `all`), `costs_wizard` (`provider`,
  `search`, `apply`), `costs_batch` (`action`, `kind`, `model`, `base`, `files`,
  `id`), `costs_billing`. `task` / `run` options `estimate` and `dry_run` map to
  `--estimate` and `--dry-run`. The summaries in `cost --json` can add
  `budgets: budgetStatuses(workspace)` and, when `billing.compare` is on, the
  billing comparison.
- Exit codes: usage errors 3; batch unavailable or a provider error 1;
  `batch results` before the end 2; unknown batch id 4.
