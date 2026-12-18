# Plan first, verify, cross-review

Read it for `--plan-first`, `--verify` or `crossReview`.

## Plan first, then approve

`--plan-first` runs the task with the read-only `plan` agent and a planning prompt. The job completes with the plan as output, and the report ends with `### Plan awaiting approval`. Nothing was changed.

1. Return the report verbatim, then use `AskUserQuestion` once: `Approve`, `Revise` (the user gives feedback) or `Drop`.
2. `Approve`: continue the same session with the `build` agent. Notes are optional words after the job ID (or `--prompt-file`):

   ```bash
   sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" approve <plan-job-id> --background [notes]
   ```

   Then wait for the new task ID. `approve <plan-job-id> --wait [--max-wait <s>]` blocks like `run` (default 570 s, at most 590). Plain `approve` without either flag runs the build in the foreground with no time cap; do not use it from a Bash call. The approval inherits the plan job's flags (`--verify`, `--verify-retries`, `--model`, limits, an isolated worktree, `--cwd`); `approve` may override `--model`, `--verify` and `--verify-retries`, each alone. `task --resume-job <plan-job-id> --approve [notes]` does the same.
3. `Revise`: `task --resume-job <plan-job-id> --plan-first --prompt-file <feedback file>` sends the feedback in the same session. The earlier plan can then no longer be approved; approve the new plan job.

A plan is approved once; `approve` refuses a second approval unless the first build failed or was cancelled, and refuses while another job uses the plan's session.

## Verify and retries

`--verify "<cmd>"` runs a shell command in the `--cwd` folder (inside the isolated worktree when the job has one) after OpenCode finishes: `sh -c` (Git Bash on Windows), else the platform shell, with `CI=1`, for at most 15 minutes (`OPENCODE_VERIFY_TIMEOUT_MS`). `--verify-retries <n>` (0-10, default 0) sends a failing command's output back to the same session, up to `n` times, and runs it again. The fix-up turns use `commandModels.verify` when set, else the task's model. Retries need an agent that can edit: `--agent plan` with `--verify-retries` is refused. The job stays `running` until verify and its retries end. It fails when the command still fails; the report has a `### Verify` section. Verify is skipped for a `--plan-first` plan and runs for its approval.

## Cross-review

With the `crossReview` setting on (`config --set crossReview=true`, or `--scope workspace`), the plugin's hooks tell Claude once per job to review the diff of a finished OpenCode write job that changed files. Review that diff against the request and report findings to the user; do not fix anything unless the user asks.
