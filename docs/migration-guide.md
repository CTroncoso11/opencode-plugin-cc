# Code guide: TypeScript and Effect

The companion is TypeScript. [effect-architecture.md](effect-architecture.md)
has the design; [build.md](build.md) has the toolchain, the lint rules and the
start-up baseline. This guide says where code goes and how to change it.

## Layout

| Folder | What goes there | May import |
| --- | --- | --- |
| `plugins/opencode/src/` | The entry points: `opencode-companion.ts`, `session-lifecycle-hook.ts`, `stop-review-gate-hook.ts`, `cross-review-hook.ts` | `src/lib`; `src/core` only through a lazy `import()` |
| `plugins/opencode/src/lib/` | Promise-based modules: plain functions, no Effect at run time; the extension packs in `job-hooks/` and `report-sections/` | Node built-ins, `@opencode/client`, other `src/lib` modules; `import type` from `src/core/domain` |
| `plugins/opencode/src/core/` | Effect code: domain Schemas, services, the subcommands | everything |
| `plugins/opencode/scripts/run.sh` | The launcher: runs `dist/<entry>.mjs`, or `src/<entry>.ts` when there is no bundle | - |

The hooks and the start of every subcommand load `src/lib`. If a `src/lib`
module imported `effect`, every one of them would load Effect: about 400 ms per
process from source, and a bigger bundle. `import type` is erased, so it is
free.

`src/lib/commands.ts` lists the subcommand names (`COMMANDS`) and runs one
(`runCommand`): it loads `src/core/main.ts` lazily, so `--help` and a bad name
cost no Effect. `src/core/main.ts` maps each name to its module in
`src/core/commands/` (`CORE_COMMANDS`).

`src/core/legacy.ts` calls the promise-based modules from Effect:
`legacyPromise` passes the command's interruption on as a run signal
(`src/lib/run-signal.ts`), so a task run started deep inside `src/lib`
(model routing, the verify loop) is interrupted with its command. The other
direction (`src/lib` code that needs a core program, such as the task runner
or a job wait) loads the core module on first use and runs it with
`legacyErrorOf` from `src/core/errors.ts`.

### Domain types (`src/core/domain/`)

| File | Contents |
| --- | --- |
| `job-view.ts` | `JobViewSchema` (the `status --json` job shape, one source of truth), `JobView`, `JOB_VIEW_KEYS`, `STATUS_SCHEMA_VERSION` (3), `toJobView`, `queueStateOf`, `QueueState`, `VerifyView`, `BudgetView` |
| `job.ts` | `JobRecord` (every v3 job field, unknown keys kept), `decodeWorkspaceState`, `decodeJobs`, `EnrichedJob`, `buildSnapshot`, `Activity`, `breadcrumbOf`, `FilesChanged`, `Routing`, `Escalation`, `JobRequest`, `PlanApproval`, `EditRules`, `JOB_FIELD_DEFAULTS`; re-exports the helpers of `src/lib/jobs.ts` |
| `config.ts` | `ConfigSettings` (every v3 setting), `Config` (merged, with defaults), `CONFIG_DEFAULTS`, `ROUTED_COMMANDS`, `GLOBAL_SCOPE`, `ModelChoice` |
| `options.ts` | `Flag`, `Value`, `List`, `FlagOrValue`, `defineOptions`, `OptionsOf` |
| `flags.ts` | The option spec (`<Name>Options`) of every subcommand, and the decoded flags type (`<Name>Flags`) of those that pass their flags on |
| `usage.ts` | `TokenTotals`, `TokenCounts` (either token shape), `Usage`, `emptyUsage`, `usageOrNull` |
| `limits.ts` | `Limits`, `WatchdogKind`, `watchdogStopKind`, `DailyBudget` |
| `worktree.ts` | `WorktreeInfo`, `IsolationState`, `IsolationInfo`, `ApplyResult`, `DiscardResult`, `ChangeSource`, `SnapshotDiff`, `SnapshotPatch`, `JobWorktreeDiff`, `PatchChange`, `ApplyPatchOptions`, `UndoResult`, `UndoneInfo` |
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
| `Process` | `which`, `run`, `isAlive`, `runsScript`, `killTree`, `spawnOrphan`, `scoped` (a child whose process tree is killed when the scope closes early) | native on `src/lib/process.ts` |
| `Git` | `root`, `snapshot`, `diff`, `changes` (`Option.none()` outside a repository or on a git failure) | on `src/lib/git.ts` |
| `Workspace` | `resolve(cwd)` | on `Git` (`WorkspaceOnGit`) |
| `FileLock` | `lock(path)`, scoped; `LockTimeoutError` after 30 s | native, `Schedule` retries |
| `StateStore` | `load`, `findJob`, `read`, `listWorkspaces`, `workspacesWith`, `setReviewGate`, `stateRoot`, `jobLogPath`, `readLogTail`, `modify`, `upsertJob` | native; `modify` runs under `FileLock` with an atomic write (`StateStoreWithLock`) |
| `Settings` | `get`, `scope`, `set`, `model` | on `src/lib/config.ts` |
| `OpenCode` | `serverRunning`, `endpoint`, `serverVersion`, `providers`, `lastActivity`, `backgroundJobs`, `client`, `models`, `checkModel`, `serverUrl`, `createSession`, `prompt`, `command` (a server command such as `/review`; interruption interrupts the session) | promise client of `@opencode/client` |
| `JobHealer` | `heal(workspace, jobIds?)`, `healable(workspace, include)` (the stuck records), `healEach(workspace, jobs, { dryRun })` (per-job actions; loads the packs first) | on `src/lib/auto-heal.ts` |
| `JobPruner` | `prune(workspace, request)` (loads the packs first), `sweepSnapshots` | plans with `src/lib/prune.ts` and writes through `StateStore.modify` (time from `Clock`) |
| `Inbox` | `pending(directory, sessionId)` (the waiting items and `send`), `save` | on `OpenCode` and `StateStore` (`InboxWithDeps`) |
| `ReviewGate` | `resetBaseline` | on `src/lib/review-gate.ts` |
| `Worktree` | `acquire` (scoped: discard on failure, apply or keep on success), `diff`, `apply`, `discard`, `present`, `exists`, `patch`, `applyPatch`, `pin`, `unpin`, `ignored` | on `src/lib/worktree.ts` |
| `AuditLog` | `recordJob`, `append`, `read` | native on `src/lib/audit.ts` |

Other helpers:

- `src/core/job-lookup.ts`: `locateJob`, `requireJob` on `StateStore`.
- `src/core/job-wait.ts`: the job poller, `runJobs` (bounded children on a `FiberSet`) and `awaitJobReport`, on `Schedule`.
- `src/core/job-cancel.ts`: `cancel`, `cancelChildren`.
- `src/core/time.ts`: `nowIso`, `startOfDay`, both on `Clock`.
- `src/core/fs.ts`: `writeJsonAtomic`, with `Schedule` retries of transient Windows errors.
- `src/core/promise.ts`: `settledPromise`, a promise that interruption aborts and waits for.
- `src/core/errors.ts`: the tagged errors with their exit codes, `commandFailed`, `stateError`, `gitError` (a failure from a cause), `attempt` and `attemptPromise` (a throw becomes `CommandFailedError`), `defectsAsFailures`, `fromLegacy`, `legacyErrorOf`, `messageOf`.

## Checklist for one change

- [ ] Pick the place: `src/lib/` if the hooks or the subcommand start need it
      and it needs no Effect; else `src/core/` (a service body, or a command).
- [ ] Use the domain types. A type that more than one module needs goes into
      `src/core/domain/`; a helper that exists twice goes into one module.
- [ ] No `any`: not explicit, not implicit, not as a cast. Narrow `unknown`
      with `isRecord` (`src/lib/json.ts`) or decode with Schema.
- [ ] Erasable syntax only: no `enum`, `namespace`, parameter properties.
- [ ] In `src/core`: time through `Clock`, waits through `Effect.sleep` or
      `Schedule`, resources through `acquireRelease`, watchdogs as fibers that
      interrupt the run, bounded `concurrency` on every `forEach`.
- [ ] CLI output, flags, exit codes and files on disk stay the same. Change
      them only when a test proves a bug, and say so in the commit.
- [ ] Tests (below).
- [ ] `npm run check` and `npm run test:bun` pass.
- [ ] `npm run bench -- 15 --baseline <ref>`: each `dist` median within
      20 ms of the baseline in [build.md](build.md#baseline-featv3-ts).
- [ ] A live smoke in a throwaway repository for a subcommand you touched.

### Adding a subcommand

1. Write `src/core/commands/<name>.ts`: `export const <name> = (argv) =>
   Effect.gen(...)` returning an exit code, and `export const layer =
   Layer.mergeAll(...)` with the live Layers it uses.
2. Parse with `commandInput(argv, <Name>Options)` from `src/core/cli.ts`; add
   the spec to `src/core/domain/flags.ts`.
3. Add it to `CORE_COMMANDS` in `src/core/main.ts` and its name to `COMMANDS`
   in `src/lib/commands.ts`, in usage order. Commands skip the extension packs;
   a command that needs report sections, job hooks or pack options loads them
   itself (`loadPacks`, and `extendedCommandInput` for the pack options and
   validators, in `src/core/legacy.ts`).
4. Unit tests in `tests/core/<name>.test.ts` with the fakes, and a process test
   through the CLI.

### Adding an extension pack

A pack goes to `src/lib/report-sections/<pack>.ts` or
`src/lib/job-hooks/<pack>.ts`, registers itself in `src/lib/render.ts` or
`src/lib/job-hooks.ts`, and needs a line in `EXTENSIONS`
(`src/lib/extensions.ts`). `tests/extensions.test.ts` checks the list against
the two folders.

## Tests

- Tests are TypeScript (`tests/*.test.ts`, `tests/core/*.test.ts`) and import
  the modules from `src/` (`../plugins/opencode/src/lib/<name>.ts`).
- They run under `node --experimental-strip-types --test` and under
  `bun test`: use `node:test` and `node:assert/strict`, no runner-specific API.
- Typed helpers are in `tests/support.ts`: `usageError(pattern)` for
  `assert.throws`, `storedJobs(workspace)`, `useDataDir(t, dir)`, `field`,
  `jsonField`, `records`, `callWhere`, `keysOf`. `JSON.parse` returns `any`, so
  parse output with `jsonField` or narrow it.
- The fake OpenCode server (`tests/v2-fixture.mjs`) is typed by
  `tests/v2-fixture.d.mts`: `serveV2`, `cli`, `runStopHook`. Add an option
  there when you add one to the fixture.
- Effect code is tested with test Layers (`tests/core/fakes.ts`: `makeWorld`
  records what the services were asked, `run` captures the console under
  `TestClock`). Move time with `TestClock.adjust`, never with real sleeps.
- `tests/helpers.mjs` (`createTmpDir`, `createGitRepo`, `entryPoint`) and the
  fixture stay JavaScript and are typed by their JSDoc and declarations. The
  tooling tests (`agents`, `ci`, `install`, `release-tooling`) are JavaScript
  too: they check files, not companion modules.
