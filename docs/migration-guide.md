# Migration guide: JavaScript to TypeScript and Effect

This guide is for the groups that move the rest of v3 to TypeScript and Effect
in parallel. [effect-architecture.md](effect-architecture.md) has the design
and the order; [build.md](build.md) has the toolchain, the lint rules and the
start-up baseline. Read both first.

## What the base gives you

### Two kinds of TypeScript

| Folder | What goes there | May import |
| --- | --- | --- |
| `plugins/opencode/src/lib/` | A migrated module that JavaScript still imports: plain functions, no Effect at run time | Node built-ins, `@opencode/client`, other `src/lib` modules, `scripts/lib/*.mjs`; `import type` from `src/core/domain` |
| `plugins/opencode/src/core/` | Effect code: domain Schemas, services, the subcommands ported to Effect | everything |

The JavaScript subcommands and the hooks load `src/lib`. If a `src/lib` module
imported `effect`, every one of them would load Effect: about 400 ms per
process from source, and a bigger bundle. `import type` is erased, so it is
free.

Migrated so far (`src/lib/`): `args`, `attachments`, `audit`, `auto-heal`, `change-output`,
`claude-session`, `cli`, `command-name`, `commands` (the subcommand registry),
`config`, `cost`, `cross-review`, `errors`, `extensions` (the pack list),
`file-lock`, `fs`, `git`, `git-state`, `hook-input`, `inbox`, `inbox-state`, `isolation`,
`job-control`, `job-filters`, `job-hooks`, `job-wait` (loads
`src/core/job-wait.ts` on its first wait), `jobs`, `json`, `limits`,
`local-day`, `model-routing`, `notify`, `opencode-server`, `orphan-launcher`, `parallel`,
`path-rules`, `plan-first`, `plugin-paths`, `process`, `progress`, `progress-text`,
`prompt-template`, `prune`, `queue`, `recipes`, `render`, `report-summary`, `review`,
`review-gate`, `rules-sync`, `run-signal`, `secret-scan`, `session-diff`, `session-events`,
`state`, `task-launch`, `task-options`, `task-runner` (loads
`src/core/task-runner.ts` on its first run), `tracked-jobs`, `usage`,
`verify`, `version-check`, `workspace`, `worktree`; the `claude-efficiency`,
`cost-limits`, `flows-parallel`, `flows-verify` (its verify loop loads `src/core/verify.ts` once
a task run has finished), `model-routing`, `review`, `interactive`, `runtime`,
`safety` and `ux` packs.

In the Effect core: the task runner (`src/core/task-runner.ts`), job cancel
(`src/core/job-cancel.ts`, with promise wrappers for JavaScript), job waits
(`src/core/job-wait.ts`: the poller, `runJobs` and `awaitJobReport` on
`Schedule`), the subcommands `setup`, `status`, `task`, `run`, `task-worker`,
`task-resume-candidate`, `cancel`, `cost` (server statistics in
`src/core/spend.ts`), `config`, `models`, `result`, `wait-and-result`,
`review`, `heal`, `doctor`, `prune`, `apply`, `discard` and `undo` (on
`src/core/isolation.ts`), `approve` (plan approval in `src/core/approval.ts`), `fanout`, `best-of` and
`queue` (their coordination in `src/core/parallel.ts`), `followup`,
`statusline`, `sync-rules`, `answer` (on the `Inbox` service), the stop gate's review run
(`src/core/stop-gate.ts`, loaded by the Stop hook only when a stop needs a
review), and the entry points `src/opencode-companion.ts`,
`src/session-lifecycle-hook.ts`, `src/stop-review-gate-hook.ts` and
`src/cross-review-hook.ts`. `src/core/legacy.ts` calls JavaScript that is
not migrated yet: `legacyPromise` passes the command's interruption on as a
run signal (`src/lib/run-signal.ts`), so a task run started deep inside
JavaScript (model routing, flows) is interrupted with its command.

### Domain types (`src/core/domain/`)

| File | Contents |
| --- | --- |
| `job.ts` | `JobRecord` (every v3 job field, unknown keys kept), `decodeWorkspaceState`, `decodeJobs`, `EnrichedJob`, `JobView` and `STATUS_SCHEMA_VERSION` (2), `toJobView`, `buildSnapshot`, `Activity`, `breadcrumbOf`, `FilesChanged`, `Routing`, `Escalation`, `JobRequest`, `PlanApproval`, `EditRules`, `JOB_FIELD_DEFAULTS`; re-exports the helpers of `src/lib/jobs.ts` |
| `config.ts` | `ConfigSettings` (every v3 setting), `Config` (merged, with defaults), `CONFIG_DEFAULTS`, `ROUTED_COMMANDS`, `GLOBAL_SCOPE`, `ModelChoice` |
| `options.ts` | `Flag`, `Value`, `List`, `FlagOrValue`, `defineOptions`, `OptionsOf` |
| `flags.ts` | The option spec (`<Name>Options`) and the decoded flags type (`<Name>Flags`) of every subcommand |
| `usage.ts` | `TokenTotals`, `TokenCounts` (either token shape), `Usage`, `emptyUsage` |
| `limits.ts` | `Limits`, `WatchdogKind`, `watchdogStopKind`, `DailyBudget` |
| `worktree.ts` | `WorktreeInfo`, `IsolationState`, `IsolationInfo`, `WorktreeDiff`, `ApplyResult`, `DiscardResult`, `ChangeSource` |
| `verify.ts` | `VerifyResult`, `VerifyRun` |
| `inbox.ts` | `WAITING_STATUS`, `FormItem`, `PermissionItem`, `InboxItem` |
| `progress.ts` | `JobProgress`, `BackgroundJob` |
| `audit.ts` | `AuditEntry` (what the companion writes), `AuditLine` (what readers decode leniently), `AuditFilter` |
| `parallel.ts` | `ParallelEntry`, `ParallelInfo`, `ParallelKind`, `ChildRequest`, `ChildSpec`, `ApplyOutcome`, `QueueItem`, `QueueFile` |
| `report.ts` | `ReportJob`, `ResultData`, `SectionText`, `ReportSection`, `REPORT_ORDER` |
| `hooks.ts` | `JOB_HOOK_EVENTS`, `JobContext`, `RunResult`, `JobHook`, `JobFinishedListener` |
| `models.ts` | `ModelEntry` (the fields of a listed model the companion uses), `ModelCost`, `ModelCatalog` |
| `review.ts` | `ReviewTarget`, `ReviewCacheParts`, `ReviewCacheEntry`, `ReviewRecord` (`job.review`), `AdversaryChoice`, `AdversarialResult`, `GateFingerprint`, `GateLast` (`state.gateLast`), `GateSkipDecision`, `GateModel`, `GateVerdict` (types only) |
| `decode.ts` | `asRecord`, `lenientDecoder` (decode known fields, drop the invalid ones, keep unknown keys), `optionalLenient` (an optional nested field that is dropped when it does not decode) |

Data from outside (state files, job files, HTTP, hook input, environment) is
decoded with these Schemas where it enters. Code past that point uses the types
and never `JSON.parse` results directly.

### Services (`src/core/services/`)

Each file has the tag, its interface and the live Layer. A command module
exports `layer`: the merge of the live Layers it uses, and nothing more, so its
chunk stays small.

| Service | Methods | Live Layer |
| --- | --- | --- |
| `CompanionConfig` | `claudeSessionId`, `setupRetry`, `pluginDataEnv`, `platform` | environment |
| `Process` | `which`, `run`, `isAlive`, `spawnOrphan`, `scoped` (a child whose process tree is killed when the scope closes early) | native on `src/lib/process.ts` |
| `Git` | `root`, `snapshot`, `diff`, `changes` (`Option.none()` outside a repository or on a git failure) | on `src/lib/git.ts` |
| `Workspace` | `resolve(cwd)` | on `Git` (`WorkspaceOnGit`) |
| `FileLock` | `lock(path)`, scoped; `LockTimeoutError` after 30 s | native, `Schedule` retries |
| `StateStore` | `load`, `listWorkspaces`, `workspacesWith`, `setReviewGate`, `stateRoot`, `jobLogPath`, `readLogTail`, `modify` | native; `modify` runs under `FileLock` with an atomic write (`StateStoreWithLock`) |
| `Settings` | `get`, `scope`, `set`, `model` | on `src/lib/config.ts` |
| `OpenCode` | `serverRunning`, `endpoint`, `serverVersion`, `providers`, `lastActivity`, `backgroundJobs`, `client`, `models`, `checkModel`, `serverUrl`, `createSession`, `prompt`, `command` (a server command such as `/review`; interruption interrupts the session) | promise client of `@opencode/client` |
| `JobHealer` | `heal(workspace, jobIds?)`, `healable(workspace, include)` (the stuck records), `healEach(workspace, jobs, { dryRun })` (per-job actions; loads the packs first) | wraps the v3 `healJobs`, `healableJobs`, `autoHealJobs` |
| `JobPruner` | `prune(workspace, retention)` (loads the packs first), `sweepSnapshots` | plans with `src/lib/prune.ts` and writes through `StateStore.modify` (time from `Clock`); `sweepSnapshots` of `isolation.mjs` |
| `Inbox` | `pending(directory, sessionId)` (the waiting items and `send`), `save` | on `OpenCode` and `StateStore` (`InboxWithDeps`) |
| `ReviewGate` | `resetBaseline` | on `src/lib/review-gate.ts` |
| `Worktree` | `acquire` (scoped: discard on failure, apply or keep on success), `diff`, `apply`, `discard`, `present`, `exists`, `patch`, `applyPatch`, `pin`, `unpin`, `ignored` | on `src/lib/worktree.ts` |
| `Notifier` | `notify` | `NotifierLive`, `NotifierSilent` |
| `AuditLog` | `recordJob`, `append`, `read` | native on `src/lib/audit.ts` |

Other helpers: `src/core/job-lookup.ts` (`locateJob`, `requireJob` on
`StateStore`), `src/core/time.ts` (`nowIso`, `startOfDay`, `millisSince`, all on
`Clock`), `src/core/fs.ts` (`writeJsonAtomic` with `Schedule` retries of
transient Windows errors), `src/core/errors.ts` (tagged errors with their exit
codes, `fromLegacy`, `messageOf`).

A service that wraps JavaScript is a stub with its final interface. The group
that owns the JavaScript module moves the body behind the same interface; the
commands that use the service do not change.

## Shim rule

When `scripts/lib/<name>.mjs` moves to `src/lib/<name>.ts`, the old file stays as
a one-line re-export, so every importer (and every other group's branch) keeps
working:

```js
// @ts-check
export { a, b } from "../../src/lib/<name>.ts";
```

- List the names; no `export *`. A name nobody imports any more is left out.
- A pack keeps its old path as a shim too (`import "../../../src/lib/job-hooks/<pack>.ts";`).
  `EXTENSIONS` lists only the `.ts` file, and `tests/extensions.test.ts` treats
  a `.mjs` pack with a `.ts` twin as its shim.
- A JSDoc type the JavaScript still needs comes through a typedef:
  `/** @typedef {import("../../src/lib/<name>.ts").C} C */`.
- An entry point keeps its path too: `scripts/lib/orphan-launcher.mjs` is
  `import "../../src/lib/orphan-launcher.ts";`.
- New code imports `src/` directly, with the `.ts` extension. A shim is deleted
  when nothing imports it.

## Checklist for one module

- [ ] Pick the target: `src/lib/<name>.ts` if JavaScript still imports it and it
      needs no Effect; else `src/core/` (a service body, or a command).
- [ ] Move the code, type it, and leave the shim.
- [ ] Use the domain types. A type that more than one group needs goes into
      `src/core/domain/`; a helper that exists twice goes into one module.
- [ ] No `any`: not explicit, not implicit, not as a cast, not in JSDoc. Narrow
      `unknown` with `isRecord` (`src/lib/json.ts`) or decode with Schema.
- [ ] Erasable syntax only: no `enum`, `namespace`, parameter properties.
- [ ] In `src/core`: time through `Clock`, waits through `Effect.sleep` or
      `Schedule`, resources through `acquireRelease`, watchdogs as fibers that
      interrupt the run, bounded `concurrency` on every `forEach`.
- [ ] CLI output, flags, exit codes and files on disk stay the same. Change
      them only when a test proves a bug, and say so in the commit.
- [ ] Convert the tests of the module (below).
- [ ] `npm run check` and `npm run test:bun` pass.
- [ ] `npm run bench -- 15 --baseline feat/v3-ts`: each `dist` median within
      20 ms of the baseline in [build.md](build.md#baseline-featv3-ts).
- [ ] A live smoke in a throwaway repository for a subcommand you touched.

### Porting a subcommand to the Effect core

1. Write `src/core/commands/<name>.ts`: `export const <name> = (argv) =>
   Effect.gen(...)` returning an exit code, and `export const layer =
   Layer.mergeAll(...)` with the live Layers it uses.
2. Parse with `commandInput(argv, <Name>Options)` from `src/core/cli.ts`.
3. Add it to `COMMANDS` in `src/core/main.ts` (one entry) and replace its line in
   `src/lib/commands.ts` with `core("<name>")`. Core commands skip the
   extension packs; a command that needs report sections, job hooks or pack
   options loads them itself (`loadPacks`, and `extendedCommandInput` for the
   pack options and validators, in `src/core/legacy.ts`).
4. Make `scripts/commands/<name>.mjs` a shim (`export const { run } =
   core("<name>")`) while JavaScript imports it, else delete it.
5. Unit tests in `tests/core/<name>.test.ts` with the fakes; the process tests
   in `tests/*.test.mjs` keep passing unchanged.

## Test conversion rule

The tests of a migrated module become TypeScript.

- Rename `tests/<name>.test.mjs` to `tests/<name>.test.ts` with `git mv`, and
  import the module from `src/` (`../plugins/opencode/src/lib/<name>.ts`).
- Same assertions, same test names. A test that changes meaning needs a reason
  in the commit.
- It must run under `node --experimental-strip-types --test` and under
  `bun test`: use `node:test` and `node:assert/strict`, no runner-specific API.
- Typed helpers are in `tests/support.ts`: `usageError(pattern)` for
  `assert.throws`, `storedJobs(workspace)`, `useDataDir(t, dir)`, `field`,
  `jsonField`, `records`, `callWhere`. `JSON.parse` returns `any`, so parse
  output with `jsonField` or narrow it.
- The fake OpenCode server (`tests/v2-fixture.mjs`) is typed by
  `tests/v2-fixture.d.mts`: `serveV2`, `cli`, `runStopHook`. Add an option
  there when you add one to the fixture.
- Effect code is tested with test Layers (`tests/core/fakes.ts`: `makeWorld`
  records what the services were asked, `run` captures the console under
  `TestClock`). Move time with `TestClock.adjust`, never with real sleeps.
- `tests/helpers.mjs` (`createTmpDir`, `createGitRepo`, `entryPoint`) stays
  JavaScript and is typed by its JSDoc.

## Working in parallel

Shared files are edited by more than one group. Keep those edits small, so
merges stay trivial:

| File | Rule |
| --- | --- |
| `src/core/domain/*.ts` | Add fields and types; do not rename or remove one another group uses |
| `src/core/main.ts`, `src/lib/commands.ts` | One line per command |
| `tests/core/fakes.ts` | Add a `World` option and a `Recorder` list per new service method |
| `tests/support.ts`, `tests/v2-fixture.d.mts` | Add helpers; do not change existing signatures |
| `src/core/layers.ts` | One import and one name per new service |

A suggested split by v3 area (each group owns the JavaScript modules, the
commands and the tests of its area):

| Area | Modules |
| --- | --- |
| Job control | `job-control`, `job-cancel`, `job-wait`, `tracked-jobs`, `auto-heal`, commands `result`, `cancel`, `heal`, `wait-and-result`, `task-resume-candidate` |
| Task runtime | `task-launch`, `task-runner`, `progress`, `session-events`, `session-diff`, `change-output`, commands `task`, `task-worker`, `run` |
| Review and gate | `review`, `review-gate`, `cross-review`, hooks `stop-review-gate-hook`, `cross-review-hook` |
| Interactive | `inbox`, `inbox-state`, `job-hooks/interactive`, command `answer` |
| Safety | `path-rules`, `secret-scan`, `isolation`, `worktree`, `git`, `git-state`, commands `apply`, `discard`, `undo` |
| Cost and limits | `usage`, `cost`, `limits`, `audit`, command `cost` |
| Verify and plan | `verify`, `plan-first`, command `approve` |
| Parallel flows | `parallel`, `queue`, commands `best-of`, `fanout`, `queue` |
| Models and recipes | `model-routing`, `recipes`, `version-check`, commands `models`, `config`, `doctor` |
| UX | `notify`, `attachments`, `rules-sync`, `prune`, `report-summary`, commands `followup`, `statusline`, `sync-rules`, `prune`, hook `session-lifecycle-hook` |

The report sections and job hooks in `scripts/lib/report-sections/` and
`scripts/lib/job-hooks/` belong to the area of the same name. A migrated pack
goes to `src/lib/report-sections/<pack>.ts` or `src/lib/job-hooks/<pack>.ts`
and registers in the same registries (`src/lib/render.ts`,
`src/lib/job-hooks.ts`) as the JavaScript packs. A new pack file, JavaScript or
TypeScript, needs a line in `EXTENSIONS` (`src/lib/extensions.ts`);
`tests/extensions.test.ts` checks the list against the four folders.
