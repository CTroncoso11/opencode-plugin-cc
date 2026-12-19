---
description: Score the candidates of a best-of run by tests, diff size and a model-checked rubric, and optionally apply the winner
argument-hint: '<best-of-id> [--weights tests=5,size=2,rubric=3] [--rubric "<text>"] [--rubric-model <model>] [--no-rubric] [--pick] [--json]'
allowed-tools: Read, AskUserQuestion, Bash(sh:*), Bash(git:*)
---

User request: $ARGUMENTS

`<repo>` is the absolute path of the git repository; pass `--cwd "<repo>"`. The best-of run must be finished (`/opencode:best-of` and `wait-and-result`).

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" judge <best-of-id> --cwd "<repo>" [flags]
```

Each completed candidate that changed files gets scores from 0 to 1: `tests` (its verify command passed), `size` (fewer changed lines is better) and `rubric` (a read-only model scores every patch from 0 to 10; the default rubric is correctness, edge cases, style, nothing unrelated). The total is the weighted average of the criteria that have a value. A criterion no candidate has a value for, such as tests without `--verify`, is left out.

Return the ranking verbatim. Without `--pick` nothing is applied: ask the user before you run `best-of pick <best-of-id> <n>`, or run the command again with `--pick`. The rubric costs one OpenCode call; `--no-rubric` skips it.

Exit codes: 0 ranked (and applied, with `--pick`), 1 the pick conflicted, 3 bad arguments or nothing to judge.
