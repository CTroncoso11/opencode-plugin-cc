---
description: Save an OpenCode job's prompt as a reusable recipe
argument-hint: '<job> <recipe-name> [--global] [--force] [--json]'
disable-model-invocation: true
allowed-tools: Bash(sh:*)
---

Run the save-recipe command and return output verbatim. Replace `<repo>` with the absolute path of the repository the user is working in.

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" save-recipe --cwd "<repo>" $ARGUMENTS
```

- The recipe keeps the job's prompt, model and agent. Run it later with `/opencode:delegate --recipe <recipe-name> <task>`; the new task text goes where `{{task}}` is, or after the prompt.
- It is saved for this workspace; `--global` saves it for every workspace. `--force` replaces a recipe with the same name (built-in ones included).
- If the job or the name is missing, tell the user and run nothing.
