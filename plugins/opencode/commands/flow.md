---
description: Run a YAML flow of OpenCode steps (plan, implement, verify, review, apply), each with its own model and budget
argument-hint: 'run <file.yml> [--dry-run] [--json] | validate <file.yml> [--json]'
allowed-tools: Read, Write, AskUserQuestion, Bash(sh:*), Bash(git:*)
---

User request: $ARGUMENTS

Run a flow file with the companion. `<repo>` is the absolute path of the git repository; pass `--cwd "<repo>"`. A flow file is YAML:

```yaml
name: login
task: Add a login form with validation
verify: npm test
model: provider/default
steps:
  - step: plan
    budget: { cost: 0.25, steps: 20 }
  - step: implement
    model: provider/big
    retries: 2
    budget: { cost: 1.5, timeout: 900 }
  - step: verify
  - step: review
    model: other/model
  - step: apply
```

Steps run in this order, each at most once: `plan`, `implement`, `verify`, `review`, `apply`. `budget` keys: `cost` (USD), `steps`, `files`, `lines`, `timeout` (seconds). If the user gave no file, write one from the request in your scratchpad.

1. Check the file first: `sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" flow validate "<file>" --cwd "<repo>"`. Show its error and stop on exit 3.
2. Run it with a Bash timeout of 600000 ms. A flow can take long; run it in the background of your shell and read the output when it ends if the user wants other work done meanwhile:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" flow run "<file>" --cwd "<repo>"
```

3. Return the step list verbatim. When a step failed, the build stays in its worktree: the last line names `apply <job-id>` and `discard <job-id>`. Show `git -C "<repo>" worktree list` only if asked, and ask the user before you apply or discard.

`--dry-run` prints the steps with their model and limits and runs nothing. Exit codes: 0 every step passed, 1 a step failed, 3 bad file or arguments.
