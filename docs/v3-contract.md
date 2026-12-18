# v3 contract

This file is the shared contract for the v3 feature packs. Every pack builds on
the modules below. Follow the names exactly, so the pack branches merge with few
conflicts. All paths are relative to `plugins/opencode/`.

## Rules for packs

- Put new code in new files. Edit a shared file only where this contract says
  so, and keep the edit small.
- Plain JavaScript ESM (`.mjs`), Node 22+ or Bun 1.4+. No new runtime
  dependencies unless they are truly needed.
- Reuse the lib helpers. When two places need the same logic, put it in a lib
  module.
- Do not rewrite the base report renderer, the dispatcher or the task runner.
  Use report sections, job hooks and `extendOptions` instead.
- Keep the docs in sync: `commands/*.md`, `skills/*/SKILL.md`
  (`opencode-runtime`, `opencode-result-handling`, `opencode-forwarding`),
  `agents/*.md` and `README.md`.
- Tests: `node --test tests/*.test.mjs` from the repository root. Use
  `tests/v2-fixture.mjs` (`serveV2`, `cli`) and `tests/helpers.mjs`.

## Code layout

```
scripts/
  opencode-companion.mjs     thin dispatcher (do not edit)
  commands/
    index.mjs                registry: one line per subcommand
    <name>.mjs               one subcommand: export schema, export run(argv)
  lib/
    args.mjs                 parseArgs, readPrompt, extendOptions, commandSchema
    cli.mjs                  commandContext, connectChecked, printJobReport, requireJob, commandName
    config.mjs               settings: getConfig, setConfigValue, configuredModel
    usage.mjs                usageForSession, sumUsage
    worktree.mjs             createJobWorktree, diffJobWorktree, applyJobWorktree, discardJobWorktree
    render.mjs               registerReportSection, renderResult, renderStatus
    job-hooks.mjs            registerJobHook, createJobContext, runJobHooks
    task-runner.mjs          runTask (calls the job hooks)
    tracked-jobs.mjs         createJobRecord, runTrackedJob, recordOutcome
    job-control.mjs          findJob, locateJob, enrichJob, toJobView, ...
    auto-heal.mjs            healJobs, autoHealJobs, healableJobs, ...
    state.mjs                loadState, updateState, upsertJob, JOB_FIELD_DEFAULTS, ...
    report-sections/<pack>.mjs   pack report sections (listed in EXTENSIONS)
    job-hooks/<pack>.mjs         pack job hooks and option extensions (listed in EXTENSIONS)
```

Many `lib/*.mjs` files are now one-line re-exports of TypeScript modules in
`src/lib/`; import them as before. `setup` and `status` run in the Effect core
(`src/core/commands/`). See [migration-guide.md](migration-guide.md).

### A subcommand

```js
// scripts/commands/cost.mjs
import { commandContext } from "../lib/cli.mjs";

export const schema = {
  valueOptions: ["limit"],
  booleanOptions: ["json", "all"],
  listOptions: [],
};

export async function run(argv) {
  const { options, positional, workspace } = await commandContext(argv, schema);
  // ...
  return 0; // or undefined for 0; use EXIT from lib/errors.mjs
}
```

Add one line to `src/lib/commands.ts`, in alphabetical order inside the
`// v3 commands (alphabetical)` block. The registry loads a module only when its
subcommand runs:

```js
  cost: () => import("../../scripts/commands/cost.mjs"),
```

- `--cwd` / `--workspace` work on every subcommand; `commandContext` resolves
  the workspace (the git root).
- Throw `usageError(message)` (exit 3) or `new CompanionError(message, EXIT.X)`
  from `lib/errors.mjs`. The dispatcher prints one line:
  `opencode-companion <name>: <message>`.
- `commandName()` (lib/cli.mjs) returns the running subcommand's name.
- `printJobReport(workspace, jobId)` prints the standard report and returns
  the exit code (0 completed, 5 waiting for input, 1 failed or cancelled).
- `schema.listOptions` are repeatable: `--file a --file b` gives
  `options.file = ["a", "b"]`. `schema.validators` is an optional list of
  `(options, positional, workspace) => void` functions that may throw
  `usageError`. They run after the workspace is resolved and may fill in
  options (for example defaults from a recipe).

### Extension folders

Before a JavaScript subcommand runs, the dispatcher imports the pack files
listed in `EXTENSIONS` (`src/lib/extensions.ts`): those in
`lib/report-sections/` and then those in `lib/job-hooks/`, in file-name order;
a pack migrated to TypeScript (`src/lib/report-sections/<pack>.ts`,
`src/lib/job-hooks/<pack>.ts`) is listed and loaded the same way.
The bundle needs static imports, so a new pack file gets a line there;
`tests/extensions.test.ts` checks the list against the folders. A pack
registers its sections, hooks and extra flags there, so it does not edit the
renderer or the task runner. Name the file after the pack, for example
`lib/job-hooks/budget.mjs`. Do not import `commands/index.mjs` or
`src/lib/commands.ts` from these files.

### Flags on an existing subcommand

`extendOptions(command, { valueOptions, booleanOptions, listOptions, validate })`
from `lib/args.mjs` adds flags to a subcommand without editing its schema.
`validate(options, positional, workspace)` runs after parsing and workspace
resolution; throw `usageError` to reject.

```js
// lib/job-hooks/budget.mjs
import { extendOptions } from "../args.mjs";
import { usageError } from "../errors.mjs";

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
`spawnOrphan` (`lib/process.mjs`): a short-lived launcher starts it detached and
exits, so killing the caller's process tree does not stop the job.
`commandContext(argv, schema, command)` takes the subcommand whose extensions
apply.

## lib/config.mjs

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

`lib/model-routing.mjs` (`src/lib/model-routing.ts`) builds on it:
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

JavaScript imports them through the shims `scripts/lib/audit.mjs`
(`appendAudit`, `readAudit`, `recordAudit`, `startOfDay`) and
`scripts/lib/cost.mjs` (`sessionUsage`).

- `recordAudit(workspace, jobId)` appends a finished job to
  `<state root>/audit.jsonl` once (the job gets `auditedAt`); it never throws.
  `runTrackedJob`, `cancel` and auto-heal call it. `appendAudit(workspace,
  record)` appends a job-shaped record with no job (the stop review gate, type
  `gate`).
- `recordOutcome(workspace, jobId, { client, sessionId, response?, before,
  request, directory?, sinceMs? })` (lib/tracked-jobs.mjs) stores model, agent,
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
- `lib/session-diff.mjs`: `jobChanges({ directory, before, client, sessionId,
  sinceMs, messages? })` returns `{ files, stat, lines, source }` (`source` is `git`,
  `session` or `tools`); `job.filesChanged` has this shape.
- `src/lib/limits.ts` (shim `scripts/lib/limits.mjs` exports `dailyBudget`):
  `parseDuration`, `resolveLimits(flags, config)`, `limitBreaches`,
  `dailyBudget(workspace)` (`{ dailyUSD, spentUSD, reason }`; task, review and
  the stop gate check it). Measure changes with `jobChanges` directly.
  Watchdog stop reasons start with `budget:`, `size:` or `timeout:`
  (`watchdogStopKind` and `statusLabel` in lib/job-control.mjs); limits passed
  after the last check are saved as `job.limitWarnings`. `limits.timeoutMs` and
  `--timeout` are at most `MAX_TIMEOUT_MS` (24 days, lib/config.mjs).

## Usage (src/lib/usage.ts, shim scripts/lib/usage.mjs)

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

## lib/worktree.mjs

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
`job.isolation = { state: "pending"|"applied"|"discarded"|"undone", files, stat, tree, patchFile, at }`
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
`retainJobsWhen(predicate)` (lib/state.mjs) keeps jobs with a pending worktree
out of pruning, and `pinnedJobIds` also keeps the jobs they descend from (a
fanout or best-of parent). `requireFinishedJob` refuses `apply`, `discard` and
`undo` while another active job shares the worktree. `applyPatch(repo, change,
{ eolSource })` keeps LF line ends that `core.autocrlf` would turn into CRLF.

`runTask` runs OpenCode in `job.worktree.path` when the job record has a
`worktree`, so `--isolate` only needs to create the worktree and save it on the
job before the run starts. A request with `worktreeBefore` counts changed files
from that snapshot instead of taking a new one (an `--escalate` retry counts
from its first attempt).

## lib/render.mjs: report sections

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
report (`--summary` or `reportMode: "summary"`, `lib/report-summary.mjs`) prints
the `header` section with a `Full Report` line, then the `summary` of each
section that has one, then an excerpt of the `output` section; `render` is not
used there. The summary shows no job field by itself: a pack that adds a field
(usage, stop reason, verify, worktree, title) gives its section a `summary`,
usually one `- **Name**: value` line. The full report is written to
`jobReportPath(workspace, jobId)` (`lib/state.mjs`, next to `jobLogPath` and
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

## lib/job-hooks.mjs: task lifecycle hooks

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

`ctx`:

| field | meaning |
| --- | --- |
| `job` | the job record when the run started (`ctx.update` keeps it current) |
| `workspace` | the workspace that owns the job state |
| `directory` | where OpenCode works: `job.worktree.path`, or the workspace |
| `client` | the connected client from `lib/opencode-server.mjs` |
| `sessionId` | the OpenCode session |
| `options` | the task request: `taskText`, `agentName`, `isWrite`, `model`, `resumeSessionId`, `flags` |
| `prompt` | the text that will be sent |
| `files` | absolute paths attached to the prompt (`--file`); `onBeforePrompt` may add to it |
| `promptOptions` | extra `client.sendPrompt` options that `onBeforePrompt` may set: `allowQuestion` (allow the question tool), `relayInput` (wait on a permission request instead of failing) |
| `signal` | an `AbortSignal`, aborted by `abort` |
| `stopReason` | set by `abort` |
| `abort(reason)` | stops the run: saves `job.stopReason`, interrupts the session, and the job fails with `reason` as its error. The first reason wins. |
| `update(fields)` | saves fields on the job record |
| `log(message)` | appends to the job log |
| `timeoutMs` | unset; a hook may set it in `onBeforePrompt` to replace the session completion timeout (`OPENCODE_PROMPT_TIMEOUT_MS`) |

A hook that throws fails the job with that error. Hooks for side effects that
must never fail a job (notify, audit) must catch their own errors.

`onJobFinished(listener)` in `lib/tracked-jobs.mjs` calls `listener(job,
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

- `lib/task-launch.mjs`: `launchTask(workspace, job, { background, wait })`
  starts a recorded task (foreground escalation chain, detached worker, or
  worker plus a blocking wait); `startTaskWorker(workspace, jobId)` starts the
  detached `task-worker` of a task job; `spawnJobProcess(workspace, jobId,
  subcommand)` runs `<subcommand> --job-id <id> --cwd <workspace>` outside the
  caller's process tree, marks the job queued and resolves to its pid.
- `lib/job-wait.mjs`: `jobPoller(workspace)` reads a job and reconciles a dead
  worker (heals a finished session; fails a job whose worker died before it had
  a session); `runJobs(workspace, ids, { start, concurrency, onSettled, shouldStop })`
  starts pending jobs (`start` may be async) and waits for all of them, without
  letting a slow `onSettled` hold up the others; `awaitJobReport(workspace, id,
  { startedAt, deadline })` waits for a job (following escalation retries) and
  prints its report or a "still running" JSON line (exit 2), as
  `wait-and-result` and `run` do; `parseMaxWait(value, fallback, limit?)`.
- `lib/verify.mjs`: `runVerifyCommand(cmd, { cwd, signal, timeoutMs })` runs a
  command line through `sh -c` and kills its whole process tree on timeout;
  fanout and best-of use it for `--setup`.
- `lib/job-cancel.mjs`: `cancelJob(workspace, job, reason?)` marks the job
  cancelled, interrupts the session, records its usage, end snapshot and audit
  line, stops the worker's process tree, follows a late escalation retry and
  cancels the active jobs whose `parentJobId` is this job, recursively; `cancelChildJobs(workspace, parentId)` cancels only
  the children (for a parent that already stopped).
- `lib/job-control.mjs`: `activeChildJobs(workspace, parentId)`;
  `latestTaskSession` (used by `--resume-last`) skips jobs a fanout, best-of or
  queue parent started (`isFlowChild`), also their retries; follow-ups and
  resumed tasks count.
- `lib/job-wait.mjs` `runJobs` settles an `--escalate` child when the last
  attempt of its chain does, and parent entries follow that attempt.
- `cancel` stops a worker only when its pid still runs `opencode-companion.mjs`
  (`isScriptProcess` in lib/process.mjs).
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
(`JOB_FIELD_DEFAULTS` in `lib/state.mjs`). Readers must accept `null`, and older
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
| `routing` | `{ profile, source, from?, root?, escalation?, chain? }` or absent; `chain: { attempts, usage }` on the last attempt of an escalated task | `lib/model-routing.mjs` (task, review, `--escalate`) |

A job paused on such an item has status `waiting-input` (an active status);
`result`, `wait-and-result` and `printJobReport` exit with `EXIT.WAITING` (5)
for it. Only detached task runs without `--unattended` relay input
(`src/lib/job-hooks/interactive.ts`). `saveInbox` (`src/lib/inbox-state.ts`)
and `Inbox.save` (`src/core/services/Inbox.ts`) check and write the inbox
under the state lock and keeps the last answered item IDs in
`answeredInput`, so a stale poll cannot bring an answered item back. `cancel`
and the end of a run clear `inbox`.

`status --json` (`toJobView`) has a fixed key list that a test checks. Adding a
key there is a schema change: bump `STATUS_SCHEMA_VERSION` in
`src/core/domain/job.ts` and update `skills/opencode-result-handling/SKILL.md`.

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

`--model` also accepts a profile name (`configuredModel` resolves it).

Subcommands (exact names): `cost`, `prune`, `apply`, `discard`, `undo`,
`approve`, `followup`, `models`, `config` (exists; extend it), `statusline`,
`answer`, `sync-rules`, `fanout`, `best-of`, `queue`, `run` (task plus wait,
blocking).

Slash commands (`commands/*.md`): `cost`, `undo`, `followup`, `models`,
`config`, `answer`, `ship-task`, `fanout`, plus updates to the existing ones.

## Testing notes

- `lib/opencode-server.mjs` reads `OPENCODE_COMPLETION_POLL_MS` and
  `OPENCODE_PROMPT_TIMEOUT_MS` when it loads. A test that runs `runTask` in
  process must set them before it imports the fixture or any lib module (see
  `tests/job-hooks.test.mjs`); otherwise each poll waits 5 s.
- `cli(t, baseUrl)` runs the real dispatcher in a fresh data dir, with the
  extension folders loaded.
- Live smoke tests go only in throwaway folders, with tiny prompts:
  `sh plugins/opencode/scripts/run.sh task --cwd <scratch dir> "Reply with OK"`.
