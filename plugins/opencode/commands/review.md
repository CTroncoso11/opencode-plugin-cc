---
description: Run an OpenCode code review against local git state
argument-hint: '[--wait|--background] [--summary|--full] [--base <ref>] [--scope auto|working-tree|branch|staged] [--focus "<text>"] [--adversarial] [--no-cache] [--model <provider/model|profile>] [--title <text>] [--name <name>] [--tag <tag>]... [--notify]'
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
  - For staged review (`--scope staged`), use `git diff --shortstat --cached`.
  - For working-tree review, start with `git status --short --untracked-files=all`.
  - For working-tree review, also inspect both `git diff --shortstat --cached` and `git diff --shortstat`.
  - For base-branch review, use `git diff --shortstat <base>...HEAD`.
  - Treat untracked files or directories as reviewable work even when `git diff --shortstat` is empty.
  - Only conclude there is nothing to review when the relevant working-tree status is empty or the explicit branch diff is empty.
  - Recommend waiting only when the review is clearly tiny, roughly 1-2 files total and no sign of a broader directory-sized change, and `--adversarial` is not set (it runs a second review).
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
- Review targets: `--scope auto` (default: the working tree when it has changes, else the branch diff against the detected base), `working-tree`, `branch`, `staged` (only `git diff --cached`), or `--base <ref>` for a branch diff (a ref git cannot resolve is rejected with exit code 3 before any session starts). When OpenCode detects no base branch, a local `main` or `master` branch is used. When no base branch is usable (none found, or the current branch is the base), the review falls back to the working tree and the report says so in a `Note:` line. When git shows no change in the target, the report says `Nothing to review` and no OpenCode session runs.
- `--focus "<text>"` steers the review to one concern. Every review runs the companion's review prompt on the plan agent and ends with a `Verdict` line (approve or needs-attention, with file:line). With `routing.fallback`, a rate limit or an outage moves the review to the next model.
- `--adversarial` runs a second review that challenges the changes and the first review. Its model is the `adversarial` profile (`config --set profiles.adversarial=<provider/model>`), else the first `escalate` profile with a different model, else the review's own model. The report adds `## Adversarial Review` and the adversarial model and session. If the second review fails, the first review is kept and the report adds `Adversarial Review: failed: <reason>`; that review is not cached.
- The same changes, target, model, focus and adversarial model reuse the last review (the report shows `Review Cache: hit` and nothing is sent to OpenCode). `--no-cache` forces a fresh review.
- Free text (positional or `--prompt-file`) is rejected with exit code 3; use `--focus`. For a review with fully custom instructions, use `/opencode:delegate --agent plan`.
- `--name <name>` and `--tag <tag>` (repeatable) label the job for `@<name>` references and `status --name/--tag`.
- `--title <text>` names the review job in status, the report and notifications; `--notify` shows a desktop notification when the review ends. Both are forwarded unchanged with the other arguments.
- Always pass `--cwd "<repo>"`, where `<repo>` is the absolute path of the repository the user is working in. The Bash tool's working directory may be a different folder.
- `--summary` prints a short report and writes the full one to the file named in its `Full Report` line; `--full` overrides a `reportMode: "summary"` setting. Pass them through unchanged.

Foreground flow:
- Run:
```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" review --cwd "<repo>" $ARGUMENTS
```
- Return the command stdout verbatim, exactly as-is. It is the `## Job:` report (status, agent, model, duration, OpenCode session, files changed, and review cache or adversarial lines when they apply) followed by the review.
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
