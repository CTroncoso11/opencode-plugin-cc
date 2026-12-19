---
description: Solve a GitHub issue with OpenCode in an isolated worktree, then open a pull request with the report
argument-hint: '<issue number> [--repo <owner/name>] [--verify "<cmd>"] [--model <model|profile>]'
allowed-tools: Bash(sh:*), Bash(git:*), AskUserQuestion
---

Solve one GitHub issue: read it, build the fix in an isolated worktree, show the result, open a pull request.

Raw slash-command arguments:
`$ARGUMENTS`

Rules:

- `<repo>` is the absolute path of the git repository the user works in. Pass `--cwd "<repo>"` on every companion call.
- Call the companion only through `sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" <subcommand> ...`.
- OpenCode builds; you only run the steps below. Do not edit repository files yourself.
- GitHub is read through the `gh` CLI, or through the REST API with `GH_TOKEN` or `GITHUB_TOKEN`. Never print a token.

## 1. Read the issue

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" issue <number> --json --out "<scratchpad>/issue-<number>.md" --cwd "<repo>" [--repo <owner/name>]
```

Take `<number>` and `--repo` from the arguments. Exit 3: show the stderr line and stop. Show the issue title, labels and URL in one line. Choose the verify command: the user's `--verify`, else the project's test command (`npm test`, `pytest`, `go test ./...`, `cargo test`); if there is none, run without `--verify`.

## 2. Build in isolation

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" task --background --isolate --cwd "<repo>" --title "Issue #<number>: <title>" --tag issue --verify "<cmd>" --verify-retries 2 --prompt-file "<scratchpad>/issue-<number>.md"
```

Add `--model <model|profile>` only when the user gave one. Capture `<job-id>` from `OpenCode task started in background: <job-id>`, then wait with the waiting loop of the `opencode:opencode-runtime` skill (`wait-and-result <job-id> --cwd "<repo>" --max-wait 570`, Bash timeout 600000 ms, repeat while it exits 2, up to 25 rounds). Exit 5: show the `### Waiting for Input` block, ask the user, send their answer with `answer`, wait again.

## 3. Show the result

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" agent-result <job-id> --cwd "<repo>"
```

From the JSON show: `status`, `summary`, `files`, `verify`, `costUSD`. If `ok` is false, show `error`, offer `Discard` (`discard <job-id>`) and stop.

## 4. Decide

Use `AskUserQuestion` once. Recommend `Open pull request` only when `verify.state` is `passed` (or there is no verify).

- `Open pull request`: `sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" open-pr <job-id> --issue <number> --cwd "<repo>"`. It commits the worktree, pushes `opencode/<job-id>` to `origin` and opens the pull request with the report as body. Show its output. Add `--draft` when the user asks.
- `Show diff first`: run `git -C "<worktree.path>" diff --stat HEAD`, then ask again.
- `Keep for later`: change nothing; give the job ID, and the `open-pr` and `discard` commands.
