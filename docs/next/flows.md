# Flows pack: flow files, tdd, fanout-split, judge, ping-pong

Five features that chain OpenCode jobs. They use the existing companion
subcommands (`task`, `apply`, `fanout`, `best-of`) through the `FlowHost`
service, so the task runner, the config schema and the API are unchanged.

| Feature | Subcommand | Slash command |
| --- | --- | --- |
| YAML workflows | `flow run\|validate <file.yml>` | `/opencode:flow` |
| TDD mode | `tdd --verify "<cmd>" <task>` | `/opencode:tdd` |
| Fanout that splits files | `fanout-split <goal>` | `/opencode:fanout-split` |
| Judge for best-of | `judge <best-of-id>` | `/opencode:judge` |
| Ping-pong loop | (Claude only) | `/opencode:ping-pong` + skill `opencode-ping-pong` |

## flow

```yaml
name: login            # optional
task: Add a login form # the goal every step works on
verify: npm test       # optional: the build's --verify and the verify step's default command
model: provider/model  # optional default model of the steps
steps:
  - step: plan         # read-only planner (plan agent)
    budget: { cost: 0.25, steps: 20 }
  - step: implement    # isolated build (--isolate); follows the plan
    model: provider/big
    retries: 2         # --verify-retries of the build, default 2
    budget: { cost: 1.5, timeout: 900 }
  - step: verify       # runs `command` (or the top-level verify) in the worktree
    command: npm test
  - step: review       # read-only reviewer; the answer must end with VERDICT: PASS
    model: other/model
    prompt: Look at security.
  - step: apply        # apply the worktree; `keep: true` keeps it
```

- Steps run in the order above, each at most once. `implement` is needed before
  `verify`, `review` and `apply`. Unknown keys are errors.
- `budget` keys become `--max-cost`, `--max-steps`, `--max-files`,
  `--max-lines` and `--timeout`; they apply to plan, implement and review.
- A failed step stops the flow and skips the rest. The build worktree stays
  until `apply <job>` or `discard <job>`.
- The YAML subset is parsed by `lib/yaml-lite.ts` (maps, lists, quoted and plain
  scalars, `{}` and `[]` on one line, `|` and `>` blocks, comments).
- `flow run <file> --dry-run` and `flow validate <file>` print the steps and run
  nothing. `--json` prints the report (`FlowReport`) or the parsed flow.
- Exit codes: 0 passed, 1 a step failed, 3 bad file or arguments.

## tdd

`tdd --verify "<cmd>" [--test-model m] [--model m] [--verify-retries n]
[--max-cost usd] [--apply] [--json] <task | --prompt-file f>`.

1. Red: a build task in an isolated worktree writes only tests. The verify
   command must fail; if it passes the run fails ("the tests pass before any
   code exists").
2. Green: the same session (`--resume-job`) writes the code with the failing
   output in its prompt and `--verify` retries. The verify command must pass.

Without `--apply` the changes wait in the worktree. Exit 0 or 1.

## fanout-split

`fanout-split [--dry-run] [--max-tasks n] [--planner-model m] [--model m]
[--verify cmd] [--apply] [--background] [--title t] <goal | --prompt-file f>`.

A read-only planner answers `{"tasks":[{"title","prompt","files":[...]}]}`.
Files are normalized; two tasks may not share a file, and a folder ending in
`/` claims everything under it. A refused plan goes back to the planner once
with the reason. The tasks run as one `fanout --tasks-file -` (each prompt ends
with "Change only these files: ..."). The exit code is the fanout's.

## judge

`judge <best-of-id> [--weights tests=5,size=2,rubric=3] [--rubric "<text>"]
[--rubric-model m] [--no-rubric] [--pick] [--json]`.

Candidates: completed, with changed files. Scores 0..1: `tests` (verify
passed), `size` (fewer changed lines), `rubric` (a read-only model scores each
patch 0..10 as JSON). A criterion with weight 0 or with no value in any
candidate is left out; a candidate without a value scores 0 there. Ties: smaller
diff, then lower number. `--pick` applies the winner like `best-of pick`.

## ping-pong

Markdown only: `commands/ping-pong.md` and `skills/opencode-ping-pong/SKILL.md`.
Claude plans and reviews, OpenCode builds (round 1 `--isolate`, later rounds
`--resume-job`), up to `--rounds` (default 3, at most 6), stopping when verify
and the review pass, when a finding repeats, or on the last round.

## For the integration (API and MCP)

Not exposed yet. Suggested surface:

- `flow(file | steps, { dryRun })` returning `FlowReport` (`core/flow-run.ts`);
  `runFlow(flow, workspace)` needs the `FlowHost` service.
- `tdd(task, { verify, testModel, model, verifyRetries, apply })`
  (`core/commands/tdd.ts`: `TddReport` is its JSON).
- `fanoutSplit(goal, { maxTasks, plannerModel, model, verify, apply, dryRun })`;
  `planSplit` and `fanoutTasks` in `core/commands/fanout-split.ts`.
- `judge(bestOfId, { weights, rubric, rubricModel, noRubric, pick })`; the
  scoring is pure (`core/domain/judge.ts`: `rankCandidates`, `parseWeights`).
- Option specs: `core/domain/flow-flags.ts`. Server APIs used: none beyond
  `task`, `apply`, `fanout` and `best-of`, so no capability is registered.

## Code map

`lib/yaml-lite.ts`, `core/domain/{flow,flow-flags,flow-prompts,split,judge}.ts`,
`core/services/FlowHost.ts` (the seam to the companion process, job worktrees and
shell commands; tests replace it), `core/flow-task.ts` (start a task and wait),
`core/flow-run.ts`, `core/flow-options.ts`, `core/commands/{flow,tdd,fanout-split,judge}.ts`.
