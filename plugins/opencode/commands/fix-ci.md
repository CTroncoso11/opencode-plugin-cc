---
description: Read the CI annotations of a failed GitHub Actions run and let OpenCode fix the failing tests in an isolated worktree
argument-hint: '[--run <id>] [--branch <name>] [--repo <owner/name>] [--verify "<cmd>"] [--model <model|profile>]'
allowed-tools: Bash(sh:*), Bash(git:*), AskUserQuestion
---

Fix a failed CI run: read the failed jobs and their annotations, build the fix in an isolated worktree, show it, apply it or open a pull request.

Raw slash-command arguments:
`$ARGUMENTS`

Rules:

- `<repo>` is the absolute path of the git repository the user works in. Pass `--cwd "<repo>"` on every companion call.
- Call the companion only through `sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" <subcommand> ...`.
- OpenCode builds; you only run the steps below. Do not edit repository files yourself.
- GitHub is read through the `gh` CLI, or through the REST API with `GH_TOKEN` or `GITHUB_TOKEN`. Never print a token.

## 1. Read the failed run

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" fix-ci --json --out "<scratchpad>/fix-ci.md" --cwd "<repo>" [--run <id>] [--branch <name>] [--repo <owner/name>]
```

Without `--run` it takes the latest failed run of the current branch (or `--branch`). Exit 4: no failed run; say so and stop. Show the run URL and the failed jobs with their annotation counts. Choose the verify command: the user's `--verify`, else the project's test command; if there is none, run without `--verify`.

## 2. Build in isolation

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" task --background --isolate --cwd "<repo>" --title "Fix CI run <run id>" --tag ci --verify "<cmd>" --verify-retries 2 --prompt-file "<scratchpad>/fix-ci.md"
```

Add `--model <model|profile>` only when the user gave one. Wait for the job exactly as the `/opencode:issue` command does (waiting loop of the `opencode:opencode-runtime` skill, up to 25 rounds, answer exit 5 with the user's answer).

## 3. Show the result and decide

Run `sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" agent-result <job-id> --cwd "<repo>"` and show `status`, `summary`, `files`, `verify` and `costUSD`. If `ok` is false, show `error` and offer `Discard`. Otherwise use `AskUserQuestion` once; recommend `Apply` only when `verify.state` is `passed` (or there is no verify):

- `Apply`: `apply <job-id> --cwd "<repo>"`, then suggest committing and pushing so CI runs again.
- `Open pull request`: `open-pr <job-id> --cwd "<repo>"` (commits the worktree, pushes `opencode/<job-id>`, opens the pull request).
- `Discard`: `discard <job-id> --cwd "<repo>"`.
