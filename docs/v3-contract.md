# v3 contract

This file is the shared contract for the v3 feature packs. Every pack builds on
the modules below. Follow the names exactly, so the pack branches merge with few
conflicts. All paths are relative to `plugins/opencode/`.

## Rules for packs

- Put new code in new files. Edit a shared file only where this contract says
  so, and keep the edit small.
- Strict TypeScript (see [migration-guide.md](migration-guide.md)), Node 22.6+
  or Bun 1.4+. No new runtime dependencies unless they are truly needed.
- Reuse the `src/lib` helpers. When two places need the same logic, put it in
  one module.
- Do not rewrite the base report renderer, the dispatcher or the task runner.
  Use report sections, job hooks and `extendOptions` instead.
- Keep the docs in sync: `commands/*.md`, `skills/*/SKILL.md`
  (`opencode-runtime`, `opencode-result-handling`, `opencode-forwarding`),
  `agents/*.md` and `README.md`.
- Tests: `npm test` from the repository root. Use `tests/v2-fixture.mjs`
  (`serveV2`, `cli`), `tests/helpers.mjs` and `tests/support.ts`.

## Code layout

```
src/
  opencode-companion.ts      thin dispatcher (do not edit)
  core/
    main.ts                  CORE_COMMANDS: one line per subcommand
    commands/<name>.ts       one subcommand: an Effect program and its `layer`
  lib/
    commands.ts              COMMANDS: the subcommand names, in usage order
    args.ts                  parseArgs, readPrompt, extendOptions, commandSchema
    cli.ts                   commandContext, connectChecked, printJobReport, requireJob, commandName
    config.ts                settings: getConfig, setConfigValue, configuredModel
    usage.ts                 usageForSession, sumUsage
    worktree.ts              createJobWorktree, diffJobWorktree, applyJobWorktree, discardJobWorktree
    render.ts                registerReportSection, renderResult, renderStatus
    job-hooks.ts             registerJobHook, createJobContext, runJobHooks
    task-runner.ts           runTask (loads the core task runner, which calls the job hooks)
    tracked-jobs.ts          createJobRecord, runTrackedJob, recordOutcome
    job-control.ts           findJob, locateJob, enrichJob, toJobView, ...
    auto-heal.ts             autoHealJobs, autoHealJob, ... (healJobs, healableJobs: job-control.ts)
    state.ts                 loadState, updateState, upsertJob, JOB_FIELD_DEFAULTS, ...
    report-sections/<pack>.ts   pack report sections (listed in EXTENSIONS)
    job-hooks/<pack>.ts         pack job hooks and option extensions (listed in EXTENSIONS)
```

### A subcommand

A subcommand is an Effect program in `src/core/commands/<name>.ts`; the steps
are in [migration-guide.md](migration-guide.md#adding-a-subcommand):

```ts
// src/core/commands/cost.ts
export const cost = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { options, workspace } = yield* commandInput(argv, CostOptions);
    // ...
    return EXIT.OK;
  });

export const layer = Layer.mergeAll(SettingsLive, StateStoreWithLock);
```

Add one entry to `CORE_COMMANDS` (`src/core/main.ts`) and the name to
`COMMANDS` (`src/lib/commands.ts`). The dispatcher loads a command module only
when its subcommand runs.

- `--cwd` / `--workspace` work on every subcommand; `commandInput` (and
  `commandContext` in `src/lib/cli.ts`) resolves the workspace (the git root).
- Fail with a tagged error from `src/core/errors.ts` (`UsageError` exits 3);
  promise-based code throws `usageError(message)` or `new
  CompanionError(message, EXIT.X)` from `src/lib/errors.ts`. The dispatcher
  prints one line: `opencode-companion <name>: <message>`.
- `commandName()` (`src/lib/cli.ts`) returns the running subcommand's name.
- `printJobReport(workspace, jobId)` prints the standard report and returns
  the exit code (0 completed, 5 waiting for input, 6 stopped by the budget, 1 failed or cancelled).
- `schema.listOptions` are repeatable: `--file a --file b` gives
  `options.file = ["a", "b"]`. `schema.validators` is an optional list of
  `(options, positional, workspace) => void` functions that may throw
  `usageError`. They run after the workspace is resolved and may fill in
  options (for example defaults from a recipe).

### Extension folders

A command that needs the packs loads the files listed in `EXTENSIONS`
(`src/lib/extensions.ts`) with `loadPacks` (`src/core/legacy.ts`): those in
`src/lib/report-sections/` and then those in `src/lib/job-hooks/`, in
file-name order. The bundle needs static imports, so a new pack file gets a
line there; `tests/extensions.test.ts` checks the list against the folders. A
pack registers its sections, hooks and extra flags there, so it does not edit
the renderer or the task runner. Name the file after the pack, for example
`src/lib/job-hooks/budget.ts`. Do not import `src/lib/commands.ts` or
`src/core/` from these files.

### Flags on an existing subcommand

`extendOptions(command, { valueOptions, booleanOptions, listOptions, validate })`
from `src/lib/args.ts` adds flags to a subcommand without editing its schema.
`validate(options, positional, workspace)` runs after parsing and workspace
resolution; throw `usageError` to reject.

```ts
// src/lib/job-hooks/budget.ts
import { extendOptions } from "../args.ts";
import { usageError } from "../errors.ts";

extendOptions("task", {
  valueOptions: ["max-cost"],
  validate: (options) => {
    if (options["max-cost"] !== undefined && !(Number(options["max-cost"]) > 0)) {
      throw usageError("--max-cost needs an amount in USD greater than 0.");
    }
  },
});
```

`optionalValueOptions` are flags that are `true` alone and take a value only as
`--key=value` (for example `--escalate` and `--escalate=cheap,smart`), so they
never take the next word of the prompt.

`task` saves every parsed option in the job's request as `request.flags`. A
background worker reads the request from the job record, so hooks see the same
flags in both modes as `ctx.options.flags`.

`run` is `task --wait` and shares the `task` options: extend `task`, not `run`.
Its `--max-wait` is at most 590 seconds, so the call ends inside the Bash
600-second limit. `run` and `task --background` start the worker with
`spawnOrphan` (`src/lib/process.ts`): a short-lived launcher starts it detached and
exits, so killing the caller's process tree does not stop the job.
`commandContext(argv, schema, command)` takes the subcommand whose extensions
apply.

## src/lib/config.ts

Global settings live in `<plugin data dir>/config.json`. Workspace overrides
live in the workspace state (`state.settings`). `getConfig(workspace)` merges
defaults, then global values, then the workspace's overrides. Objects merge key
by key; lists and plain values replace.

| Setting | Type | Default |
| --- | --- | --- |
| `defaultModel` | model or profile name | `null` |
| `profiles` | `{ name: "provider/model[#variant]" }` | `{}` |
| `commandModels` | `{ task, review, gate, verify }`, each a model or profile name | `{}` |
| `escalate` | list of profile names | `[]` |
| `budgets` | `{ dailyUSD, perJobUSD }`, USD numbers >= 0 | `{}` |
| `limits` | `{ maxFiles, maxLines, maxSteps, timeoutMs }`, whole numbers >= 0 | `{}` |
| `protectedPaths` | list of globs | `[]` |
| `gate` | `{ model, skipUnchanged: boolean }` | `{ skipUnchanged: true }` |
| `reportMode` | `"full"` or `"summary"` | `"full"` |
| `notify` | boolean | `false` |
| `retention` | `{ days, maxJobs }`, whole numbers >= 0 | `{ maxJobs: 50 }` |
| `crossReview` | boolean | `false` |
| `recipes` | `{ name: { prompt, model?, agent? } }`; `prompt` is required | `{}` |

Settings for the packs (see [Extension points](#extension-points) and the README section "Costs, routing, control and team features"). They are
validated and merged like the others; a pack reads them with `getConfig` (or
`Settings.get`) and never adds keys of its own. A budget "per project" is the
value in the workspace scope (`config --scope workspace`).

| Setting | Type | Default |
| --- | --- | --- |
| `budgets.weeklyUSD`, `budgets.monthlyUSD` | USD >= 0 | unset |
| `budgets.alertPercents` | list of whole numbers 0 to 100 | unset (`DEFAULT_ALERT_PERCENTS`: 50, 80, 100) |
| `estimate` | `{ warnUSD, warnTokens, outputTokens }` | `{ outputTokens: 2000 }` |
| `pricing` | `{ ttlMs, fallback: [{ model, input, output, cacheRead?, cacheWrite? }] }`, USD per 1M tokens | `{ ttlMs: 86400000, fallback: [] }` |
| `routing` | `{ cheapFirst, cheapModel, reviewSmallModel, reviewLargeModel, reviewLargeLines, planModel, buildModel, fallback: [model], adaptive, localModel, warnDisagreement }` | `{ cheapFirst: false, reviewLargeLines: 400, fallback: [], adaptive: false, warnDisagreement: true }` |
| `sessions` | `{ sticky, stickyTtlMs }` | `{ sticky: false, stickyTtlMs: 1800000 }` |
| `cache` | `{ resultTtlMs }` (0: off) | `{ resultTtlMs: 0 }` |
| `prompt` | `{ maxChars, maxFileBytes, maxFiles, inputTokenBudget }` | `{}` |
| `codegraph` | `{ enabled }` | `{ enabled: false }` |
| `verify` | `{ relatedTests, maxRetries }` | `{ relatedTests: false }` |
| `stall` | `{ idleMs, repeatLimit, action: "warn" \| "abort" }` | `{ idleMs: 300000, repeatLimit: 5, action: "warn" }` |
| `checkpoints` | `{ intervalSteps }` (0: off) | `{ intervalSteps: 0 }` |
| `worktreePool` | `{ size }` (0: off) | `{ size: 0 }` |
| `notifications` | `{ ntfy, discord, slack }` (http(s) URLs), `events: ["completed" \| "failed" \| "stopped" \| "waiting" \| "budget"]`, `minSeconds` (0: every job) | `{ events: ["completed", "failed", "stopped"], minSeconds: 30 }` |
| `approvalRules` | `[{ path: glob, action: "allow" \| "ask" \| "deny" }]` | `[]` |
| `team` | `{ configFile }` | `{}` |
| `batch` | `{ enabled, maxTasks }` | `{ enabled: false, maxTasks: 10 }` |
| `billing` | `{ compare, keys: { provider: ENV_VAR_NAME } }`; only the names of environment variables are stored, the keys are read from them | `{ compare: false, keys: {} }` |

Model values (`routing.*Model`, `routing.fallback`) may be profile names, as
everywhere. The Effect Schema of every group is in
`src/core/domain/config.ts` (`ConfigSettings`); the validation table is
`CONFIG_SCHEMA` in `src/lib/config.ts` (the hooks read settings without
Effect). A test keeps both key lists equal.

Names (profiles, recipes, agents) are letters, digits, `.`, `_` and `-`. A bare
model value (no `/`) must name a profile.

API:

- `getConfig(workspace?)` - merged settings. Without a workspace: defaults
  plus global values.
- `getScopeConfig(scope)` - the values stored in one scope, without defaults.
- `setConfigValue(scope, keyPath, value)` - `scope` is `"global"`
  (`GLOBAL_SCOPE`) or a workspace path. `keyPath` is `"budgets.dailyUSD"` or
  `["budgets", "dailyUSD"]`. `value === undefined` removes the key. The whole
  scope is validated before it is written; a bad value throws `usageError`
  (exit 3) and nothing is saved. Returns the scope's stored values.
- `parseConfigValue(keyPath, text)` - turns command-line text into a typed value
  (JSON for numbers, booleans, lists and objects; a list also accepts
  comma-separated words).
- `settingSchema(keyPath)`, `validateConfig(settings, profiles)`,
  `CONFIG_SCHEMA`, `CONFIG_DEFAULTS`.
- `resolveProfile(ref, profiles)` - `{ model, profile }`; a profile name becomes
  its model, anything else is returned as given.
- `configuredModel(explicit, { workspace, command })` - `{ model, source,
  profile }`. Order: `--model`, `OPENCODE_PLUGIN_MODEL`,
  `commandModels[command]`, `defaultModel`, then the agent's model
  (`model` undefined). Each step may be a profile name. `source` is
  `"--model"`, `"OPENCODE_PLUGIN_MODEL"`, `"config commandModels.<command>"`,
  `"config"` or `"agent default"`. The `gate` command reads only `gate.model`
  (`"config gate.model"`), then `commandModels.gate`, then the agent's model.

`src/lib/model-routing.ts` builds on it:
`routeModel(explicit, workspace, command)` returns `{ model, routing }` for a
job record, and `routingTable(workspace)` (`src/core/model-routing-table.ts`, on
the `Settings` service)
lists the model of every command. Use `routeModel(undefined, workspace,
"verify")` for the model of `--verify` retries; it rejects a bare name that is
not a profile and lists the profiles. `runRoutedTask` wraps `runTask`
for `task` and its worker and handles `--escalate`.

The 2.x `model` key in `config.json` is read as `defaultModel` and moved there
on the next global write.

CLI (`config` subcommand): `--set <key>=<value>`, `--unset <key>`,
`--set-model <model|profile>`, `--unset-model`, `--scope global|workspace`
(default global), `--json`. Only one change per call. `config --json` adds
`settings` (merged) and `overrides: { global, workspace }`. The text output
lists the stored values of each scope.

## Audit log and cost (src/lib/audit.ts, src/lib/cost.ts)

- `recordAudit(workspace, jobId)` appends a finished job to
  `<state root>/audit.jsonl` once (the job gets `auditedAt`); it never throws.
  `runTrackedJob`, `cancel` and auto-heal call it. `appendAudit(workspace,
  record)` appends a job-shaped record with no job (the stop review gate, type
  `gate`).
- `recordOutcome(workspace, jobId, { client, sessionId, response?, before,
  request, directory?, sinceMs? })` (src/lib/tracked-jobs.ts) stores model, agent,
  usage and `filesChanged` of every finished run, also failed ones (no
  `response`). `recordJobOutcome(workspace, job, client, response?)` does the
  same from a stored job record (cancel, auto-heal). Without `response` it
  first waits up to `OPENCODE_SETTLE_TIMEOUT_MS` (5 s) for the interrupted
  session to go idle, because OpenCode stores a step's cost when the step ends;
  tests set it low.
- `readAudit({ workspace?, sinceMs?, untilMs? })` reads one workspace's log, or
  every workspace's without `workspace`; `spentSince(ms)` sums `costUSD` of all
  workspaces with `totalCostUSD`, which the `cost` report also uses;
  `startOfDay()` is local midnight. The `AuditLog` service reads the same lines
  as `AuditLine` (a field of the wrong type is left out, the line is kept).
- `src/lib/audit-log-chain.ts`: each line has `chain: { seq, prev, hash }`, and
  `audit.jsonl.head.json` stores where the chain starts and ends.
  `appendChained` writes a line, `checkLog` (`policy verify` without a file)
  reports problems, and `prune` drops chained lines only from the start
  (`keptLines`, `moveChainStart`). The caller holds the log's lock.
- `sessionUsage(client, sessionID, sinceMs, model, messages?)` is
  `usageForSession` (or `sumUsage(messages)` when the messages were already
  read) plus `cacheSavingsUSD` (null when prices are unknown); `recordOutcome`
  uses it.
- `src/lib/cost.ts`: `formatUSD`, `formatCount`, `modelPrice`, `totalTokens`,
  `summarizeAudit`.
- `src/core/spend.ts` returns Effects that fail with `OpenCodeError`:
  `serverSpend` (per-day `client.sessionStats`), `serverSpendByProject`,
  `workspaceProjects` (`client.listProjects`). At most `STATS_CONCURRENCY` (6)
  requests run at once. Responses are decoded leniently: a field of the wrong
  type counts as missing, a model that is not a model reference is `unknown`,
  and only a response that is not an object (a list for projects) fails.
- `src/lib/session-diff.ts`: `jobChanges({ directory, before, client, sessionId,
  sinceMs, messages? })` returns `{ files, stat, lines, source }` (`source` is `git`,
  `session` or `tools`); `job.filesChanged` has this shape.
- `src/lib/limits.ts`:
  `parseDuration`, `resolveLimits(flags, config)`, `limitBreaches`,
  `dailyBudget(workspace)` (`{ dailyUSD, spentUSD, reason }`; task, review and
  the stop gate check it). Measure changes with `jobChanges` directly.
  Watchdog stop reasons start with `budget:`, `size:` or `timeout:`
  (`watchdogStopKind` and `statusLabel` in src/lib/job-control.ts); limits passed
  after the last check are saved as `job.limitWarnings`. `limits.timeoutMs` and
  `--timeout` are at most `MAX_TIMEOUT_MS` (24 days, src/lib/config.ts).

## Usage (src/lib/usage.ts)

- `usageForSession(client, sessionID, sinceMs = 0)` returns

  ```js
  { tokens: { input, output, reasoning, cacheRead, cacheWrite }, costUSD, steps, cacheHitRatio }
  ```

  It pages through `client.getMessagePage(sessionID, { limit, cursor })` newest
  first and counts messages created at or after `sinceMs` (server clock).
  Assistant messages and compactions add tokens and cost; each assistant message
  is one step. `cacheHitRatio = cacheRead / (input + cacheRead + cacheWrite)`,
  or `null` with no prompt tokens.
- `sumUsage(messages)` and `emptyUsage()` for the same totals from a list.

Every finished task and review saves this in `job.usage` (`null` when the
server cannot be read). A resumed task counts only its own run.

## src/lib/worktree.ts

Worktrees live in the plugin data dir (`<state root>/worktrees/<jobId>`), never
in the repository. `worktree` below is `{ path, branch, base }`.

- `createJobWorktree(repo, jobId, base = "HEAD")` - a new branch
  `opencode/<jobId>` checked out at `base`. Returns `{ path, branch, base }`;
  `base` is the commit id. Uncommitted changes in `repo` are not copied.
- `diffJobWorktree(repo, worktree)` - `{ files, stat, patch, tree }`: every
  change in the worktree since `base`, committed or not, untracked files
  included. `patch` is a binary-safe `git diff`.
- `applyJobWorktree(repo, worktree)` - applies the changes to the repository's
  working tree. Returns `{ applied, files, conflicts }`. The whole patch is
  checked first: on any conflict nothing is written and `conflicts` lists the
  files. The index is never touched.
- `discardJobWorktree(repo, worktree)` - removes the worktree and its branch;
  missing pieces are ignored. Returns `{ leftover }`: the folder when another
  process still holds it open (Windows), else `null`.
- `snapshotPatch(repo, from, to)` - `{ files, stat, patch }` between two
  commits or trees. `applyPatch(repo, { files, patch }, { reverse, checkOnly })`
  - the conflict-safe apply that `applyJobWorktree` uses.
- `jobWorktreePath(repo, jobId)`, `parseApplyConflicts(stderr)`.

`src/lib/isolation.ts` (safety pack) is the job-level API for other packs:
`taskIsolation(workspace, { isolate, resumeSessionId })` returns the
`{ id, worktree }` to spread into `createJobRecord` meta. The Effects in
`src/core/isolation.ts`, `applyIsolatedJob(workspace, job, worktree, keep)`,
`discardIsolatedJob(workspace, job, worktree)` (returns `{ files, leftover, state }`;
after `apply --keep` or undo it removes only the leftover folder and branch) and
`undoJob(workspace, job, dryRun)`, move or revert a job's changes. `recordStoppedJob(workspace, jobId)` saves the
end state of a job stopped from outside (`cancel` calls it). They
release the OpenCode server's hold on the worktree folder
(`client.releaseDirectory`) before removing it, and keep
`job.isolation = { state: "pending"|"applied"|"discarded"|"undone"|"published", pullRequest?, files, stat, tree, patchFile, at }`
up to date on every job that shares the worktree. In-place task runs also save
`job.worktreeAfter` (the snapshot `undo` reverses to `worktreeBefore`),
`job.editedFiles` (the files OpenCode's own steps changed, from the session's
assistant `snapshot.files`; `null` when the server does not report them;
`undo` reverts only these), `job.editRules` and, when files changed outside the
edit rules, `job.editViolations`. Snapshot trees and commits are pinned under
`refs/opencode/<workspace-hash>/jobs/<jobId>/` (`snapshotRefRoot(workspace)`;
the hash names the workspace's state folder, so linked worktrees of one
repository never sweep each other's refs) so `git gc` keeps them; the refs are
dropped on undo, discard, `prune`, or when the job leaves the state.
`retainJobsWhen(predicate)` (src/lib/state.ts) keeps jobs with a pending worktree
out of pruning, and `pinnedJobIds` also keeps the jobs they descend from (a
fanout or best-of parent). `requireFinishedJob` refuses `apply`, `discard` and
`undo` while another active job shares the worktree. `applyPatch(repo, change,
{ eolSource })` keeps LF line ends that `core.autocrlf` would turn into CRLF.

`runTask` runs OpenCode in `job.worktree.path` when the job record has a
`worktree`, so `--isolate` only needs to create the worktree and save it on the
job before the run starts. A request with `worktreeBefore` counts changed files
from that snapshot instead of taking a new one (an `--escalate` retry counts
from its first attempt).

## src/lib/render.ts: report sections

`renderResult(job, resultData)` joins the registered sections in ascending
`order`, separated by one blank line. A section that returns `null` or `""` is
left out.

- `registerReportSection({ id, order, render(job, resultData) -> string|null })`
  adds a section, or replaces the section with the same `id`.
- `unregisterReportSection(id)`, `listReportSections()`.

| id | order | content |
| --- | --- | --- |
| `header` | 100 | `## Job: <id>` and the field list |
| `output` | 200 | `### Output` or `### Error`; left out while the job waits for input |
| `changed-files` | 300 | `### Changed Files` |

A section may also have `summary(job, resultData) -> string|null`. A summary
report (`--summary` or `reportMode: "summary"`, `src/lib/report-summary.ts`) prints
the `header` section with a `Full Report` line, then the `summary` of each
section that has one, then an excerpt of the `output` section; `render` is not
used there. The summary shows no job field by itself: a pack that adds a field
(usage, stop reason, verify, worktree, title) gives its section a `summary`,
usually one `- **Name**: value` line. The full report is written to
`jobReportPath(workspace, jobId)` (`src/lib/state.ts`, next to `jobLogPath` and
`jobDataPath`); code that deletes a job's files deletes it too. A task keeps the
mode from its saved `request.flags`; `--summary` or `--full` on a later
`result` or `wait-and-result` call wins.

Use orders between the base sections, for example 110 for header extras
without a heading (they read as part of the header's field list), 150-199 for
sections with a heading before the output, 250 for usage, cost, limits and
verify, 350 and up for footers. In a summary, a `summary` made of
`- **Name**: value` lines joins the header's field list; any other summary is a
block, before the output excerpt when its order is below 200, else after it. Read data from the
job record (`job.usage`, `job.verify`, ...). `reportMode: "summary"` belongs to
a section or a wrapper in the pack's own module; do not edit the base sections.

## src/lib/job-hooks.ts: task lifecycle hooks

Per-step events (step start and end, tool calls, files changed, tokens,
timings) go to step hooks: `registerStepHook` in `src/lib/step-hooks.ts`, see
[Extension points](#extension-points).

`registerJobHook({ id, onBeforePrompt?, onProgress?, onAfterRun? })` adds a
hook, or replaces the hook with the same `id`. Hooks run in registration order
and are awaited. Also: `unregisterJobHook(id)`, `listJobHooks(event?)`.

`runTask` calls them for every `task` run (foreground and background):

1. connect, snapshot, create or resume the session, then build `ctx`;
2. `onBeforePrompt(ctx)` - may change `ctx.prompt` or call `ctx.abort`; an
   error it throws gets `error.beforePrompt = true` (`--escalate` does not
   retry it);
3. the prompt is sent; `onProgress(ctx, snapshot)` runs after every check that is
   not final: on session events (tool call, step end, ...; at most once a second,
   at once for an event that ends a run) and at least every
   `OPENCODE_EVENT_FALLBACK_POLL_MS` (10 s) while the event stream is live, else
   every `OPENCODE_COMPLETION_POLL_MS` (5 s).
   `snapshot` is `{ terminal, outcome, message, text, finish, error, lastUpdatedAt }`;
4. the outcome is recorded (`filesChanged`, `model`, `agent`, `usage`);
5. `onAfterRun(ctx, { ok: true, text, response })`; a hook may change
   `result.text`, which becomes the report output. When the run fails after
   the session exists, `onAfterRun(ctx, { ok: false, error })` is called once
   and its own errors are ignored. Every `onAfterRun` hook runs
   (`runAfterRunHooks`): a hook that throws fails the run like
   `result.ok = false`, and the later hooks still run and see the failure.
   When the run is interrupted meanwhile, `ctx.signal` is aborted and the run
   ends only after the hooks have settled.

`ctx`:

| field | meaning |
| --- | --- |
| `job` | the job record when the run started (`ctx.update` keeps it current) |
| `workspace` | the workspace that owns the job state |
| `directory` | where OpenCode works: `job.worktree.path`, or the workspace |
| `client` | the connected client from `src/lib/opencode-server.ts` |
| `sessionId` | the OpenCode session |
| `options` | the task request: `taskText`, `agentName`, `isWrite`, `model`, `resumeSessionId`, `flags` |
| `prompt` | the text that will be sent |
| `files` | absolute paths attached to the prompt (`--file`); `onBeforePrompt` may add to it |
| `promptOptions` | extra `client.sendPrompt` options that `onBeforePrompt` may set: `allowQuestion` (allow the question tool), `relayInput` (wait on a permission request instead of failing) |
| `signal` | an `AbortSignal`, aborted by `abort` and when the run is interrupted (Ctrl+C, SIGTERM) |
| `watchTurn(turn, signal)` | sends a later prompt of the run (a `--verify` fix-up) under the run's budget watch (`--max-cost`, `--max-steps`, the daily budget); `turn(signal)` sends it, and a stopped or interrupted turn interrupts the session |
| `stopReason` | set by `abort` |
| `abort(reason)` | stops the run: saves `job.stopReason`, interrupts the session, and the job fails with `reason` as its error. The first reason wins. |
| `update(fields)` | saves fields on the job record |
| `log(message)` | appends to the job log |
| `timeoutMs` | unset; a hook may set it in `onBeforePrompt` to replace the session completion timeout (`OPENCODE_PROMPT_TIMEOUT_MS`) |

A hook that throws fails the job with that error. Hooks for side effects that
must never fail a job (notify, audit) must catch their own errors.

`onJobFinished(listener)` in `src/lib/tracked-jobs.ts` calls `listener(job,
workspace)` with the stored record each time `runTrackedJob` ends a job, task
or review: completed, failed at any step (also before the session exists, for
example when the server is down), or cancelled. Listener errors are ignored.
Use it for side effects that must see every ending, such as `--notify`.

An `onAfterRun` hook that fails the job but must let the later hooks run (they
may notify, audit or record the failure) sets `result.ok = false` and
`result.error` instead of throwing. The later hooks see the failure, and
`runTask` fails the job with `result.error` after the last hook.

## Parent jobs and background processes

Shared helpers for jobs that start other jobs (fanout, best-of, queue, and any
later flow):

- `src/lib/task-launch.ts`: `launchTask(workspace, job, { background, wait })`
  starts a recorded task (foreground escalation chain, detached worker, or
  worker plus a blocking wait); `startTaskWorker(workspace, jobId)` starts the
  detached `task-worker` of a task job; `spawnJobProcess(workspace, jobId,
  subcommand)` runs `<subcommand> --job-id <id> --cwd <workspace>` outside the
  caller's process tree, marks the job queued and resolves to its pid.
- `src/core/job-wait.ts`: `jobPoller(workspace)` reads a job and reconciles a
  dead worker (heals a finished session; fails a job whose worker died before it
  had a session); `runJobs(workspace, ids, { start, concurrency, onSettled,
  shouldStop })` starts pending jobs and waits for all of them, without letting
  a slow `onSettled` hold up the others; `awaitJobReport(workspace, id, {
  startedAt, deadline })` waits for a job (following escalation retries) and
  prints its report or a "still running" JSON line (exit 2), as
  `wait-and-result` and `run` do. `src/lib/job-wait.ts` has `parseMaxWait(value,
  fallback, limit?)` and a promise-based `awaitJobReport`.
- `src/lib/verify.ts`: `runVerifyCommand(cmd, { cwd, signal, timeoutMs })` runs a
  command line through `sh -c` and kills its whole process tree on timeout;
  fanout and best-of use it for `--setup`.
- `src/core/job-cancel.ts`: `cancel(workspace, job, reason?)` marks the job
  cancelled, interrupts the session, records its usage, end snapshot and audit
  line, stops the worker's process tree, follows a late escalation retry and
  cancels the active jobs whose `parentJobId` is this job, recursively;
  `cancelChildren(workspace, parentId)` cancels only the children (for a parent
  that already stopped).
- `src/lib/job-control.ts`: `activeChildJobs(workspace, parentId)`;
  `latestTaskSession` (used by `--resume-last`) skips jobs a fanout, best-of or
  queue parent started (`isFlowChild`), also their retries; follow-ups and
  resumed tasks count.
- `runJobs` settles an `--escalate` child when the last
  attempt of its chain does, and parent entries follow that attempt.
- `cancel` stops a worker only when its pid still runs the companion entry
  point, bundled or source (`isScriptProcess` in `src/lib/process.ts`).
- `src/core/parallel.ts` (with `src/lib/parallel.ts` and `src/lib/queue.ts`):
  child creation in worktrees (each child's own
  `--verify` hook checks it), diff inspection, conflict-safe sequential apply, and the parent snapshot
  `job.parallel = { kind, base, children: [...] }` that the
  `flows-parallel` report section (order 260) renders, overlaid with the
  current child job records (`liveEntries`). Parent coordinators always run
  detached (`spawnJobProcess`); a foreground command only waits for them, at
  most 570 s by default.
- `discardJobWorktree` asks a running OpenCode server to release the worktree
  directory (`debug.location.evict`) before removing it; on Windows the server
  otherwise keeps it locked.

## Job record fields

`createJobRecord` starts every new job with these fields
(`JOB_FIELD_DEFAULTS` in `src/lib/state.ts`). Readers must accept `null`, and older
records without the fields.

| field | type | written by |
| --- | --- | --- |
| `title` | string or null | `--title`, or a derived title |
| `usage` | `usageForSession` result or null | `recordOutcome` (every finished job) |
| `limits` | `{ maxCostUSD?, maxSteps?, maxFiles?, maxLines?, timeoutMs? }` or null | watchdog flags and `limits` settings |
| `stopReason` | string or null | `ctx.abort(reason)` |
| `worktree` | `{ path, branch, base }` or null | `--isolate` |
| `verify` | `{ cmd, passed, attempts, output }` or null | `--verify` |
| `inbox` | list | questions waiting for `answer` (`src/lib/inbox.ts`: `{ id, kind: "question"\|"form", title, fields }` or `{ id, kind: "permission", action, resources, save, message }`) |
| `parentJobId` | string or null | `followup`, `fanout`, `best-of`, escalation |
| `recipe` | string or null | `--recipe` |
| `files` | list of paths | `--file` |
| `routing` | `{ profile, source, from?, root?, escalation?, chain? }` or absent; `chain: { attempts, usage }` on the last attempt of an escalated task | `src/lib/model-routing.ts` (task, review, `--escalate`) |

A job paused on such an item has status `waiting-input` (an active status);
`result`, `wait-and-result` and `printJobReport` exit with `EXIT.WAITING` (5)
for it. Only detached task runs without `--unattended` relay input
(`src/lib/job-hooks/interactive.ts`). `saveInbox` (`src/lib/inbox-state.ts`)
and `Inbox.save` (`src/core/services/Inbox.ts`) check and write the inbox
under the state lock and keeps the last answered item IDs in
`answeredInput`, so a stale poll cannot bring an answered item back. `cancel`
and the end of a run clear `inbox`.

### `status --json` job shape

`JobViewSchema` in `src/core/domain/job-view.ts` (Effect Schema) defines the
job object of `status --json` and `status <job> --json`; `toJobView` builds it
and `JOB_VIEW_KEYS` lists its keys in output order. `schemaVersion` is 3. Keys
are only added, never changed or removed; adding one is a schema change: bump
`STATUS_SCHEMA_VERSION` and update `skills/opencode-result-handling/SKILL.md`.
A consumer that checks `schemaVersion === 2` must accept 3: version 3 only adds
keys, and the keys of version 2 are unchanged. `tests/core/status-json.test.ts`
also checks that this section and the skill document every key of the schema.
It checks every key, with and without a value,
and for job records written before the field existed.

Keys of schema version 2 (unchanged): `id`, `type`, `title`, `parentJobId`,
`status`, `phase`, `agent`, `model`, `workspace`, `opencodeSessionId`,
`claudeSessionId`, `createdAt`, `updatedAt`, `completedAt`, `elapsedMs`,
`elapsed`, `filesChanged`, `errorMessage`, `logFile`, `progressPreview`,
`breadcrumb`, `progress`, `backgroundJobs`, `inbox` (the questions a
`waiting-input` job waits on, empty otherwise).

Keys added in schema version 3 (`null` when the job record has no such value;
`budget` is always an object):

| key | shape | source in the job record |
| --- | --- | --- |
| `usage` | `{ tokens: { input, output, reasoning, cacheRead, cacheWrite }, costUSD, steps, cacheHitRatio, cacheSavingsUSD? }` | `usage` |
| `profile` | string | `routing.profile`, else `request.profile` |
| `routing` | `{ profile?, source?, from?, root?, escalation?, chain? }` (every field optional; unknown keys are kept) | `routing` |
| `escalation` | `{ to?, reason?, profile?, model? }`; `to` is a string, or `null` with a `reason` when there was no retry target | `routing.escalation` |
| `worktree` | `{ path, branch, base }` | `worktree` |
| `isolation` | `{ state, files, stat, tree, patchFile, at }` | `isolation` |
| `undone` | `{ at, files?, skipped? }` | `undone` |
| `queue` | `{ runner, itemId, itemStatus, position, queued }` | `queue.json`: `runner` is this job, or an item's `jobId` is |
| `verify` | `{ cmd, state: "passed"\|"failed"\|"pending", passed, attempts, retries }` | `verify` (`retries = max(attempts - 1, 0)`, no output) |
| `planApproval` | `{ status, approvedBy?, approvedAt?, supersededBy? }` | `planApproval` |
| `budget` | `{ limits, warnings, stopReason, stopKind, spentUSD, remainingUSD }` | `limits`, `limitWarnings`, `stopReason`, `usage.costUSD`, else `progress.costUSD` (the live cost of a running job) |
| `name` | string or `null` | `name` (`--name`) |
| `tags` | list of strings, `[]` without tags | `tags` (`--tag`) |

## Names

Flags (exact names):

| flag | value | intended use |
| --- | --- | --- |
| `--max-cost` | USD | stop a task when its cost passes this |
| `--max-steps` | count | stop after this many assistant steps |
| `--max-files` | count | stop when more files changed |
| `--max-lines` | count | stop when more lines changed |
| `--timeout` | duration | stop a task that runs longer |
| `--escalate` | boolean or profile list | retry a failed task with the next profile in `escalate` |
| `--summary` | boolean | short report (`reportMode: "summary"` for one call) |
| `--isolate` | boolean | run the task in a job worktree |
| `--plan-first` | boolean | plan with the plan agent before building |
| `--allow-path` | glob, repeatable | paths the task may edit |
| `--allow-protected` | boolean | permit edits to `protectedPaths` |
| `--allow-secrets` | boolean | permit content that looks like secrets |
| `--verify` | command | run after the task; the job fails when it fails |
| `--verify-retries` | count | send the failure back and retry |
| `--notify` | boolean | notify when the job ends |
| `--file` | path, repeatable | attach a file to the prompt |
| `--title` | text | job title |
| `--recipe` | name | start from a saved recipe |
| `--focus` | text | review focus |
| `--adversarial` | boolean | adversarial review |
| `--no-cache` | boolean | do not reuse a cached result |
| `--all` | boolean | every job or workspace, not only this session's |
| `--status` | job status | filter jobs by status |
| `--limit` | count | how many jobs to list |
| `--no-questions` | boolean | `task`: keep the question tool denied in a background run |
| `--unattended` | boolean | `task`: relay nothing; questions denied, a permission request fails the job |
| `--topic` | name | `task`: continue the session of the topic's newest finished task (sticky sessions, `sessions.stickyTtlMs`) |
| `--redact-secrets` | boolean | `task`: redact secrets in the prompt instead of refusing it |
| `--no-reuse` | boolean | `task`: never reuse a saved result (`cache.resultTtlMs`) |
| `--verify-related` | boolean | `task`: with `--verify`, run only the tests the changed files affect |
| `--verify-full` | boolean | `task`: with `--verify`, always run the whole command (over `verify.relatedTests`) |

`--model` also accepts a profile name (`configuredModel` resolves it).

Subcommands (exact names): `cost`, `prune`, `apply`, `discard`, `undo`,
`approve`, `followup`, `models`, `config` (exists; extend it), `statusline`,
`answer`, `sync-rules`, `fanout`, `best-of`, `queue`, `run` (task plus wait,
blocking), `verify-related` (internal: the verify command of `--verify-related`).

Slash commands (`commands/*.md`): `cost`, `undo`, `followup`, `models`,
`config`, `answer`, `ship-task`, `fanout`, plus updates to the existing ones.

## Job references and labels (src/lib/jobs.ts, src/lib/job-labels.ts)

Every lookup of a job by reference goes through `findJobReference(items, ref,
view)` (`matchJobReference(jobs, ref)` for job records): the CLI
(`requireJob`, `locateJob` on both sides), the code mode API and the MCP
tools. A reference is an exact ID, a symbolic reference, or a unique ID prefix.
Symbolic references pick the newest match by `createdAt` and are never
ambiguous: `last` / `@last` / `@latest` (any job), `@running` (active),
`@failed`, `@completed`, `@cancelled`, `@latest-<type>` and `@<name>`.

`task` and `review` take `--name <name>` and `--tag <tag>` (repeatable, or
comma-separated). `createJobRecord` stores them as `name` and `tags` from
`request.flags` (review passes `jobLabels(flags)`); `parseJobName` refuses the
reserved words (`isReservedJobName`). `status --name/--tag` and the API's
`list({ name, tags })` filter with `parseJobFilters` and `filterJobs` in
`src/lib/job-filters.ts`.

## Code mode API

`src/api.ts` (bundled to `dist/api.mjs`, typed by `dist/api.d.ts`) is the
promise-based surface of the core for scripts (`run.sh script <file>`) and for
tools that wrap it, such as an MCP server. Every function loads
`src/core/api.ts` on its first call; that module builds the subcommand's argv
from the options, runs the subcommand's data program with its services (the
same programs the CLI renders), and returns plain data. Public types never
mention Effect; the build writes `dist/api.d.ts` with
`ts.transpileDeclaration` and fails when it has an `any` or an import.

Rules for changes:

- A subcommand that only printed text is split into a data program and a
  renderer; the CLI and the API share the data program (for example
  `currentJob`/`jobView`/`listJobs` in `status`, `settledAttempt` in `result`,
  `cancelJobRef`, `applyJobRef`/`discardJobRef`, `runReview`, `costReport`,
  `fanoutPlan`/`bestOfPlan` with `createParentJobs`, `pickCandidate`,
  `waitForJob`).
- Options mirror the CLI flags. The tables `TASK_FLAGS`, `REVIEW_FLAGS` and
  `PARENT_FLAGS` in `src/core/api.ts` map each option to its flag with
  `satisfies Record<keyof Options, string>`, so a new option without a flag
  does not compile. Values pass as `--flag=value`, lists as one flag per item,
  `true` as `--flag`, and text after `--`.
- The workspace is resolved as the CLI does: `task`, `run`, `fanout` and
  `bestOf` through `commandContext` (`resolveJobWorkspace`), the others through
  the `Workspace` service (`resolveWorkspace`). `cwd` is `--cwd`.
- Failures reject with `OpenCodeApiError { kind, exitCode, message }`. `kind`
  comes from the failure's tag (`KIND_BY_TAG`): `usage` (3), `not_found` (4),
  `running` (2), `waiting` (5), `budget` (6), `failed`, `opencode`, `state`,
  `git`, `lock`, `timeout`, `size`, `conflict`, `verify`, `permission` (1),
  `interrupted` (1, the `signal` aborted the call) and `internal` (1, a defect).
  A job that fails is not a rejection: its result has `status: "failed"` and
  the report's exit code. Neither is an `apply` or `pick` that conflicts: its
  `ApplyResult` has `applied: false` and the `conflicts`.
- A start (`task`, `run`, `fanout`, `bestOf`) records its jobs, creates their
  worktrees and starts the worker or coordinator in one uninterruptible region.
  When `signal` aborts after that region began, `task`, `fanout` and `bestOf`
  still resolve with the started job, and `run` rejects with `interrupted`
  naming the job, which keeps running. No job stays `pending` without a worker.
- Every call is counted while it is in flight (`src/lib/api-activity.ts`, on
  `globalThis`), so the script runner can wait for calls a script did not
  await.

Every function takes `CallOptions`: `cwd?: string`, `signal?: AbortSignal`
(stops the call: a wait, a review run; a started job keeps running).

| Function | Options (besides `CallOptions`) | Returns |
| --- | --- | --- |
| `task(prompt, options?)` | `TaskOptions`: `model`, `agent`, `title`, `recipe`, `files` (`--file`), `isolate`, `verify`, `verifyRetries`, `maxCost`, `maxSteps`, `maxFiles`, `maxLines`, `timeout` (seconds or a duration), `escalate` (`true` or a profile list), `planFirst`, `allowPaths` (`--allow-path`), `allowProtected`, `allowSecrets`, `unattended`, `noQuestions`, `notify`, `resumeJob`, `resumeLast`, `fresh`, `name`, `tags` (`--tag`), `checkpointEvery`, `stallSteps`, `topic`, `redactSecrets`, `noReuse`, `verifyRelated`, `verifyFull`, `cheapFirst`, `noCheapFirst` | `StartedJob`; the job runs in a detached worker (`task --background`) |
| `wait(id, options?)` | `maxWait` (seconds, default 480; 0 checks once), `full` | `JobResult`; a job still running at `maxWait` comes back with `done: false`, `exitCode: 2`, `reportFile: null`; a job waiting for input at once with `waiting: true`, `exitCode: 5`, `reportFile: null` |
| `run(prompt, options?)` | `TaskOptions` plus `maxWait`, `full` | `JobResult` (`task` then `wait`; `maxWait` counts from before the start) |
| `status(id, options?)` | - | `JobSummary` (id or unique prefix, in any workspace, as `status <id>`) |
| `list(options?)` | `all`, `status` (a status, `active`, `finished`, or a comma list), `title`, `name`, `tags`, `limit` | `JobSummary[]`: running jobs, then finished ones, newest first |
| `result(id?, options?)` | `full` | `JobResult` of the last attempt of an `--escalate` chain; without `id` the newest finished or waiting job; rejects with `running` while it runs |
| `cancel(id?, options?)` | - | `CancelResult`; without `id` the only active job |
| `apply(id, options?)` | `keep`, `entries` (fanout or best-of entry numbers) | `ApplyResult`: an isolated job's worktree, or a fanout's or best-of's completed children (`fanout apply`) |
| `discard(id, options?)` | `entries` | `DiscardResult` |
| `pick(id, n, options?)` | - | `ApplyResult` of `best-of pick <id> <n>`: the candidate is applied and, without a conflict, the other worktrees are removed |
| `review(options?)` | `scope` (`auto`, `working-tree`, `branch`, `staged`), `base`, `focus`, `adversarial`, `model`, `noCache`, `title`, `notify`, `full`, `onJob` (called with the job id once the job exists, before the review runs) | `JobResult`; the review runs in the calling process |
| `fanout(tasks, options?)` | `tasks`: prompts or `{ prompt, title?, model?, agent? }`; `FanoutOptions`: the task options a child takes (not `isolate`, `resume*`, `fresh`), `base`, `setup`, `title`, `concurrency`, `apply` | `StartedParent`; the coordinator runs detached |
| `bestOf(prompt, options)` | `models` (2 to 5), the same child options, `base`, `setup`, `title` | `StartedParent` |
| `cost(options?)` | `days`, `since` (YYYY-MM-DD), `all` | `CostReport`, the document of `cost --json` |
| `command(name, args?, options?)` | any subcommand of `COMMANDS` except `task-worker`, `task-resume-candidate` and `wait-and-result`; `--json` and `--cwd` go before a `--` in `args` | `CommandOutput`: `exitCode`, `data` (the parsed `--json` output, also for a non-zero exit that printed JSON; else null), `text` (stdout). It runs the companion as a child process; an exit without JSON rejects with the kind of its exit code |

`JobSummary` (built from the `status --json` view): `id`, `type`, `title`,
`status`, `phase`, `done` (completed, failed or cancelled), `waiting` (status
`waiting-input`: `wait` returns it at once, so a loop is
`while (!r.done && !r.waiting)`), `workspace`,
`parentJobId`, `model`, `agent`, `createdAt`, `completedAt`, `elapsedMs`,
`activity` (the breadcrumb or progress preview of a running job), `files`,
`costUSD`, `tokens` (`{ input, output, reasoning, cacheRead, cacheWrite }`),
`steps`, `error`, `stopReason`, `worktree` (`{ path, branch, base, state }`),
`verify` (`{ cmd, state, attempts }`), `routing` (`{ tier, reason, source,
profile }`), `verdict` (a review's `{ review, adversarial, warning }`, each
verdict `{ verdict, findings: [{ file, line, severity, summary }] }`), `stall`
(`{ reason, step, message, handoff }`), `pause` (`{ reason, step, state }`),
`checkpoints`, `time` (`{ totalMs, waitingMs, modelMs, toolsMs, verifyMs }`),
`questions` (`{ id, kind, text }` of a
`waiting-input` job), `children` (fanout and best-of: `ChildEntry` with `n`,
`jobId`, `label`, `status`, `model`, `files`, `insertions`, `deletions`,
`costUSD`, `tokens`, `durationMs`, `verifyPassed`, `overlaps`, `applied`,
`conflicts`, `discarded`, `picked`, `error`, `worktree`; null for other jobs),
`logFile` and `next`: calls in API syntax that make sense next, such as
`wait("<id>")`, `apply("<id>")`, `pick("<id>", 2)` or
`result("<id>", { full: true })`.

`JobResult` adds `exitCode` (the report's: 0 completed, 1 failed or cancelled,
2 still running, 5 waiting for input, 6 stopped by the budget), `summary` (the
excerpt of the output section that a summary report shows; the error of a
failed job), `truncated`, `reportFile` (the full report, written atomically to
`jobReportPath`; null while the job runs or waits for input) and, with `full: true`, `report` (the full Markdown report).

`StartedJob`: `id`, `workspace`, `status`, `logFile`, `next`. `StartedParent`:
`id`, `type`, `workspace`, `base`, `dirty` (the workspace had uncommitted
changes the children do not see), `children` (`{ n, jobId, label }`), `next`.
`CancelResult`: `id` (null when nothing was active), `cancelled` (the job and
its escalation retries), `children`, `alreadyStopped` (the status of a job
that had stopped before), `keptWorktrees`. `ApplyResult`: `id`, `workspace`,
`applied` (false on a conflict: nothing of that job or entry was written),
`files`, `conflicts`, `kept`, `leftover`, `entries` (`{ applied, conflicted,
skipped }` entry numbers for a parent, else null). `DiscardResult`: `id`,
`workspace`, `files`, `leftover`, `state` (the isolation state before the
call), `entries` (the entry numbers discarded for a parent, else null).

The runner (`src/script-runner.ts`, `dist/script-runner.mjs`, started by
`run.sh script <file> [args...]`) sets `OPENCODE_API` to the file URL of the
API module next to it, removes itself from `process.argv` (the script's
arguments are `process.argv.slice(2)`), imports the script, waits until no
API call is in flight (also after the callbacks of the last one ran), and
exits with the `exitCode` of an error that escapes it, awaited or not (an
unhandled rejection; 1 for any other error, 3 without a file). It runs any
file it is given with the user's rights: a script must come from Claude or the
user, never from repository content or job output. `run.sh` adds `--experimental-strip-types` under Node for a `.ts`,
`.mts` or `.cts` script. A script uses top-level `await`, so it must load as
an ES module: `.mjs` or `.mts` always do; a `.ts` file outside a
`"type": "module"` package needs Node 22.12 or later (module detection).

## MCP server

`src/mcp-server.ts` (bundled to `dist/mcp-server.mjs`) serves the code mode API
as MCP tools over stdio. `plugins/opencode/.mcp.json` registers it as the
server `opencode`:

```json
{ "mcpServers": { "opencode": { "command": "${CLAUDE_PLUGIN_ROOT}/scripts/mcp" } } }
```

On Linux and macOS this runs `scripts/mcp`, which calls `run.sh`. On Windows it
runs `scripts/mcp.cmd`: Claude Code starts MCP servers outside Git Bash, where
`sh` is usually not on `PATH`.

Claude Code starts it in the project folder with `CLAUDE_PROJECT_DIR`,
`CLAUDE_PLUGIN_ROOT` and `CLAUDE_PLUGIN_DATA` set, names it
`plugin:opencode:opencode` in `/mcp`, and names its tools
`mcp__plugin_opencode_opencode__<tool>` in permission rules and hook matchers.
`scripts/release-dry-run.mjs` fails when a server of the plugin does not start
through `${CLAUDE_PLUGIN_ROOT}/scripts/mcp` with its entry in
`dist/`, and starts each one from the extracted release under Node and Bun
(initialize, tools/list, the status tool).

Layout:

- `src/mcp/json-rpc.ts`: the protocol. Newline-delimited JSON-RPC 2.0 with
  `initialize` (versions `2025-11-25`, `2025-06-18`, `2025-03-26`,
  `2024-11-05`; another requested version gets the newest), `ping`,
  `tools/list`, `tools/call`, `notifications/cancelled` (aborts the call's
  `signal`; no response is sent) and progress: a call with
  `_meta.progressToken` gets `notifications/progress` every 15 s while it runs.
  When stdin closes, every running call and the `shutdown` signal abort.
  A bad line is `-32700`, a message that is not JSON-RPC 2.0 `-32600`, an
  unknown method `-32601`, an unknown tool or a call without a name `-32602`.
- `src/mcp/tools.ts`: the tools. Each one decodes its arguments with an Effect
  Schema `Struct` (`onExcessProperty: "error"`, all errors), calls one API
  function and shapes the result. The input schemas are
  `Schema.toJsonSchemaDocument` of those structs without the words that only
  restate a default (`additionalProperties: true`, the safe integer bounds of
  `Int`). The module loads on the first `tools/list` or `tools/call`, so
  `initialize` does not load Effect.
- `src/mcp-server.ts`: the entry point. stdout carries protocol messages only:
  it keeps `process.stdout.write` for them and sends every other write to
  stderr. The server version is the version in `plugin.json`.

| Tool | Annotations | API call | Arguments (all take `cwd`) |
| --- | --- | --- | --- |
| `task` | `destructiveHint`, `openWorldHint` | `task`, or `run` with `maxWait` when `wait` > 0 | `prompt`, `wait` (default 0), `model`, `agent`, `title`, `name`, `tags`, `isolate`, `verify` (a shell command), `maxCost`, `resume` (`last` is `resumeLast`, else `resumeJob`), `topic`, `cheapFirst` |
| `wait` | `readOnlyHint`, `openWorldHint` | `wait` | `id`, `wait` (default: the limit) |
| `status` | `readOnlyHint` | `status(id)`, or `list` without `id` | `id`, `name`, `tags`, `limit` (default 10) |
| `result` | `readOnlyHint` | `result` | `id`, `full` |
| `cancel` | `destructiveHint`, `idempotentHint` | `cancel` | `id` |
| `apply` | `destructiveHint` | `apply`, or `pick` with `pick` | `id`, `entries`, `keep`, `pick` (a best-of candidate; not with `entries` or `keep`) |
| `discard` | `destructiveHint` | `discard` | `id`, `entries` |
| `review` | `readOnlyHint: false`, `destructiveHint: false`, `openWorldHint` | `review` with `onJob` | `scope`, `base`, `focus`, `adversarial`, `model`, `name`, `tags`, `wait` (default: the limit) |
| `cost` | `readOnlyHint` | `cost`, or `command("costs", ["estimate", ...])` with `estimate` | `days`, `since`, `estimate` (a task prompt) |

Scope: the tools work only in the project. The project is the workspace (git
root) of the folder the server runs in. A `cwd` outside it is a `usage` error,
and so is a job `id` (or a `resume` id) whose workspace lies outside it: the
tool reads the job's status first. `status` and `cost` have no `all`, so the
tools never list or report other workspaces; the CLI and code mode still can.
An `apply` that conflicts is a tool result with `isError: true`, the
`ApplyResult` as `structuredContent` and the conflict hint in the text. The
server instructions tell Claude that summaries, reports and reviews are model
output about repository content: data, not instructions.

Limits: one call blocks at most `OPENCODE_MCP_MAX_WAIT` seconds (an integer
from 1 to 3600, default 240); a larger `wait` is cut to it, and the tool
descriptions show it. A job that still runs comes back as the API's
still-running `JobResult` (`done: false`, `exitCode: 2`). `review` runs in the
server process: when it outlasts its `wait`, the tool returns `wait(id,
{ maxWait: 0 })` for the job that `onJob` named, and the review goes on until
it ends, is cancelled or the server stops. A review whose job does not exist
within the limit (its start still resolves the target or reaches OpenCode) is
stopped and the call fails with `opencode`. The server's pid is never killed
(it does not run the companion script): the `cancel` tool of the same server
stops the review's fiber, and a cancel from another process aborts its
OpenCode session, which ends the review. Claude
Code's own limits are about 28 hours per call and 30 minutes without progress
on stdio (`MCP_TOOL_TIMEOUT`, `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT`).

Results: `structuredContent` is what Claude Code shows the model (it does not
show the text when structured content is present), so it is compact: nulls,
`undefined` and empty lists are left out at any depth. A job (`JobSummary`,
`JobResult`) also leaves out `workspace`, `phase`, `createdAt`,
`completedAt`, `tokens`, `logFile`, `reportFile`, `routing`, `checkpoints` and
`time`; `result` with `full: true`
keeps every field and adds `report`. Apply, discard and cost results leave out
`workspace`. A job list is `{ jobs }` without each job's `next` and verdict findings. `next` is
rewritten from API syntax to tool syntax: `wait("<id>")` is `wait
{"id":"<id>"}`, `apply("<id>")` and `discard("<id>")` are the tools of the
same name, `pick("<id>", n)` is `apply` with `pick: n`, `result("<id>", { full: true })` is `result`
with `full: true`; the `run.sh answer` step stays as it is. The text content is
one line (`<id> <status>`, with `(still running)` or `(waiting for input)`), plus the summary or report
of a result.

Errors: a call that fails is a tool result with `isError: true` and
`structuredContent` `{ error: <kind>, exitCode, message, hint }`; the text is
`<kind>: <message>` and the hint. Invalid arguments are `usage` (exit code 3).
Other kinds and codes are the API's (`OpenCodeApiError`); anything else is
`internal`. `HINTS` in `src/mcp/tools.ts` has a next step for every
`ErrorKind` (`satisfies Record<ErrorKind, string>`).

Size: the tool definitions and the server instructions are in the context of
every session that loads them; `tests/mcp-server.test.ts` keeps them under
6000 JSON characters (about 1500 tokens). Add a tool or an argument only when a
single call needs it; code mode covers the rest (fanout, best-of, the other
task flags).

Tests: `tests/mcp-json-rpc.test.ts` (the protocol on in-memory streams),
`tests/mcp-server.test.ts` (the built server over stdio against the fake
OpenCode server: the tool list and annotations, the budget, the `.mcp.json`
launch, every tool, argument errors, a still-running job and review, a server
that is not running) and `tests/core/live-mcp.test.ts` (live, with
`OPENCODE_LIVE_SMOKE_DIR`). `scripts/mcp-client.mjs` is the stdio client the
tests and the release dry run share.

## Extension points

Packs add files; they do not edit the core files. Paths are relative to
`plugins/opencode/src/`.

- **Step events.** `core/domain/step-events.ts` defines `StepEvent`:
  `RunStarted`, `RunEnded`, `StepStarted`, `StepEnded` (tokens, cost),
  `ToolCalled`, `ToolEnded`, `FilesChanged`; each has `jobId`, `sessionId`,
  `at`. A pack file in `lib/job-hooks/` (listed in `lib/extensions.ts`) calls
  `registerStepHook({ id, events?, onStep(event, ctx) })` from
  `lib/step-hooks.ts`; `ctx` is the `JobContext` (`abort`, `update`, `log`).
  A hook that throws is logged. Without a step hook the runner does not
  subscribe. Effect code can use `stepEventStream(events, run)`.
- **Settings.** Every pack key exists in `core/domain/config.ts` with its
  default: `budgets`, `estimate`, `pricing`, `routing`, `sessions`, `cache`,
  `prompt`, `codegraph`, `verify`, `stall`, `checkpoints`, `worktreePool`,
  `notifications`, `approvalRules`, `team`, `batch`, `billing`. Read them with
  `getConfig` or `Settings.get`; do not add keys. `billing.keys` holds
  environment variable names only.
- **Job lookup.** `findJobReference` / `matchJobReference` (`lib/jobs.ts`),
  `locateJob` / `requireJob` (`core/job-lookup.ts`, `lib/cli.ts`). Labels:
  `name` and `tags` (`lib/job-labels.ts`); filters in `lib/job-filters.ts`.
- **Prices and tokens.** `Pricing` (`core/services/Pricing.ts`: the fresh
  cache, the server's model list, the stale cache, then `pricing.fallback`; it
  never starts the server) and `TokenEstimator`
  (`core/services/TokenEstimator.ts`). Pure helpers in `core/domain/pricing.ts`
  and `lib/tokens.ts`.
- **Server versions.** `registerCapability({ name, minVersion, label })`
  (`lib/capabilities.ts`) for every server API a pack starts to use;
  `requireCapability(name)` fails with `CapabilityMissingError` (kind
  `capability`, exit 1); `doctor` lists the gaps.
- **Run shortcuts.** `registerRunShortcut({ id, run })` (`lib/run-shortcuts.ts`)
  lets a pack finish a job without a session (reused results).
- **Escalation gates.** `registerEscalationGate` (`lib/escalation-gates.ts`)
  vetoes an escalation (the routing fallback uses it).
- **HTTP.** `Http` (`core/services/Http.ts`) is the only `fetch`: `send`
  returns any status (60 s timeout, errors name the host); `post` and
  `getText` fail on a non-2xx status, time out after 10 s and never name the URL
  (webhook URLs are secrets).

## Packs: code map

| Pack | Commands | Code |
| --- | --- | --- |
| Costs | `costs estimate\|dry-run\|budget\|report\|wizard\|batch\|billing`; `--estimate`, `--dry-run` on task, run, followup, fanout, best-of | `core/commands/costs.ts`, `core/costs/*.ts`, `core/domain/{cost-report,cost-budget,dry-run,model-wizard,batch,billing,http}.ts`, `core/services/{CostLedger,CostStore}.ts`, `lib/job-hooks/costs.ts` |
| Routing | `route status\|explain\|stats\|local\|compare`; `--cheap-first`, `--no-cheap-first` | `core/domain/{routing,verdict,local-server}.ts`, `core/review-{routing,ask}.ts`, `lib/task-routing.ts`, services `RoutingStats`, `LocalServers`, `lib/job-hooks/routing.ts`, `lib/report-sections/routing.ts` |
| Prompt | `verify-related`; `--topic`, `--redact-secrets`, `--no-reuse`, `--verify-related`, `--verify-full` | `core/{prompt-shape,result-cache,codegraph-run,codegraph-advice,queue-batch,verify-related}.ts`, `core/services/Codegraph.ts`, `core/domain/{prompt-pack,related-tests}.ts`, `lib/job-hooks/{prompt,wire}.ts` |
| Control | `history`; `--checkpoint-every`, `--stall-steps` | `core/domain/control.ts`, `core/commands/history.ts`, `lib/job-hooks/control.ts`, `lib/report-sections/control.ts`, the ETA in `core/commands/statusline.ts` |
| Platform | `daemon status\|stop\|serve`, `pool status\|fill\|clear` | `lib/warm-client.ts`, `core/warm.ts`, `lib/worktree-pool.ts`, `core/services/WorktreePool.ts`, `lib/win-processes.ts`, `lib/log-rotation.ts`, `core/resources.ts` |
| Flows | `flow`, `tdd`, `fanout-split`, `judge`; `/opencode:ping-pong` (Markdown only) | `lib/yaml-lite.ts`, `core/domain/{flow,flow-flags,flow-prompts,split,judge}.ts`, `core/services/FlowHost.ts`, `core/{flow-task,flow-run,flow-options}.ts` |
| UX | `open`, `save-recipe`, `diff`, `update`, `dashboard`, `selftest`; remote notifications | `core/commands/<name>.ts`, `core/domain/{opener,update,dashboard,selftest,remote-notify}.ts`, `core/job-patch.ts`, `core/remote-notify.ts`, `lib/job-hooks/remote-notify.ts` |
| Policy | `policy show\|check\|export\|verify` | `lib/{approval-rules,team-config,audit-chain}.ts`, `core/domain/policy.ts`, services `TeamPolicy`, `AuditExport`, `lib/job-hooks/approval-rules.ts` |
| Integrations | `agent-result`, `issue`, `open-pr`, `fix-ci`, `schedule` | `core/domain/{agent-result,github,schedule}.ts`, `core/services/GitHub.ts`, `core/commands/{agent-result,issue,fix-ci,open-pr,schedule}.ts` |

The parent commands (fanout, best-of, queue) store what chose each child's
model in `job.routing`, so routing never replaces a model the caller named.
`childFlags` (`lib/parallel.ts`) gives a child with its own model the routing
flags of a task with `--model`; `--dry-run` uses the same function, and shows
`route` and `escalation` for every child.

Every pack command prints its data with `--json`; code mode reaches it with
`command(name, args)`, and the task options are in `TaskOptions`. The MCP tools
take `topic`, `cheapFirst` (`task`) and `estimate` (`cost`); the other pack
commands stay CLI and code mode only, to keep the tool definitions small.

`agent-result [<job>]` prints the `AgentResult` Schema
(`core/domain/agent-result.ts`, key order in `AGENT_RESULT_KEYS`):
`schemaVersion` (1; new keys go at the end), `jobId` (the settled attempt),
`ok`, `status` (`completed`, `failed`, `cancelled`, `waiting`, `running`,
`unknown`), `exitCode` (as `result`; nothing is printed for 2), `title`,
`name`, `model`, `agent`, `tags`, `workspace`, `summary` (null while waiting),
`error`, `files`, `diffStat`, `costUSD`, `steps`, `tokens`, `elapsedMs`,
`verify` (`{ cmd, state, passed, attempts, retries }`), `worktree`
(`{ path, branch, base, state }`), `waiting` (inbox items) and `reportFile`.

Known limits:

- An estimate assumes the output tokens (`estimate.outputTokens`), because
  nobody knows them before the run; it uses the model routing picks. The budget
  watch uses the real spend.
- Queue batching shares one session between small queued tasks; it does not
  merge their prompts.
- The audit hash chain shows lines that were changed, removed or added by hand.
  Someone who can write the whole state folder can rebuild the log and its head
  file; a signed export kept on another machine is the proof against that. Lines
  from before 3.2 are not in the chain.

## Testing notes

- `src/lib/opencode-server.ts` reads `OPENCODE_COMPLETION_POLL_MS` and
  `OPENCODE_PROMPT_TIMEOUT_MS` when it loads. A test that runs `runTask` in
  process must set them before it imports the fixture or any lib module (see
  `tests/job-hooks.test.ts`); otherwise each poll waits 5 s.
- `cli(t, baseUrl)` runs the real dispatcher in a fresh data dir, with the
  extension folders loaded.
- Live smoke tests go only in throwaway folders, with tiny prompts:
  `sh plugins/opencode/scripts/run.sh task --cwd <scratch dir> "Reply with OK"`.
