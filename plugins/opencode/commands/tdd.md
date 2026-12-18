---
description: Test-driven build - OpenCode writes the tests first and they must fail, then writes the code and they must pass
argument-hint: '--verify "<test cmd>" [--model <model>] [--test-model <model>] [--verify-retries <n>] [--max-cost <usd>] [--apply] [what to build]'
allowed-tools: Read, Write, Bash(sh:*), Bash(git:*)
---

User request: $ARGUMENTS

`<repo>` is the absolute path of the git repository; pass `--cwd "<repo>"`. The command needs `--verify "<test command>"`: use the user's, else the project's test command (for example `npm test`). If you cannot find one, ask the user once.

1. Write the task to a file in your scratchpad: the behavior wanted, and what the tests must check. Do not put the prompt on the command line.
2. Run, with a Bash timeout of 600000 ms, passing the user's flags unchanged:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" tdd --cwd "<repo>" --verify "<cmd>" --prompt-file "<scratchpad>/tdd-task.md" [flags]
```

The red phase builds only tests in an isolated worktree, and the verify command must fail. The green phase continues the same session, writes the code, and the verify command must pass. A red phase whose tests already pass fails: they do not test the new behavior. `--test-model` picks another model for the tests.

3. Return the output verbatim. On success the changes wait in the worktree: without `--apply`, ask the user before `apply <job-id>` or `discard <job-id>`. On a failure, name the phase and offer `discard <job-id>`.

Exit codes: 0 both phases passed, 1 a phase failed, 3 bad arguments.
