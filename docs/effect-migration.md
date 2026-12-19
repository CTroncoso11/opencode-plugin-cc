# Moving `src/lib` to Effect

Rules for the move on the branch `feat/effect-lib`. This file goes away when
the move is done; `effect-architecture.md` is the lasting design.

## Goal

Everything that waits, retries, locks, can be cancelled, starts a process or
holds a resource is an Effect program in `src/core`. `src/lib` keeps only pure
functions and short synchronous helpers. Start-up time is no reason to skip
Effect any more. Correct cancellation and cleanup are the point: a program
that is interrupted must stop its child processes and requests, and its
finalizers must run.

## How

1. Write the program in `src/core`: in the service that already owns the side
   effect (`core/services/*.ts`), or in `core/<name>.ts` when several services
   share it. Move the logic; do not wrap the old promise function.
2. The old file in `src/lib` keeps its pure and synchronous exports. Each of
   its promise exports becomes a one-line facade with the same name and
   signature: `export const f = (a: A) => toPromise(program(a).pipe(Effect.provide(Live)))`.
   Callers and tests do not change yet. The last step switches the callers to
   the programs and deletes the facades, so list every facade in your report.
3. `lib` files must not import a core file that imports them back at load time
   in a way that breaks initialization; move the pure parts to the lower file.

## Style

- `Effect.gen`, services as `Context.Service`, live Layers, failures as the
  tagged errors of `core/errors.ts`. No `throw`, no `any`, no casts, no
  `async`/`await`, no `setTimeout`.
- Child processes: `Process.run` (interruption kills the tree). Requests:
  `request((signal) => ...)`, and pass the signal on.
- Cleanup: `Effect.acquireRelease`, `acquireUseRelease` or `ensuring`, never
  `try/finally`. State that must not be half-written: `Effect.uninterruptible`
  around the smallest part.
- Retries and polling: `Schedule`. Time limits: `Effect.timeout*`. Time:
  `Clock`, so tests use `TestClock`.
- Parallel work: `Effect.forEach` or `Effect.all` with a concurrency.
- Keep behavior, messages and exit codes. When the old code has a race or
  leaks on cancel, fix it and add a test for it.
- Reuse what exists; check for duplicates. Comments only where the code cannot
  say it, in plain simple English. Keep the heavy modules behind the dynamic
  imports they are behind now.

## Tests

- Existing tests keep passing. Change one only when it tests an internal that
  moved; never weaken an assertion.
- Add `node:test` tests in `tests/core/` for the new programs: at least the
  interruption and cleanup behavior, and retries with `TestClock`.
- Tests run the bundle in `dist/`: run `npm run build` first. Then
  `npm run typecheck`, `npm run lint` and the related tests, and once at the
  end `npm run check`. New modules on the start path go in the lists of
  `tests/startup-modules.test.ts`.
