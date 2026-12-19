---
description: Set up a scheduled OpenCode task (nightly dependency update, weekly flaky-test hunt) with cron, systemd, schtasks or Claude Code
argument-hint: '[list|deps-update|flaky-hunt] [--scheduler cron|systemd|schtasks|claude] [--at HH:MM] [--day mon..sun] [--verify "<cmd>"] [--model <model>] [--max-cost <usd>]'
disable-model-invocation: true
allowed-tools: Bash(sh:*)
---

Prepare a scheduled OpenCode task and show how to install it. Replace `<repo>` with the absolute path of the repository the user is working in.

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" schedule --cwd "<repo>" $ARGUMENTS
```

- Without a preset, or with `list`, it lists the presets.
- It writes the prompt and a launcher script into the workspace's state folder and prints the install commands. It installs nothing: show the output verbatim and let the user run the install commands.
- Each scheduled run starts an isolated background job tagged `scheduled`; the changes wait in a worktree until the user applies them. See the runs with `/opencode:status --tag scheduled`.
- The default scheduler is `schtasks` on Windows and `cron` elsewhere. `claude` prints a recipe for Claude Code's own scheduling, which lives only in that session, fires while it is idle, and expires after 30 days when recurring.
