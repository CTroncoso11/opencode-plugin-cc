---
description: Run an OpenCode code review against local git state
argument-hint: '[--wait|--background] [--base <ref>] [--scope auto|working-tree|branch] [--model <provider/model>] [--title <text>] [--notify]'
disable-model-invocation: true
allowed-tools: Read, Glob, Grep, Bash(sh:*), Bash(git:*), AskUserQuestion
---

Run an OpenCode review through the shared built-in reviewer.

Raw slash-command arguments:
`$ARGUMENTS`

Core constraint:
- This command is review-only.
- Do not fix issues, apply patches, or suggest that you are about to make changes.
- Your only job is to run the review and return OpenCode's output verbatim to the user.

Execution mode rules:
- If the raw arguments include `--wait`, do not ask. Run the review in the foreground.
- If the raw arguments include `--background`, do not ask. Run the review in a Claude background task.
- Otherwise, estimate the review size before asking:
  - For working-tree review, start with `git status --short --untracked-files=all`.
  - For working-tree review, also inspect both `git diff --shortstat --cached` and `git diff --shortstat`.
  - For base-branch review, use `git diff --shortstat <base>...HEAD`.
  - Treat untracked files or directories as reviewable work even when `git diff --shortstat` is empty.
  - Only conclude there is nothing to review when the relevant working-tree status is empty or the explicit branch diff is empty.
  - Recommend waiting only when the review is clearly tiny, roughly 1-2 files total and no sign of a broader directory-sized change.
  - In every other case, including unclear size, recommend background.
  - When in doubt, run the review instead of declaring that there is nothing to review.
- Then use `AskUserQuestion` exactly once with two options, putting the recommended option first and suffixing its label with `(Recommended)`:
  - `Wait for results`
  - `Run in background`

Argument handling:
- Preserve the user's arguments exactly.
- Do not strip `--wait` or `--background` yourself.
- Do not add extra review instructions or rewrite the user's intent.
- The companion script parses `--wait` and `--background`, but Claude Code's `Bash(..., run_in_background: true)` is what actually detaches the run.
- `--title <text>` names the review job in status, the report and notifications; `--notify` shows a desktop notification when the review ends. Both are forwarded unchanged with the other arguments.
- `/opencode:review` is native-review only. It does not support staged-only review, unstaged-only review, or extra focus text (positional or `--prompt-file`); the companion rejects them with exit code 3.
- Always pass `--cwd "<repo>"`, where `<repo>` is the absolute path of the repository the user is working in. The Bash tool's working directory may be a different folder.
- For a review with custom instructions, use `/opencode:delegate --agent plan`.

Foreground flow:
- Run:
```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" review --cwd "<repo>" $ARGUMENTS
```
- Return the command stdout verbatim, exactly as-is. It is the `## Job:` report (status, agent, model, duration, OpenCode session, files changed) followed by the review.
- Exit code 0 means the review completed; 1 means it failed (the report shows the error); 3 means bad arguments (one line on stderr).
- Do not paraphrase, summarize, or add commentary before or after it.
- Do not fix any issues mentioned in the review output.

Background flow:
- Launch the review with `Bash` in the background:
```typescript
Bash({
  command: `sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" review --cwd "<repo>" $ARGUMENTS`,
  description: "OpenCode review",
  run_in_background: true
})
```
- Do not call `BashOutput` or wait for completion in this turn.
- After launching the command, tell the user: "OpenCode review started in the background. Check `/opencode:status` for progress."
