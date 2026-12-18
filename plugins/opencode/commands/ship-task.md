---
description: Ship a task end to end - Claude plans, OpenCode builds in an isolated worktree with verification, a second model reviews, you approve apply or discard
argument-hint: '[--verify "<cmd>"] [--verify-retries <n>] [--model <model|profile>] [--review-model <model|profile>] <what to build>'
allowed-tools: Read, Glob, Grep, Write, Skill, AskUserQuestion, Bash(sh:*), Bash(git:*)
---

Ship one task through the full flow: plan, isolated build, verify, cross-model review, diff, user decision.

Raw slash-command arguments:
`$ARGUMENTS`

Rules:

- `<repo>` is the absolute path of the git repository the user works in. Pass `--cwd "<repo>"` on every companion call.
- Call the companion only through `sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" <subcommand> ...`. Never put the prompt on a command line; write it to a file and pass `--prompt-file`.
- OpenCode builds; you plan, check and report. Do not edit repository files yourself at any step, and do not fix review findings unless the user asks.
- Ask the user only where a step below says so.

## 1. Check the repository

- Run `git -C "<repo>" rev-parse --show-toplevel`. If it fails, stop: ship-task needs a git repository.
- Run `git -C "<repo>" status --short`. The isolated worktree starts from `HEAD`; uncommitted changes are not copied into it. If the status is not empty, use `AskUserQuestion` once: `Continue from HEAD (Recommended)` or `Stop so I can commit first`.

## 2. Plan (Claude)

Read the code the task touches (Read, Glob, Grep; `git` for history). Write the build prompt to `<scratchpad>/ship-task-plan.md` following the `opencode:opencode-prompting` skill:

- the goal in one or two sentences and the user's constraints;
- a numbered plan: files to change and the change in each;
- acceptance criteria, including the verify command below;
- "Do not commit. Leave the changes uncommitted in the working tree."

Choose the verify command: the user's `--verify`, else the project's test command (for example `npm test` when `package.json` has a `test` script, `pytest`, `go test ./...`, `cargo test`). If you cannot find one, use `AskUserQuestion` once: the command you would suggest, or `No verify command`. Retries: `--verify-retries` from the arguments, else `2`.

## 3. Build in isolation (OpenCode)

Start the job (add `--model <model|profile>` only when the user gave one; leave out `--verify` and `--verify-retries` when there is no verify command):

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" task --background --isolate --cwd "<repo>" --title "<short title>" --verify "<cmd>" --verify-retries <n> --prompt-file "<scratchpad>/ship-task-plan.md"
```

Capture `<job-id>` from `OpenCode task started in background: <job-id>`, then wait with the waiting loop of the `opencode:opencode-runtime` skill: `wait-and-result <job-id> --cwd "<repo>" --max-wait 570`, Bash timeout 600000 ms, repeated while it exits 2, up to 25 rounds (about 4 hours, the default job timeout; each verify attempt may add up to 15 minutes).

- Exit 0: go to step 4.
- Exit 5 (OpenCode asks a question or needs a permission): show the `### Waiting for Input` block, ask the user with `AskUserQuestion`, send exactly their answer with `answer <job-id> --cwd "<repo>" "<answer>"` (see "Answering OpenCode" in the runtime skill), then wait again. Never answer for the user.
- Exit 1 (job failed, for example verify still failing after the retries): show the report verbatim, then go to step 6 with `Discard` recommended. The report still names `apply` for the worktree; offer it only as a choice after the user has seen the diff.
- Exit 2 after the last round: stop waiting. Tell the user the job ID, that the build may still run, and the commands `/opencode:status <job-id>`, `/opencode:result <job-id>` and `/opencode:cancel <job-id>`. Do not start the build again.
- Exit 3 or 4: report `ERROR: ship-task could not start OpenCode (<stderr line>)` and stop.

## 4. Review with a different model

Find the job's worktree: in `git -C "<repo>" worktree list --porcelain`, the `worktree <path>` entry whose `branch` line is `refs/heads/opencode/<job-id>`. Its base is `git -C "<repo>" merge-base HEAD opencode/<job-id>`.

Choose the review model, in this order: `--review-model`; `settings.commandModels.review` from `sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" config --json --cwd "<repo>"`; a profile named `review` in `settings.profiles`. Compare it with the `Model` line of the build report. If none is set or it is the same model, use `AskUserQuestion` once: name another model or profile (the `models` subcommand lists them, when available), or `Review with the same model`.

Run the review in the worktree:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" review --wait --cwd "<worktree path>" --scope working-tree --model "<review model>"
```

If `git -C "<worktree path>" status --short` is empty but the branch has commits, use `--base <base>` instead of `--scope working-tree`.

## 5. Show the result

Show, in this order:

1. the build report from step 3, verbatim;
2. the review output from step 4, verbatim;
3. the diff: `git -C "<worktree path>" status --short` and `git -C "<worktree path>" diff --stat <base>`; add the full `git -C "<worktree path>" diff <base>` when it is under about 300 lines, and the content of new untracked files when they are small.

Then add at most five lines of your own: whether verify passed, the review's blocking findings, and anything in the diff that the plan did not ask for.

## 6. Decide

Use `AskUserQuestion` once with three options. Recommend `Apply` only when verify passed (or there was no verify command) and the review found nothing blocking; otherwise recommend `Keep for later` or `Discard`.

- `Apply`: `sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" apply <job-id> --cwd "<repo>"`. It writes the changes to the repository's working tree only when every file applies cleanly; on conflicts it writes nothing and lists the files. Show its output verbatim.
- `Discard`: `sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" discard <job-id> --cwd "<repo>"`.
- `Keep for later`: change nothing; tell the user the job ID, the worktree path, and the `apply` and `discard` commands.

Do not commit for the user. After `Apply`, suggest reviewing `git diff` and committing.
