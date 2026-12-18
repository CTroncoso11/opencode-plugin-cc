# Effect architecture

The companion moves from plain JavaScript to TypeScript and
[Effect](https://effect.website) 4.1.0, the version `@opencode/client` already
depends on. This document is the target design and the plan to get there. The
`setup`, `status`, `answer` and the task path (`task`, `task-worker`,
`task-resume-candidate`, `cancel`, the task runner and job cancel) already run
on it (`plugins/opencode/src/core/`); the other subcommands are still JavaScript.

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
- **Mechanical migration.** A JavaScript module moves behind a service
  interface first (the live Layer wraps it), then its body moves to
  TypeScript behind the same interface. Command code does not change twice.

## Layout

```
plugins/opencode/src/lib/
  *.ts                 migrated modules in plain TypeScript, shared with JavaScript; no Effect at run time
  errors.ts            exit codes and CompanionError
  jobs.ts              pure job helpers (match, sort, enrich, phase, duration, title, watchdog kind)
plugins/opencode/src/core/
  main.ts              subcommand table and runCoreCommand(name, argv), called by the companion
  runtime.ts           runs a program: Layers, logging, signals, exit code
  errors.ts            tagged errors, exit code mapping, fromLegacy, outcomeOf
  cli.ts               commandInput(): parse argv with a spec from domain/flags.ts, resolve workspace
  layers.ts            CompanionLive: the live Layer of every service
  time.ts, fs.ts       Clock-based time helpers; atomic JSON writes with Schedule retries
  domain/*.ts          Schemas and types shared by every group (see migration-guide.md)
  services/*.ts        one Context service per file: tag, interface, live Layer
  commands/*.ts        one Effect program per subcommand plus its `layer`
tests/core/
  fakes.ts             in-memory test Layers, TestConsole + TestClock runner
  *.test.ts            unit tests (node:test, also run by bun test)
  live-smoke.test.ts   end-to-end against the local service, opt-in
```

## Services

A service is a class made with `Context.Service<Self, Shape>()("opencode/Name")`.
Its live Layer is exported next to it as `<Name>Live`; `layers.ts` merges them.
Command programs get a service with `yield* Name`; the command module exports
`layer`, the merge of only the live Layers it uses, which `main.ts` provides.

| Service | Responsibility | Live Layer today | Target |
| --- | --- | --- | --- |
| `CompanionConfig` | Values read once from the environment (Claude session ID, setup retry delay) | environment | - |
| `Settings` | v3 settings: global, then per workspace, with defaults | on `src/lib/config.ts` | - |
| `Process` | `which`, `run`, `isAlive`, `spawnOrphan`, `scoped` child | native on `src/lib/process.ts` | - |
| `Git` | `root`, `snapshot`, `diff`, `changes` | on `src/lib/git.ts` | native |
| `Workspace` | Resolve `--cwd` to the git root | on `Git` | - |
| `FileLock` | Scoped cross-process lock | native (`Schedule` retries, `LockTimeoutError`) | - |
| `StateStore` | Read and update `state.json`, job logs | native; `modify` under `FileLock` with an atomic write | - |
| `JobHealer` | Reconcile jobs that finished on the server while their worker died | wraps the v3 `healJobs` (`auto-heal.mjs`) | native on `OpenCode` + `StateStore` + `Git` |
| `OpenCode` | The V2 service: probe, version, providers, last activity, background jobs, client | promise client, decodes with Schema | sessions, prompts, completion (events with polling fallback), permissions, diff |
| `ReviewGate` | The stop gate baseline | on `src/lib/review-gate.ts` | native |
| `Worktree` | Scoped job worktree with apply/discard, snapshot patches and pins | on `src/lib/worktree.ts` | native on `Git` |
| `Notifier` | Desktop notifications; `NotifierSilent` when off | on `src/lib/notify.ts` | native on `Process` |
| `AuditLog` | Audit lines of finished jobs, decoded with Schema | native on `src/lib/audit.ts` | - |
| `Clock`, `Console`, `Random` | Effect built-ins | default services | `TestClock`, `TestConsole` in tests |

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

### Planned interfaces

Still to come, with the task runtime: the session methods of `OpenCode`.

```ts
class OpenCode extends Context.Service<OpenCode, {
  // ...the methods of today, plus:
  // Scoped: the release aborts the session unless the program succeeded.
  readonly session: (input: SessionInput) => Effect.Effect<Session, OpenCodeError, Scope.Scope>;
  readonly prompt: (session: Session, text: string, options: PromptOptions) => Effect.Effect<Admitted, OpenCodeError>;
  // Emits until the session is idle; ends with the terminal result.
  readonly completion: (session: Session, since: number) => Effect.Effect<SessionResult, OpenCodeError | PermissionNeededError>;
  readonly events: (session: Session) => Stream.Stream<SessionEvent, OpenCodeError>;
}>()("opencode/OpenCode") {}
```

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

| Exit | Meaning | Tags (now) | Tags (planned) |
| ---: | --- | --- | --- |
| 0 | ok | - | - |
| 1 | failed | `CommandFailedError`, `OpenCodeError`, `StateError` | `GitError`, `LockTimeoutError`, `BudgetExceededError`, `TimeoutExceededError`, `SizeExceededError`, `WorktreeConflictError`, `VerifyFailedError`, `PermissionNeededError` |
| 2 | job still running | `JobRunningError` | - |
| 3 | usage error | `UsageError` | - |
| 4 | job not found or ambiguous | `NotFoundError` | - |

- A command that reports on its own (for example `status <ref> --json`, which
  prints `{ "error": "not_found" }`) succeeds with the exit code as its value:
  `Effect<ExitCode, CompanionFailure, R>`.
- A bug is a defect (`Effect.die`, or an exception thrown in `Effect.sync`).
  It exits 1 with its message; it is never caught by `catchTag`.
- `fromLegacy(error)` turns a `CompanionError` thrown by JavaScript into the
  tag of the same exit code. The wrappers of JavaScript functions that throw
  `CompanionError` use it (`Workspace`, and `parseArgs` in `cli.ts`). The other
  wrappers map every thrown error to their own tag: `StateStore` to
  `StateError`, `OpenCode` to `OpenCodeError`, `JobHealer` to
  `CommandFailedError`.
- `outcomeOf(exit)` turns the program's `Exit` into `{ exitCode, message }`.
  `runtime.ts` prints the message as `opencode-companion <cmd>: <one line>`,
  the format the JavaScript companion uses.

## Runtime

`runCommand(name, program, layer)` in `runtime.ts`:

1. Provides the live Layer and the logging settings (logs to stderr, minimum
   level `Warn`, `OPENCODE_COMPANION_LOG_LEVEL=Debug` to see more).
2. Forks the program with `Effect.runFork`.
3. Turns `SIGINT` and `SIGTERM` into fiber interruption, so finalizers run.
   Then it raises the same signal again, so the process ends by the signal as
   a JavaScript subcommand does (exit status 130 or 143 in a POSIX shell, no
   stderr line). A second Ctrl-C during the finalizers ends the process at once.
4. Maps the `Exit` to an exit code and the stderr line.

The companion keeps its dispatch table (`src/lib/commands.ts`) and sends the
ported subcommands to `runCoreCommand` through a dynamic
`import("../core/main.ts")`; only those subcommands load the Effect chunk, and
the dispatcher does not load the extension packs for them (a ported command
that needs them loads them itself). Porting another subcommand replaces its
line with `core("<name>")` and adds it to `COMMANDS` in `main.ts`:

```ts
// src/lib/commands.ts
  status: () => core("status"),
```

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
JavaScript callers (`runRoutedTask`) use `runTask` from `src/lib/task-runner.ts`,
which loads the Effect chunk on the first run and passes the run signal of
the calling command, so SIGINT and SIGTERM reach a task started deep inside
JavaScript.

v3 packs extend a command's options with `extendOptions`. A ported command
defines its options with `defineOptions` (one Schema per command), so a pack
option on a ported command becomes a field there.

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
- A wrapped JavaScript call is not interruptible: `Effect.tryPromise` passes an
  `AbortSignal`, but the old functions ignore it. When `opencode-server.mjs`
  migrates, every request takes the signal, so interruption cancels the
  HTTP request too.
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
| `state.json` | `StoredJob`, `WorkspaceConfig` in `domain/job.ts` | lenient, as the JavaScript commands read it: a field that does not decode is left out (it shows as `null`), a record without a string `id` is left out, a missing file is empty. `filesChanged` keeps its extra keys (`StructWithRest`), so `status --json` passes it through |
| writes to `state.json` | planned: `Schema.StructWithRest(StoredJob, [Schema.Record(Schema.String, Schema.Unknown)])` | unknown keys (written by a newer or older companion) are kept |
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
- Job logs (`jobs/<id>.log`) stay plain files written by the worker; when the
  worker migrates, a `Logger` that appends to the job log replaces `appendLine`.

## Testing

| Level | What | Where |
| --- | --- | --- |
| Unit | Command programs with test Layers: in-memory `StateStore`, scripted `OpenCode`, `Process`, `Workspace`; `TestConsole` captures output; `TestClock` drives time (elapsed times, probe and breadcrumb timeouts, concurrency) | `tests/core/*.test.ts` |
| Pure | Domain functions, error mapping, `outcomeOf`, state decoding | `tests/core/domain.test.ts` |
| Layer | A live Layer against real files written by the JavaScript code | `tests/core/state-store.test.ts` |
| Contract | The bundled CLI against `tests/v2-fixture.mjs`, a fake V2 HTTP server: the same tests cover the JavaScript and the Effect subcommands, so output stays identical | `tests/cli.test.mjs` |
| Live smoke | `setup`, a tiny read-only task, `status` against the local service | `tests/core/live-smoke.test.ts`, opt-in |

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
  `import()` goes into `dist/chunks/`, loaded only when it runs. The Effect
  chunk (`main-*.mjs`, about 100 KiB) is loaded by `setup` and `status` only;
  the other subcommands and the hooks do not read it.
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

`node scripts/bench-startup.mjs 40 --baseline feat/ts-infra` builds the
JavaScript version (the toolchain branch, before this slice) into `.bench/` and
times both bundles, alternating, 40 cold processes each. `status --json` runs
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
2. Lazy `import()` plus code splitting: subcommands that stay JavaScript do
   not compile or evaluate Effect (the Stop hook and the JavaScript commands
   show no change).
3. Node compile cache for the Effect chunk: removes most of the compile cost
   on every call after the first.
4. `setup` runs `opencode --version` and the service probe at the same time,
   which more than pays for Effect.
5. The Effect client of `@opencode/client` (about +300 ms) stays out of every
   short-lived subcommand.

Not done, on purpose: dropping Schema from the slice would save about 3 ms but
lose typed decoding at every boundary.

## Migration order

After v3 lands, migrate leaves first. Each step is one pull request with
`npm run check` and `npm run bench -- --baseline <previous ref>` green.

| Step | JavaScript modules (v3 names) | Becomes |
| ---: | --- | --- |
| 1 | `errors`, `fs`, `file-lock`, `process`, `workspace` (done); `git` | native `Process`, `Workspace`, `FileLock`, atomic JSON write (done); native `Git` |
| 2 | `args`, `cli` (done) | `src/lib/args.ts`, `domain/options.ts` + `domain/flags.ts`, `cli.ts` `commandInput` |
| 3 | `config` (done) | `src/lib/config.ts`, `Settings`, `domain/config.ts` |
| 4 | `state` (done); `tracked-jobs`, `job-control` | native `StateStore` with `modify` (done), `domain/job.ts` |
| 5 | `render` (done); `report-sections`, `report-summary` | `src/lib/render.ts`; the packs keep registering sections |
| 6 | `opencode-server` (done); `auto-heal`, `usage`, `cost` | `OpenCode` (sessions, completion with events + polling), `JobHealer`, usage decoding |
| 7 | `worktree`, `job-hooks/*`, `limits`, `verify`, `audit`, notifications | `Worktree`, watchdog fibers, `Schedule` retries, `AuditLog`, `Notifier` Layers |
| 8 | subcommands: `result`, `cancel`, `heal`, `config`, `doctor`, `wait-and-result`, `task-resume-candidate`, `review`, `task`, `task-worker`, then the v3 subcommands | `src/core/commands/<name>.ts` |
| 9 | entry points and hooks | `src/opencode-companion.ts`, `src/stop-review-gate-hook.ts`, `src/session-lifecycle-hook.ts`; the dynamic import goes away when every subcommand is Effect |

### Checklist for one module

- [ ] Write the service interface first (what the commands need), in
      `src/core/services/<Name>.ts`, with tagged errors in its error channel.
- [ ] Live Layer: wrap the JavaScript module if it is not migrated yet; decode
      its results with Schema; map thrown `CompanionError`s with `fromLegacy`.
- [ ] Move the body to TypeScript behind the same interface; leave
      `scripts/lib/<name>.mjs` as a re-export until nothing imports it.
- [ ] Time through `Clock`, waits through `Effect.sleep`/`Schedule`, files and
      processes through services. No `Date.now()`, no `setTimeout`.
- [ ] Resources through `acquireRelease`; pass the `AbortSignal` of
      `Effect.tryPromise` to every request.
- [ ] Test Layer in `tests/core/fakes.ts`; unit tests with `TestClock`; the
      contract tests in `tests/cli.test.mjs` still pass unchanged.
- [ ] No `any` (lint has `no-explicit-any` and the `no-unsafe-*` rules, which
      also catch an untyped value from JavaScript or `JSON.parse`).
- [ ] Output byte-identical to the JavaScript version unless the change says otherwise.
- [ ] `npm run check`, `npm run test:bun`, and the start-up benchmark against
      the previous commit: no more than 20 ms added to any command.
- [ ] Delete the JavaScript twins listed below once their last caller moved.

### Shared helpers and twins

Pure helpers that both sides need live once in `src/lib/` as TypeScript with
no Effect import, and the JavaScript modules re-export them: `src/lib/jobs.ts`
(`isActiveJob`, `sortNewestFirst`, `matchJobReference`, `enrichJob`,
`inferPhase`, `formatDuration`) is used by `job-control.mjs` and by
`domain/job.ts`. The JavaScript subcommands and hooks load it without Effect.

Two helpers still have a twin that reads files directly. Both sides share the
messages of `jobReferenceMiss` in `src/lib/jobs.ts`. Delete the plain side when
its last caller is migrated:

| Effect | Plain TypeScript |
| --- | --- |
| `locateJob` in `src/core/job-lookup.ts` (on `StateStore`) | `locateJob` in `src/lib/job-control.ts` |
| `requireJob` in `src/core/job-lookup.ts` (`NotFoundError`; used by `answer`) | `requireJob` in `src/lib/cli.ts` (the JavaScript subcommands, and `cancel` and `task` through `legacy()`) |
