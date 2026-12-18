# Pack: platform

Speed and resource hygiene of the companion itself. Paths are relative to
`plugins/opencode/src/`.

## Warm companion (`daemon`)

A long-lived process per data folder that answers frequent read-only calls
(today: `statusline`) over a local socket, so they skip loading the Effect
core.

- Opt in with `OPENCODE_COMPANION_WARM=1` in the environment of the call, for
  example in the Claude Code `statusLine` command:
  `OPENCODE_COMPANION_WARM=1 sh <plugin>/scripts/run.sh statusline`.
- The first warm call finds no daemon, starts `daemon serve` in the background
  and runs cold; later calls go through the daemon. Any problem (no answer in
  150 ms, a reply timeout, a malformed reply) falls back to the cold path; the
  output is the same.
- Socket: a named pipe on Windows (`\\.\pipe\opencode-companion-<hash>`), a
  Unix socket elsewhere (`<data dir>/companion.sock`, or the temp folder when
  that path is too long). One daemon per data folder: a second `daemon serve`
  sees the live one and exits.
- Version check: every request carries the plugin version and the build of the
  bundle. A daemon of another build answers "fallback" and exits, so an update
  never runs old code.
- Idle exit after 10 minutes without a request
  (`OPENCODE_COMPANION_WARM_IDLE_MS` changes it).
- The daemon remembers each folder's git root for 30 s, so a warm status line
  starts no git process. It never writes state.
- Commands: `daemon status [--json]` (`running`, `socket`, `pid`, `version`,
  `current`), `daemon stop`, `daemon serve` (what the client starts).

Code: `lib/warm-client.ts` (client, no Effect: it runs before the core
loads), `core/warm.ts` (server: `serveWarm`, `idleWatch`, `runCaptured`,
`cachedWorkspace`), `core/commands/daemon.ts`. The client hook is in
`lib/commands.ts` and costs nothing without the opt-in.

## Worktree pool (`pool`)

Ready job worktrees, so `--isolate`, `fanout` and `best-of` start at once.

- On when `worktreePool.size` is above 0 (workspace or global setting).
- A slot is a detached worktree in `<state>/pool/ready/<id>`. The repository's
  `node_modules` is linked in: a junction on Windows; elsewhere a folder of
  links to each package, because git matches a `node_modules/` ignore rule
  only against a folder. The link is kept only when git ignores it in the
  worktree, so it never shows up as a change. Discarding a job worktree
  removes the links first; the repository's copy is never touched.
- `createJobWorktree` (`lib/worktree.ts`) takes a slot when there is one:
  rename plus git's admin entry (as `git worktree move` does, without starting
  git), then `git checkout -B opencode/<jobId> <base>`, which rewrites only the
  files that differ. Then `pool fill` starts in the background. An empty or
  broken pool falls back to `git worktree add`.
- Commands: `pool [status|fill|clear] [--json]`; slash command `/opencode:pool`.
  JSON: `{ workspace, action, created, removed, size, ready, filling }`.
- `OPENCODE_COMPANION_POOL_REFILL=0` turns the background refill off (tests).

Code: `lib/worktree-pool.ts` (promise-based: `createJobWorktree` serves both
`lib/isolation.ts` and the `Worktree` service), `core/services/WorktreePool.ts`,
`core/commands/pool.ts`.

## Process listing on Windows

`lib/win-processes.ts` reads the process table and command lines through the
Windows Script Host (`cscript`, JScript, WMI) instead of starting PowerShell;
about half the time. The script is written once per content to the temp
folder. PowerShell stays the fallback when cscript is missing or blocked.
`lib/process.ts` (`processCommandLine`, `killCompanionTree`) uses it.

## Resources

- Job logs rotate at 8 MiB (`OPENCODE_COMPANION_LOG_MAX_BYTES`): the log is
  copied to `<log>.1` and emptied in place, so a worker that appends through an
  inherited descriptor keeps writing to the live file (`lib/log-rotation.ts`).
- `prune` also:
  - drops audit lines older than `max(retention.days, 92)` days (monthly
    budgets and quarterly reports read the audit log); lines without a time
    stay;
  - removes job worktrees no job record owns, older than 15 minutes (left by a
    killed process), with their branches;
  - removes lock files of dead or hung holders.
  The report adds `auditRemoved`, `orphanWorktrees` and `staleLocks` per
  workspace when they are not zero or empty (`core/resources.ts`, called by `JobPrunerLive`). Workers that died
  are settled by `heal` and by `status`, as before; `prune` does not look for
  worker processes (a job with no record has no pid on record). The age of a
  worktree is its folder mtime, set again when a pooled slot is claimed. A
  dry run counts stale locks without removing them.
- Log rotation takes a `<log>.rotate.lock`, so two processes never rotate at
  once; lines written between the copy and the truncate can still be lost.
  Audit appends and the audit prune share `audit.jsonl.lock`.
- With `OPENCODE_COMPANION_WARM=1`, a missing daemon is started at most once a
  minute (a marker in the temp folder, so the status line writes nothing to the
  data folder).
- Tests: 10k fake step events through the tracker with bounded state and heap;
  `statusline` exits with an empty event loop (no open handle), reads no
  server and writes nothing to the data folder.

## Release and CI

- Source maps stay out of the release tree, the zip and the `release` branch
  (`scripts/release-dry-run.mjs`, `scripts/publish-release.sh`). They ship as
  `opencode-plugin-cc-v<version>-sourcemaps.zip`, a separate release asset with
  its checksum in `SHA256SUMS`. The license check reads the maps in `dist/`
  before they are stripped.
- The macOS check job is `continue-on-error`: GitHub often has no free macOS
  runner.

## For integration (API and MCP)

Expose, without new settings:

- `pool(action: "status" | "fill" | "clear")` returning the `pool --json`
  object; MCP tool `pool` with the same input.
- `daemon(action: "status" | "stop")` returning the `daemon --json` object.
  `serve` is not for the API.
- The prune result fields `auditRemoved`, `orphanWorktrees`, `staleLocks`.
- README: the `OPENCODE_COMPANION_WARM=1` status line setup and
  `worktreePool.size`.
