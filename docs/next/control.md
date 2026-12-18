# Control pack

Keeps a long task run in check: it stops or pauses a run that makes no
progress, pauses every N steps so Claude or the user can look, records each
step so it can be shown and rolled back, and tells where the time went.

Files: `src/core/domain/control.ts` (pure core), `src/lib/job-hooks/control.ts`
(step hook and job hook), `src/lib/report-sections/control.ts` (report),
`src/core/commands/history.ts` (`history` subcommand), the ETA in
`src/core/commands/statusline.ts`, and `commands/history.md`.

The hook file is promise-based because the step-hook and job-hook contracts
(`lib/step-hooks.ts`, `lib/job-hooks.ts`) are; its logic is the pure core.

## Stall detection

A run stalls when one of these holds:

| Check | Setting | Default |
| --- | --- | --- |
| No step event for a while (checked at every progress poll; a job that waits for an answer is not idle) | `stall.idleMs` | 300000 |
| The same tool call with the same input, this many times in a row | `stall.repeatLimit` | 5 |
| A write run made this many steps in a row without changing a file | `--stall-steps <n>` | off |

What happens is `stall.action`:

- `abort`: the job stops and fails; the reason carries the hand-off hint.
- `warn` (default): the job log and the report show the stall and the hint.
  A background run that relays input (not `--unattended`) also pauses: its
  next tool call waits in the inbox, as with a checkpoint. Answering it lets
  the run go on and starts the stall checks over.

The hand-off hint: "Hand the job to a Claude subagent: read it with
`/opencode:result <id>` and let Claude finish the task, or steer OpenCode with
`/opencode:followup <id> "<hint>"`."

## Checkpoints

`--checkpoint-every <n>` on `task` (default `checkpoints.intervalSteps`, 0 is
off) acts after every n-th step, unless that step was the model's last.

- A background run that relays input pauses: a session rule
  `{ action: "*", resource: "*", effect: "ask" }` makes the next tool call a
  permission request, so the job shows `waiting for input`. Continue with
  `/opencode:answer <id> once`; stop with `/opencode:answer <id> --reject`. The
  rule is removed when that call ends, and always when the run ends.
- A foreground run (or `--unattended`) cannot wait for an answer, so it stops
  with the reason "Checkpoint after step N ... Continue it with
  /opencode:followup <id> "continue"".

## Step timeline and roll back

After every step of a write run the pack saves a snapshot of the working tree
(a git tree, pinned under the job's snapshot refs, removed by `prune`) with the
step's model, tools, time, tokens, cost and changed files.

```
/opencode:history <job> [--patch] [--json]
/opencode:history <job> --rollback <step> [--dry-run] [--json]
```

- `history <job>` lists the steps with the diff stat of each; `--patch` shows
  each step's full diff.
- `--rollback <step>` makes the files the job changed match their state after
  that step (`0` is before the run). It works from where the job is now: its
  end, or the step of an earlier roll back, so a later step can be restored
  again. Changes made by others stay; on a conflict nothing is written and the
  exit code is 1. The job must be finished.

## Time breakdown

Saved at the end of a run as `control.time` and shown in the report:

`- **Time**: 44s (model 7s, tools 155ms, waiting 34s, verify 2s)`

- `waiting`: the job waited for an answer (`waiting-input`, polled).
- `tools`: tool calls, minus waiting time.
- `model`: step time not spent in tools.
- `verify`: from the end of the model run to the end of the job
  (verification, fix-ups and wrap-up).

## ETA in the status line

`statusline` shows `eta <duration>` next to the running count: the longest
time a running job has left, from the median duration of completed jobs of
the same type and model (else the same type), with at least 2 of them.
`statusline --json` has a new last key, `etaMs` (null when unknown).

## Job record

All under `job.control` (schema `ControlRecord`):

| Key | Meaning |
| --- | --- |
| `timeline` | the steps (`step`, `at`, `durationMs`, `model`, `tools`, `files`, `snapshot`, `tokens`, `costUSD`) |
| `time` | `totalMs`, `waitingMs`, `modelMs`, `toolsMs`, `verifyMs` |
| `stall` | `reason` (`idle`, `repeat`, `no-changes`), `step`, `at`, `message`, `handoff` |
| `pause` | `reason` (`checkpoint`, `stall`), `step`, `at`, `state` (`waiting`, `continued`, `rejected`) |
| `checkpoints` | how many checkpoints the run reached |
| `rolledBackTo` | the step of the last roll back |
| `runEndedAt` | when the model run ended (epoch ms) |

## For integration (API, MCP, README)

- Task options: `checkpointEvery` (`--checkpoint-every`), `stallSteps`
  (`--stall-steps`).
- A `history` call: `{ job, patch?, rollback?, dryRun? }`, returning the
  `--json` output: `{ job, workspace, steps: [TimelineStep & { diff }], control }`,
  or for a roll back `{ job, workspace, step, dryRun, applied, files, conflicts }`.
- Job summaries can expose `control.time`, `control.stall` and
  `control.pause`; `statusline` JSON has `etaMs`.
- README: the `history` command, the two task options, the stall settings
  and the ETA.
