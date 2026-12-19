---
description: Show what an OpenCode job changed, or open it in VS Code
argument-hint: '<job> [--open] [--out <file>] [--json]'
disable-model-invocation: true
allowed-tools: Bash(sh:*)
---

Run the diff command and return output verbatim. Replace `<repo>` with the absolute path of the repository the user is working in.

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" diff --cwd "<repo>" $ARGUMENTS
```

- Without `--open` it prints the job's patch. With `--open` it saves the patch (to `--out`, or to the job's state folder) and opens it with the `code` command of VS Code.
- An isolated job shows its worktree; a job that ran in the workspace shows the files it changed between its snapshots. Snapshots can be gone after `git gc`; the command then says so.
