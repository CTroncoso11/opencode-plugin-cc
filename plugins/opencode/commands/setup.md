---
description: Check whether the local OpenCode CLI is ready and optionally toggle the stop-time review gate
argument-hint: '[--enable-review-gate|--disable-review-gate]'
allowed-tools: Bash(sh:*), Bash(npm:*), Bash(brew:*), Bash(curl:*), AskUserQuestion
---

Run, replacing `<repo>` with the absolute path of the repository the user is working in (the review gate setting belongs to that workspace):

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" setup --json --cwd "<repo>" $ARGUMENTS
```

If the result says OpenCode is unavailable:
- Use `AskUserQuestion` exactly once to ask whether Claude should install OpenCode now.
- Put the install option first and suffix it with `(Recommended)`.
- Use these two options:
  - `Install OpenCode (Recommended)`
  - `Skip for now`
- If the user chooses install, run:

```bash
npm install -g @opencode/cli
```

- Then rerun:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" setup --json --cwd "<repo>" $ARGUMENTS
```

If OpenCode is already installed:
- Do not ask about installation.

Output rules:
- Present the final setup output to the user.
- If installation was skipped, present the original setup output.
- If OpenCode is installed but no provider is configured, guide the user to open OpenCode and run `/connect` to sign in.
- When the user enables the review gate, mention its settings: the gate skips the OpenCode review when the working tree and HEAD are unchanged since the last allowed stop, or (before any gated review) when git shows no uncommitted change and HEAD has not moved since the gate was enabled; a turn that commits its changes is reviewed. Turn the skip off with `config --set gate.skipUnchanged=false`. Pick a cheap gate model with `config --set gate.model=<provider/model|profile>` (else `commandModels.gate`, then the default model). A gate model the server does not list falls back to the next model in that order, then to the OpenCode default model, so it never blocks every stop.
