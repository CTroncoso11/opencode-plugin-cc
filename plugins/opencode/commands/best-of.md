---
description: Run one OpenCode task on 2 to 5 models or profiles in separate git worktrees, compare them, and apply the one the user picks
argument-hint: '--models <a,b[,c]> [--verify "<cmd>"] [--setup "<cmd>"] [--base <ref>] [--background] [other task flags] <what to build>'
allowed-tools: Read, Write, AskUserQuestion, Bash(sh:*), Bash(git:*)
---

User request: $ARGUMENTS

`best-of` runs the same task once per model or profile, each in its own git worktree from `HEAD` (or `--base <ref>`), and compares the results: changed files and lines, verify result, cost, tokens and duration. Ask for `--models` (2 to 5 models or profile names; two that resolve to the same model are an error) when it is missing; `config --cwd "<repo>"` lists the profiles.

A worktree has only committed files: no uncommitted changes and no ignored files such as `node_modules` or `.env`. When the task or `--verify` needs them, add `--setup "<cmd>"` (for example `--setup "npm ci"`).

1. Write the prompt, with the context it needs, to `<scratchpad>/best-of-prompt.md`.
2. Run, with a Bash timeout of 600000 ms, replacing `<repo>` with the absolute repository path and passing the user's flags unchanged:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" best-of --cwd "<repo>" --models <a,b> --prompt-file "<scratchpad>/best-of-prompt.md" [flags]
```

   The candidates run under a detached coordinator; stopping this command never stops them. The command waits at most 570 s (`--max-wait <s>`). Exit 2 means it still runs: wait with `sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" wait-and-result <best-of-id> --cwd "<repo>" --max-wait 570` while it exits 2. With `--background` it returns at once; wait the same way.
3. Return the `## Job:` report verbatim. Show a candidate's diff with `best-of diff <best-of-id> <n>` when the user wants to see it.
4. Use `AskUserQuestion` once: one option per completed candidate with changes, plus `Discard all`. Never pick without the user's choice.
   - A candidate: `best-of pick <best-of-id> <n> --cwd "<repo>"` applies it to the working tree and removes every candidate worktree. A conflict writes nothing.
   - `Discard all`: `best-of discard <best-of-id> --cwd "<repo>"`.

Exit codes: 0 every candidate completed; 1 a candidate failed; 2 still running; 3 bad arguments, not a git repository or no commits. `pick`, `diff` and `discard` exit 2 while a candidate still runs. `cancel <best-of-id>` stops the candidates and keeps their worktrees. If OpenCode is missing or unauthenticated, direct the user to `/opencode:setup`.
