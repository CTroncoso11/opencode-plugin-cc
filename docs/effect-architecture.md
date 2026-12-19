# Effect architecture

The companion is TypeScript on [Effect](https://effect.website) 4.1.0, the
version `@opencode/client` already depends on. Everything that waits, retries,
locks, can be cancelled, starts a process or holds a resource is an Effect
program in `plugins/opencode/src/core/`. `plugins/opencode/src/lib/` keeps pure
functions and short synchronous helpers, and the few promise functions listed
under "Code without Effect, on purpose". The start of every subcommand
loads no Effect until the subcommand runs. This document is the design.

Read [build.md](build.md) first: it explains the bundles, the strict
TypeScript settings and the lint rules this design relies on.

## Goals

- **Typed failures.** Every expected failure is a tagged error, and its tag
  decides the exit code. No `throw` in TypeScript code, no `any`.
- **Resources that clean up.** Sessions, worktrees and locks are acquired in a
  `Scope`; a budget watchdog, a timeout or Ctrl-C interrupts the program, and
  the finalizers run (abort the session, discard the worktree, drop the lock).
- **Testable without OpenCode.** Every side effect is behind a service. Unit
  tests swap in test Layers and drive time with `TestClock`.
- **Fast cold starts.** Every companion call is a new process. Effect is
  bundled, tree-shaken and loaded only by the subcommands that use it.
- **One interface per side effect.** A service interface says what the
  commands need; its live Layer may wrap a plain module of `src/lib` that the
  hooks share. Command code does not depend on how it is done.

## Layout

```
plugins/opencode/src/
  opencode-companion.ts, *-hook.ts   entry points; bundled into dist/<name>.mjs
  api.ts, script-runner.ts           code mode: the promise-based API and the script runner
plugins/opencode/src/lib/
  *.ts                 pure functions, types and short synchronous helpers, no Effect; shared by the hooks and the core
  commands.ts          subcommand names; runCommand loads core/main.ts lazily
  errors.ts            exit codes and CompanionError
  jobs.ts              pure job helpers (match, sort, enrich, phase, duration, title, watchdog kind)
  job-hooks/, report-sections/   the extension packs, listed in extensions.ts
plugins/opencode/src/core/
  main.ts              CORE_COMMANDS and runCoreCommand(name, argv)
  api.ts               the code mode API (src/api.ts) on the commands' data programs
  runtime.ts           runs a program: Layers, logging, signals, exit code
  errors.ts            tagged errors, exit code mapping, fromLegacy, outcomeOf, attempt
  legacy.ts            calls into src/lib: legacy, legacyPromise, loadPacks, extendedCommandInput
  promise.ts           toPromise and settledPromise: the bridge between a program and a promise
  cli.ts               commandInput(): parse argv with a spec from domain/flags.ts, resolve workspace
  task-runner.ts       one task run: trackedJob, prompt, hooks, watchdogs
  budget-watch.ts      daily and per-job budget enforced during a run (review and task)
  job-wait.ts          job poller, runJobs, awaitJobReport
  task-launch.ts       start a task job: in the foreground, or in a detached worker with an optional wait
  model-routing.ts     runRoutedTask and escalateJob: retry a failed run with the next profile
  tracked-jobs.ts      trackedJob lifecycle, recordOutcome, announceFinished and announceWaiting
  task-isolation.ts    --isolate: worktree per task, the after-state of every run, undo snapshots
  git.ts, review-target.ts, job-changes.ts   read-only git programs, the review target, what a job changed
  verify.ts, plan-first.ts, auto-heal.ts     the verify loop, plan approval, session healing
  parallel.ts          fanout, best-of and queue coordination
  time.ts, fs.ts       Clock-based time helpers; atomic JSON writes with Schedule retries
  domain/*.ts          Schemas and types shared by every module (see migration-guide.md)
  opencode/            the OpenCode V2 programs: api.ts (the client calls), client.ts, discovery.ts, models.ts,
                       usage.ts, progress.ts, inbox.ts, session-wait.ts; bridge.ts runs them for createClient
  job-hooks/, costs/   the programs behind the job hooks of the packs and the `costs` subcommands
  services/*.ts        one Context service per file: tag, interface, live Layer
  commands/*.ts        one Effect program per subcommand plus its `layer`
tests/core/
  fakes.ts             in-memory test Layers, TestConsole + TestClock runner
  *.test.ts            unit tests (node:test, also run by bun test)
tests/promise-api/     test-only promise versions of the programs (git, worktrees, opencode, jobs, reviews, warm, process)
  live-smoke.test.ts   end-to-end against the local service, opt-in
```

## Services

A service is a class made with `Context.Service<Self, Shape>()("opencode/Name")`.
Its live Layer is exported next to it as `<Name>Live`.
Command programs get a service with `yield* Name`; the command module exports
`layer`, the merge of only the live Layers it uses, which `main.ts` provides.

| Service | Responsibility | Live Layer |
| --- | --- | --- |
| `CompanionConfig` | Values read once from the environment (Claude session ID, setup retry delay) | environment |
| `Settings` | v3 settings: global, then per workspace, with defaults | on `src/lib/config.ts` |
| `Process` | `which`, `run`, `isAlive`, `runsScript`, `killTree`, `spawnOrphan`, `scoped` child | native on `src/lib/process.ts` |
| `Git` | `root`, `snapshot`, `diff`, `changes` | native on `Process` (`core/git.ts`) |
| `Workspace` | Resolve `--cwd` to the git root | on `Git` |
| `FileLock` | Scoped cross-process lock | native (`Schedule` retries, `LockTimeoutError`) |
| `StateStore` | Read and update `state.json`, job logs | native; `modify` under `FileLock` with an atomic write |
| `JobHealer` | Reconcile jobs that finished on the server while their worker died | on `core/auto-heal.ts` |
| `JobPruner` | Remove old job records and files, sweep snapshot pins | plans with `src/lib/prune.ts`, writes through `StateStore.modify` |
| `OpenCode` | The V2 service: probe, version, providers, models, last activity, background jobs, sessions, prompts, server commands | `core/opencode/` on the V2 client, decodes with Schema |
| `Inbox` | Questions and permissions a session waits on, and their answers | on `OpenCode` and `StateStore` |
| `ReviewGate` | The stop gate baseline | on `core/gate-state.ts` |
| `Worktree` | Scoped job worktree with apply/discard, snapshot patches and pins | native on `Git`, `Process` and `WorktreePool` |
| `AuditLog` | Audit lines of finished jobs, decoded with Schema | native on `src/lib/audit.ts` |
| `PriceCache` | `<data dir>/prices.json`, decoded with Schema | native |
| `Pricing` | The price table: the fresh cache, else the server's model prices (cached), else the stale cache; `pricing.fallback` fills the gaps; TTL on `Clock` | on `OpenCode`, `Settings`, `PriceCache` (`makePricing(source)` for other sources) |
| `TokenEstimator` | Tokens of a prompt, its attachments and repository context, and their cost; `estimate.warn*` warnings | on `Pricing`, `Settings` (`makeTokenEstimator(sizeOf)`) |
| `Clock`, `Console`, `Random` | Effect built-ins | default services; `TestClock`, `TestConsole` in tests |

Rules:

- A service method returns an `Effect`; its error channel lists only the
  tagged errors it can produce. A method that cannot fail has `never`.
- The interface describes what commands need, not what the transport offers.
  `OpenCode.providers(directory)` returns provider IDs, not an HTTP envelope.
- Data from outside (files, HTTP, hook input, environment, argv) is decoded
  with Schema where it enters, in the live Layer. Code past the Layer works on
  typed values.
- Time comes from `Clock` (`Clock.currentTimeMillis`, `Effect.sleep`), never
  from `Date.now()`, so `TestClock` controls it.

### Sessions

`OpenCode.createSession` makes a session, `OpenCode.prompt` admits a prompt
and waits until the session settles (server events, with polling as the
fallback; `src/core/opencode/session-wake.ts`). Interruption interrupts the session on
the server.

### Why the promise client, not the Effect client

`@opencode/client` has an Effect client (`@opencode/client/effect`). It
decodes every response with `@opencode/protocol` Schemas and needs
`effect/http`. Measured on this machine, a bundle that only imports it is
454 KiB and starts in about 440 ms under Node (a bare script: 70 ms); the
Effect chunk of this slice (Effect core, Schema and the slice code) is about
100 KiB and costs about 20 ms. So:

- `status`, `setup`, `result`, `cancel`, `config`, hooks: the `OpenCode`
  Layer wraps the promise client and decodes the few fields it needs.
- `task-worker` (a long-lived background process, where 300 ms once does not
  matter): the event `Stream` may come from the Effect client, loaded with a
  dynamic `import()` inside that Layer only, so no other subcommand pays for it.

## Errors and exit codes

Expected failures are `Data.TaggedError` classes in `src/core/errors.ts`.
`CompanionFailure` is their union; `exitCodeOf` maps a tag to the exit code
with a `satisfies Record<CompanionFailure["_tag"], ExitCode>` table, so adding
a tag without an exit code does not compile.

| Exit | Meaning | Tags |
| ---: | --- | --- |
| 0 | ok | - |
| 1 | failed | `CommandFailedError`, `OpenCodeError`, `StateError`, `GitError`, `LockTimeoutError`, `TimeoutExceededError`, `SizeExceededError`, `WorktreeConflictError`, `VerifyFailedError`, `PermissionNeededError`, `CapabilityMissingError` |
| 2 | job still running | `JobRunningError` |
| 3 | usage error | `UsageError` |
| 4 | job not found or ambiguous | `NotFoundError` |
| 5 | job waiting for input | `JobWaitingError` |
| 6 | stopped by the budget | `BudgetExceededError` |

- A command that reports on its own (for example `status <ref> --json`, which
  prints `{ "error": "not_found" }`) succeeds with the exit code as its value:
  `Effect<ExitCode, CompanionFailure, R>`.
- A bug is a defect (`Effect.die`, or an exception thrown in `Effect.sync`).
  It exits 1 with its message; it is never caught by `catchTag`.
- `fromLegacy(error)` turns a `CompanionError` thrown by a promise-based
  module into the tag of the same exit code; `legacy` and `legacyPromise`
  (`src/core/legacy.ts`) use it. Services map every thrown error to their own
  tag: `StateStore` to `StateError` (`stateError`), `Worktree` to `GitError`
  (`gitError`), `OpenCode` to `OpenCodeError`, `JobHealer` to
  `CommandFailedError` (`commandFailed`).
- `legacyErrorOf(cause)` goes the other way: a promise-based caller that runs a
  core program gets the `CompanionError` of the failure's exit code.
- `outcomeOf(exit)` turns the program's `Exit` into `{ exitCode, message }`.
  `runtime.ts` prints the message as `opencode-companion <cmd>: <one line>`,
  the format of v3.

## Runtime

`runCommand(name, program, layer)` in `runtime.ts`:

1. Provides the live Layer and the logging settings (logs to stderr, minimum
   level `Warn`, `OPENCODE_COMPANION_LOG_LEVEL=Debug` to see more).
2. Forks the program with `Effect.runFork`.
3. Turns `SIGINT` and `SIGTERM` into fiber interruption, so finalizers run.
   Then it raises the same signal again, so the process ends by the signal as
   a plain Node process does (exit status 130 or 143 in a POSIX shell, no
   stderr line). A second Ctrl-C during the finalizers ends the process at once.
4. Maps the `Exit` to an exit code and the stderr line.

The companion checks the name against `COMMANDS` (`src/lib/commands.ts`) and
calls `runCoreCommand` through a dynamic `import("../core/main.ts")`, so
`--help` and a bad name never load the Effect chunk. The dispatcher does not
load the extension packs; a command that needs them loads them itself
(`loadPacks`). A new subcommand is one entry in `CORE_COMMANDS`
(`src/core/main.ts`) and one name in `COMMANDS`.

### Budget during a run

`withBudgetWatch` (`src/core/budget-watch.ts`) races a prompt
against a fiber that reads the session's usage (`OpenCode.sessionUsage`)
whenever the event stream (`OpenCode.sessionActivity`) shows activity, and on a
`Stream.tick` every `OPENCODE_WATCHDOG_INTERVAL_MS` (10 s) when the stream is
down or silent. `limitBreaches` and `dailyBudget` (`src/lib/limits.ts`)
decide: the per-job cost and steps, and today's audited spend plus the running
cost against `budgets.dailyUSD`. On a breach the fiber keeps the text the session wrote (the job's data file),
stores `stopReason` and the usage, aborts the session, and fails with
`BudgetExceededError`; this step cannot be interrupted, and a run that fails
or ends because of the abort still ends as the breach. The usage is stored on
the job while the run goes. A run that ends before a check saw a breach
completes, and the task hook lists the limits it passed in `limitWarnings`. A review's adversarial pass is
watched with what the first review left. The job ends `failed` with a
`budget:` stop reason (shown as "failed (stopped: budget)"; the status stays
`failed`, as for the size and timeout watchdogs) and `printJobReport` exits 6.
A session that cannot be aborted is logged and the run still ends. When the
event stream drops, a line in the job log says so and the timer takes over.
When today's spend has already reached the budget, the run does not start.

### Task runs

`runTask` (`src/core/task-runner.ts`) runs one task job inside `trackedJob`,
which marks the job running, then completed (a `StateStore.modify` under the
state lock) or failed, and audits it on every ending, interruption included.
`OpenCode.prompt` admits the prompt and waits for the session; once admitted,
the prompt is a resource (`acquireUseRelease`): a failure or an interruption
interrupts the session before the effect ends. A hook's `ctx.abort(reason)`
completes a `Deferred` that races the prompt (`Effect.raceFirst`), so a
watchdog interrupts the run; the failure is `BudgetExceededError`,
`SizeExceededError` or `TimeoutExceededError` by the stop reason's prefix.
`runRoutedTask` (`src/core/model-routing.ts`) and `launchTask`
(`src/core/task-launch.ts`) are programs too, so an interruption of the command
reaches the task they run. A promise that starts a task (a job hook, a run
shortcut) gets the run signal of its command from `src/lib/run-signal.ts`.

v3 packs extend a command's options with `extendOptions`. A command defines its
own options with `defineOptions` (one Schema per command) and reads the pack
options with `extendedCommandInput`.

## Interruption model (watchdogs)

v3 adds budgets (tokens, cost), timeouts and size limits that must abort a
running session. In Effect, a watchdog is a fiber that fails, and the job is
interrupted by losing the race:

```ts
const runJob = (job: Job) =>
  Effect.scoped(Effect.gen(function* () {
    const session = yield* opencode.session(job.input);          // release: abort unless done
    const worktree = yield* worktrees.acquire(job.repo, job.id, "HEAD"); // release: discard unless applied
    yield* opencode.prompt(session, job.prompt, job.options);
    return yield* opencode.completion(session, job.startedAt);
  }));

const watched = (job: Job) =>
  runJob(job).pipe(
    Effect.timeoutOrElse({ duration: job.limits.timeout, orElse: () => Effect.fail(new TimeoutExceededError({ ... })) }),
    Effect.raceFirst(budgetWatchdog(job)),   // fails with BudgetExceededError when usage passes the limit
    Effect.raceFirst(sizeWatchdog(job)),     // fails with SizeExceededError when the diff grows too large
  );
```

- A watchdog polls (`Schedule.spaced`) or follows the event `Stream`, and
  fails when its limit is passed. Losing the race interrupts `runJob`.
- Interruption runs the finalizers of the job scope in reverse order: stop
  the prompt, abort the session (`session.interrupt`), discard the worktree,
  write the job record (`status: "failed"` with the watchdog's message).
- Work that must finish once started (the state write that records the
  outcome) runs in `Effect.uninterruptible`.
- A promise-based call learns about interruption through an `AbortSignal`:
  `legacyPromise` passes it on as the run signal (`src/lib/run-signal.ts`),
  and waits until the call has settled, so its own cleanup runs first.
- `cancel` from another process stays a state change (`status: "cancelled"`)
  plus `session.interrupt`; the worker notices it on its next poll or event and
  interrupts itself.

## Scopes and resources

`Effect.acquireRelease(acquire, (resource, exit) => release)` for every
resource that must be given back:

| Resource | Acquire | Release |
| --- | --- | --- |
| State lock | exclusive create of `state.json.lock` (retried, below) | remove the lock file |
| OpenCode session | `session.create` | `session.interrupt` unless `exit` succeeded |
| Job worktree | `git worktree add` | apply when `exit` succeeded and the job asked for it, else `git worktree remove --force` |
| Child process | `spawn` | kill when the scope closes early |
| Temporary index (`snapshotWorktree`) | copy of the git index | remove the file |

`StateStore.modify` takes the lock in a scope, reads, applies a pure function,
writes atomically and releases, which is today's `updateState` with the
guarantee that the lock is dropped on interruption.

## Schedules

| Need | Schedule |
| --- | --- |
| Lock acquisition | `Schedule.spaced("5 millis").pipe(Schedule.jittered, Schedule.upTo("30 seconds"))`, then `LockTimeoutError` |
| Transient Windows file errors (`EPERM`, `EBUSY`) | `Schedule.recurs(40)` spaced 25 ms, only while the error is transient (`Effect.retry({ while })`) |
| Completion polling fallback | `Effect.repeat(readResult, { schedule: Schedule.spaced(POLL), until: (r) => r.terminal })` |
| Verify retries (v3) | `Schedule.recurs(maxRetries)`, each retry a new prompt with the verifier's output |
| Service start-up probe | `Schedule.exponential("50 millis").pipe(Schedule.upTo("10 seconds"))` |

Schedules use `Clock`, so `TestClock.adjust` drives every one of them.

## Streams (server events)

v3 completion follows the server's event stream and falls back to polling:

```ts
const completion = (session: Session, since: number) =>
  Effect.raceFirst(
    opencode.events(session).pipe(
      Stream.filter(isTerminalFor(session, since)),
      Stream.runHead,
      Effect.flatMap(Option.match({ onNone: () => Effect.never, onSome: Effect.succeed })),
    ),
    pollUntilTerminal(session, since),   // starts after a grace delay, keeps going if the stream drops
  );
```

The stream is scoped: when the race ends, its HTTP connection closes. A
stream error (connection lost) does not fail the job; the polling side wins.

## Concurrency

- Inside one process: `Effect.forEach(items, f, { concurrency: n })`. `status`
  already reads breadcrumbs of running jobs four at a time, each with a 5 s
  timeout. `setup` reads the OpenCode version and probes the service at the
  same time.
- Fanout, best-of and the queue (`src/core/parallel.ts`): each child is a
  task job run by its own detached worker; the coordinator starts them with
  `runJobs`, an `Effect.forEach` over the children with `--concurrency` (the
  queue: 1), each child polled on `Schedule.spaced` until it settles. The
  work done when a child settles runs in a `FiberSet`, so the next child
  starts at once; `runJobs` returns when that work is done. A
  watcher of the parent's status races the children, so a cancelled parent
  stops waiting at once. A child's worktree is acquired in a scope (kept on
  success, discarded when recording it fails); the queue file is changed
  under `FileLock`.
- A global limit shared by several fanouts in one process: a `Semaphore`
  provided as a service.
- Across processes (parallel workers): the state lock and the server; no
  in-memory coordination.

## Schema

| Boundary | Schema | Policy |
| --- | --- | --- |
| argv | `defineOptions({ json: Flag, model: Value })` | `parseArgs` checks names; Schema types the values; failure is `UsageError` |
| `state.json` | `StoredJob`, `WorkspaceConfig` in `domain/job.ts` | lenient, as v3 reads it: a field that does not decode is left out (it shows as `null`), a record without a string `id` is left out, a missing file is empty. `filesChanged` keeps its extra keys (`StructWithRest`), so `status --json` passes it through |
| writes to `state.json` | `JobRecord` is a `Schema.StructWithRest` with a `Record(String, Unknown)` rest | unknown keys (written by a newer or older companion) are kept |
| HTTP results | small Structs per call (`ProviderList`) | only the fields the command uses |
| v3 settings | one Struct per setting group, with defaults | invalid user settings are a `UsageError` that names the key |
| hook input | Struct of the Claude Code hook payload | invalid input: the hook does nothing and exits 0 |

Effect Schema 4 strips unknown keys on decode (`onExcessProperty` is `ignore`
or `error`); that is why writes, and every value passed through to output,
need the rest record.

Output shapes (`JobView`, the `status --json` document) are TypeScript
interfaces with a fixed key order: they are the public contract
(`schemaVersion: 1`), and `tests/core/status.test.ts` checks the keys.

## Logging

- Diagnostics: `Effect.logDebug` / `logWarning`, to stderr only
  (`References.LogToStderr`). Default level `Warn`; set
  `OPENCODE_COMPANION_LOG_LEVEL` to `Debug` or `Trace` to see more.
- Command output: `Console.log` (stdout) and `Console.error` (stderr), so
  `TestConsole` captures it.
- Job logs (`jobs/<id>.log`) are plain files written by the worker.

## Testing

| Level | What | Where |
| --- | --- | --- |
| Unit | Command programs with test Layers: in-memory `StateStore`, scripted `OpenCode`, `Process`, `Workspace`; `TestConsole` captures output; `TestClock` drives time (elapsed times, probe and breadcrumb timeouts, concurrency) | `tests/core/*.test.ts` |
| Pure | Domain functions, error mapping, `outcomeOf`, state decoding | `tests/core/domain.test.ts` |
| Layer | A live Layer against real files in the v3 format | `tests/core/state-store.test.ts` |
| Contract | The bundled CLI against `tests/v2-fixture.mjs`, a fake V2 HTTP server: the tests that covered the v3 JavaScript subcommands, so output stays identical | `tests/cli.test.ts` and the other process tests |
| Live smoke | `setup`, a tiny read-only task, `status` against the local service | `tests/core/live-smoke.test.ts`, opt-in |

Tests of the old promise functions of `src/lib` use `tests/promise-api/<area>.ts`.
Each file exports the same names, and each export runs a program with its live
Layer through `toPromise`. They are test code only; the plugin has no such
function any more.

`tests/core/fakes.ts` gives `makeWorld(world)` (test Layers and a recorder of
writes and heal calls) and `run(program, layer, drive)`, which forks the
program, runs `drive` (for example `TestClock.adjust("5 seconds")`) beside it
and returns the value with the captured stdout and stderr. A program that
must fail is run as `Effect.exit(program)`.

A test that needs time to pass never sleeps: it gives the fake a
`Effect.sleep`/`Effect.never` and moves the `TestClock`. No unit test needs a
server, a git repository or the network.

```bash
npm test                         # node:test, includes tests/core
npm run test:bun                 # the same under bun test
OPENCODE_LIVE_SMOKE_DIR=D:/Development/Tools/ocwt/scratch/effect-core npm test   # plus the live smoke
```

## Build and start-up cost

- `scripts/build.ts` bundles with `splitting: true`. Code behind a dynamic
  `import()` goes into `dist/chunks/`, loaded only when it runs. Each
  subcommand loads `main-*.mjs` and the chunk of its own command module; the
  hooks, `--help` and a bad subcommand do not read them. The Stop hook loads
  the review chunk (`stop-gate`) only when a stop needs a review.
- Named imports from `effect` (`import { Effect, Schema } from "effect"`); the
  bundle keeps only what is used.
- Before the dynamic import, the companion calls `module.enableCompileCache()`
  (Node 22.1+; a no-op where it does not exist). Node then keeps the compiled
  Effect chunk on disk (`<tmp>/node-compile-cache`), so later processes skip
  most of its compile time. Bun has no such cache for ESM.
- From source (no `dist/`), Effect is loaded unbundled: several hundred
  milliseconds more per call (the last column below). That is the fallback for
  development, not the shipped path.

### Benchmark

The first slice (`setup` and `status` on Effect):
`node scripts/bench-startup.mjs 40 --baseline feat/ts-infra` built the
JavaScript version (the toolchain branch, before this slice) into `.bench/` and
timed both bundles, alternating, 40 cold processes each. `status --json` runs
in an empty workspace (state read, `git rev-parse`, heal check, output);
`setup --json` runs with OpenCode installed and the local service running.
Windows 11, Node 24.24.0, Bun 1.4.3. Other jobs were running on the machine,
so single runs vary by 20 to 30 ms; the minimum is the steadier figure.

| Runtime | Command | JavaScript median | Effect median | Δ median | JavaScript min | Effect min | Δ min | From source (median) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Node 24.24.0 | status | 107 | 118 | +11 | 103 | 115 | +12 | 532 |
| Node 24.24.0 | setup | 317 | 266 | -51 | 308 | 260 | -48 | 681 |
| Node 24.24.0 | Stop hook | 165 | 170 | +5 | 103 | 106 | +3 | 241 |
| Bun 1.4.3 | status | 110 | 122 | +12 | 101 | 109 | +8 | 281 |
| Bun 1.4.3 | setup | 260 | 256 | -4 | 247 | 243 | -4 | 397 |
| Bun 1.4.3 | Stop hook | 152 | 154 | +2 | 92 | 93 | +1 | 160 |

"JavaScript" is the bundle of `feat/ts-infra`, "Effect" the bundle of this
branch. The Stop hook does not load Effect and is the control: its difference
is noise. `status` costs 8 to 12 ms on the minimum and 11 to 12 ms on the
median here; a review rerun with 20 runs measured +17 ms median and +12 ms
minimum under Node 24. So `status` stays within the 20 ms budget, with less
margin than the single table suggests: treat about +12 ms as the cost and
anything near +20 ms as a regression to look at. `setup` is faster than
before because it reads the version and probes the service at the same time.

### Where the time goes

CPU profiles of `status --json` under Node (`--cpu-prof`, before the compile
cache), Effect bundle against JavaScript bundle:

| Cost | ms |
| --- | ---: |
| Evaluate the Effect chunk and run the program on the fiber runtime (Effect core about 5, Schema about 3) | 9 |
| Compile the Effect chunk (`compileSourceTextModule`) | 5 |
| Resolve and stat the extra chunk files | 3 |

Measures taken:

1. Bundled and tree-shaken, never loaded from `node_modules` (about 400 ms).
2. Lazy `import()` plus code splitting: the hooks do not compile or evaluate
   Effect (the Stop hook shows no change), and each subcommand loads only the
   chunk of its own command module.
3. Node compile cache for the Effect chunk: removes most of the compile cost
   on every call after the first.
4. `setup` runs `opencode --version` and the service probe at the same time,
   which more than pays for Effect.
5. The Effect client of `@opencode/client` (about +300 ms) stays out of every
   short-lived subcommand.

Not done, on purpose: dropping Schema from the slice would save about 3 ms but
lose typed decoding at every boundary.

## History

The migration went leaves first, one area per branch (cost and limits, model
routing, efficiency, review, runtime, safety, verify and plan flows, parallel
flows, UX, interactive), each kept within 20 ms of the `feat/v3-ts` start-up
baseline ([build.md](build.md#baseline-featv3-ts)). The JavaScript sources and
their re-export shims are gone; [migration-guide.md](migration-guide.md) is
now the guide for changes.

### Shared helpers

Pure helpers that both sides need live once in `src/lib/` with no Effect
import: `src/lib/jobs.ts` (`isActiveJob`, `sortNewestFirst`,
`matchJobReference`, `enrichJob`, `inferPhase`, `formatDuration`) is used by
`src/lib/job-control.ts` and by `domain/job.ts`. The hooks load it without
Effect.

Two job lookups have a promise-based side that reads files directly, because
promise-based modules (`isolation`, `parallel`) and several commands through
`legacy()` use it. Both sides share the messages of `jobReferenceMiss` in
`src/lib/jobs.ts`:

| Effect | Promise-based |
| --- | --- |
| `locateJob` in `src/core/job-lookup.ts` (on `StateStore`) | `locateJob` in `src/lib/job-control.ts` |
| `requireJob` in `src/core/job-lookup.ts` (`NotFoundError`; used by `answer`) | `requireJob` in `src/lib/cli.ts` |

### Code without Effect, on purpose

Plain code stays where a caller needs a promise, or where loading Effect would
cost the cold start. Everything else is a program in `src/core`.

| Module | Why |
| --- | --- |
| `src/api.ts`, `src/script-runner.ts` | The code mode API is promise-based for scripts and packs. `src/core/api.ts` runs the programs and settles each call. |
| `src/mcp/tools.ts` | The MCP server answers with promises. It calls `src/api.ts` and `resolveWorkspace`. |
| `createClient` in `src/lib/opencode-server.ts` | The promise client is part of the pack and script API. Each method runs a program of `src/core/opencode/api.ts` through `src/core/opencode/bridge.ts`, which loads on the first call. |
| Job hook and listener callbacks (`src/lib/job-hooks.ts`, `step-hooks.ts`, `tracked-jobs.ts`, `src/lib/job-hooks/`) | Packs write them as plain functions or promises. The runner in `src/core/job-hooks.ts` calls them with `callHook`. The registries and the hooks must not load the Effect chunk (cold start). |
| `src/lib/run-shortcuts.ts` | A pack shortcut is a promise. `runRoutedTask` asks it before every run; a shortcut loads its Effect program with a dynamic `import()` only when it applies (`reuseResultPromise` in `src/core/result-cache.ts`). |
| `loadExtensions` (`src/lib/extensions.ts`), `commandContext` (`src/lib/cli.ts`) and `resolveWorkspace`, `resolveJobWorkspace` (`src/lib/workspace.ts`) | Packs add options and validators in plain code, so argument parsing and the workspace it needs stay promises. `legacyPromise` and `loadPacks` in `src/core/legacy.ts` call them from a program. The workspace functions load their program on first use. |
| `withRunSignal`, `runSignal` (`src/lib/run-signal.ts`) | The run signal follows promise code across awaits, so a task started deep inside a hook stops with its command. |
| `warmOrCold` (`src/lib/warm-client.ts`) | The warm status line client runs before the core loads; loading Effect would cost what the warm path saves. |
| `runCommand` (`src/lib/commands.ts`) | The entry point loads `core/main.ts` on demand and returns the exit code as a promise. |
| `src/lib/tokens.ts`, `src/lib/capabilities.ts`, `src/lib/job-labels.ts` | The packs in `src/lib/job-hooks/` and the hooks use them; they must not load the Effect chunk. |
| `src/core/domain/prompt-helpers.ts`, `src/lib/prompt-pack.ts` | The prompt pack's hooks and the report section read the `promptPack` field and the sticky, batch and codegraph helpers through these two files. They import no `effect` at run time (`readPromptPack` mirrors the Schema in `prompt-pack.ts`; a test keeps them equal). |
| Option validators in `src/lib/job-hooks/prompt.ts` (sticky topic, `--redact-secrets`) | `extendOptions` validators are synchronous. The hooks of that file run their Effect programs (`core/result-cache.ts`, `core/queue-batch.ts`, `core/prompt-shape.ts`, `core/codegraph-run.ts`) through the promise functions those modules export, loaded with dynamic imports. |
| `src/lib/win-processes.ts`, `src/lib/log-rotation.ts` | Called by `src/lib/process.ts` and the job log writers, which the hooks and workers load without Effect. |
