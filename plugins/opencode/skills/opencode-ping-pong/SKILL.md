---
name: opencode-ping-pong
description: The ping-pong loop for /opencode:ping-pong - Claude plans, OpenCode builds in a worktree, Claude reviews the diff, and the build repeats until verify and review pass or the rounds run out.
user-invocable: false
allowed-tools: Skill Read Glob Grep Write AskUserQuestion Bash
---

# Ping-pong: Claude plans and reviews, OpenCode builds

One task, several rounds. Claude owns the plan and the review. OpenCode owns every file change. All build calls use the companion through `sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh"`; `<repo>` is the git repository and every call passes `--cwd "<repo>"`. Never put a prompt on a command line: write it to a file and pass `--prompt-file`.

## Setup

- `git -C "<repo>" status --short`. The build worktree starts at `HEAD`; uncommitted changes are not in it. If the status is not empty, ask once: continue from `HEAD`, or stop to commit.
- Rounds: `--rounds` from the arguments, else 3; never above 6. Verify command: `--verify`, else the project's test command; if none, ask once (a command, or `No verify command`).

## Round 1: plan

Read the code the task touches. Write `<scratchpad>/pp-plan.md` following the `opencode:opencode-prompting` skill: goal, numbered plan with files and changes, acceptance criteria, the verify command, and "Do not commit. Leave the changes uncommitted in the working tree."

## Each round: build

Round 1 starts a new isolated build. Later rounds continue the same session and the same worktree with the review findings as the prompt:

```bash
# round 1
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" task --background --isolate --cwd "<repo>" --title "ping-pong 1" --verify "<cmd>" --verify-retries 2 --prompt-file "<scratchpad>/pp-plan.md"
# round 2 and later: <job-id> is the job of the previous round
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" task --background --cwd "<repo>" --title "ping-pong <n>" --resume-job <job-id> --verify "<cmd>" --verify-retries 2 --prompt-file "<scratchpad>/pp-fix-<n>.md"
```

Wait with the loop of the `opencode:opencode-runtime` skill: `wait-and-result <job-id> --cwd "<repo>" --max-wait 570`, repeated while it exits 2 (up to 25 rounds). Exit 5 means OpenCode asks the user: show the question, ask the user, send exactly their answer with `answer`, then wait again. Exit 1 (build or verify failed after its retries) counts as a failed round: go to the review anyway with the failure in view. Exit 3 or 4: stop and report the error.

## Each round: check and review

1. Verify: run the verify command yourself in the worktree. All rounds share the worktree and branch of round 1. Find it with `git -C "<repo>" worktree list --porcelain` (the entry on `refs/heads/opencode/<round-1-job-id>`). Run it as `sh -c 'cd "<worktree>" && <cmd>'`: the command allows only `sh` and `git`, so a bare `npm test` or `cd` would stop to ask the user. Or read `verify` in the build report.
2. Diff: `git -C "<worktree>" status --short` and `git -C "<worktree>" diff <base>`, where `<base>` is `git -C "<repo>" merge-base HEAD opencode/<round-1-job-id>`. Read new untracked files too.
3. Review as Claude, against the plan and the acceptance criteria. Look for bugs, missing requirements, broken edge cases, unrelated changes. Ignore style.
4. Decide:
   - Pass: verify passed and nothing blocks. Stop the loop.
   - Fail and rounds are left: write `<scratchpad>/pp-fix-<n+1>.md` with only the blocking findings (file, line, what is wrong, what to do) and the failing verify output. Do not restate the whole plan. Do not fix them yourself. Next round.
   - Fail on the last round, or the same finding comes back twice in a row: stop (keep `<scratchpad>/pp-findings.md` with one `file: problem` line per finding of each round, and compare the new round with the last one); do not spend more rounds.

## Final report

Say, in plain short lines: rounds used out of the maximum, verify result, review result, the job ID, and the files changed. If it did not pass, list the findings that remain. Then ask once with `AskUserQuestion`: `Apply`, `Keep for later`, or `Discard`. Recommend `Apply` only when verify and review both passed.

- Apply: `sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" apply <job-id> --cwd "<repo>"` (writes nothing when files conflict).
- Discard: `sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" discard <job-id> --cwd "<repo>"`.

## Cost rules

- Keep each fix prompt short: findings only. OpenCode already has the plan in its session.
- Pass `--max-cost <usd>` on each build call when the user gave one; stop the loop when a call stops for its budget.
- Never start a new session between rounds; `--resume-job` keeps the worktree and context.
