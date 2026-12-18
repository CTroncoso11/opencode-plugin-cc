---
description: Show, fill or clear the pool of ready OpenCode job worktrees (worktreePool.size)
argument-hint: '[status|fill|clear] [--json]'
disable-model-invocation: true
allowed-tools: Bash(sh:*)
---

Run the pool command and return its output verbatim. Replace `<repo>` with the absolute path of the repository the user is working in.

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" pool --cwd "<repo>" $ARGUMENTS
```

- The pool is off until `worktreePool.size` is above 0 (`/opencode:config --set worktreePool.size=2 --scope workspace`).
- `status` (the default) shows how many worktrees are ready. `fill` creates them now; jobs also refill the pool in the background after they take one. `clear` removes them all.
- `--isolate`, `fanout` and `best-of` take a ready worktree when there is one, so they start without a full checkout. The repository's `node_modules` is linked into each pooled worktree when git ignores it there.
