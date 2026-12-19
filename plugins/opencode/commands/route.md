---
description: Show how OpenCode models are routed, explain the model a task would get, set up a local model, and compare two review verdicts
argument-hint: '[status|explain <task>|stats|local [--configure] [--model <id>]|compare <job> <job>] [--json]'
disable-model-invocation: true
allowed-tools: Bash(sh:*)
---

Run the route command and return its output verbatim. Replace `<repo>` with the absolute path of the repository the user is working in (workspace settings change the routing).

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" route --cwd "<repo>" $ARGUMENTS
```

- No subcommand, or `status`, prints the routing settings: cheap-first, cheap and local models, review models by diff size, plan and build models, the fallback list, adaptive routing and the disagreement warning.
- `explain <task text>` says which model the task would get and why. Add `--plan-first`, `--approve` or `--cheap-first` to explain that mode.
- `stats` lists the recorded success rate of each model per task type. Adaptive routing reads it.
- `local` detects a local OpenAI-compatible server (llama.cpp on 8080, Ollama on 11434, LM Studio on 1234). With `--configure` it adds the server to `opencode.json` and sets `routing.localModel`; `--model <id>` picks the model.
- `compare <job> <job>` compares the verdicts of two reviews (or two reports that end with a verdict block) and warns when they disagree. It exits with code 1 on a disagreement.
- Settings: `/opencode:config --set routing.cheapModel=<provider/model>` (also `routing.cheapFirst`, `routing.localModel`, `routing.reviewSmallModel`, `routing.reviewLargeModel`, `routing.reviewLargeLines`, `routing.planModel`, `routing.buildModel`, `routing.fallback`, `routing.adaptive`, `routing.warnDisagreement`).
- Tasks: `--cheap-first` runs the cheap model, runs `--verify`, and moves up the `escalate` list only when verify fails; `--no-cheap-first` turns the setting off for one task.
