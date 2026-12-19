---
description: Claude plans, OpenCode builds, Claude reviews, repeat until verify and review pass, with a maximum number of rounds
argument-hint: '[--rounds <n>] [--verify "<cmd>"] [--model <model|profile>] [--max-cost <usd>] <what to build>'
allowed-tools: Read, Glob, Grep, Write, Skill, AskUserQuestion, Bash(sh:*), Bash(git:*)
---

Run the ping-pong loop for this request, following the `opencode:opencode-ping-pong` skill.

Raw slash-command arguments:
`$ARGUMENTS`

Defaults: `--rounds 3` (1 to 6), the verify command from `--verify` or the project's test command, no model flag (the user's default model). Pass `--model` and `--max-cost` to every build call when given.

The skill has the loop, the review format, the round limit and the stop rules. Do the plan and the review yourself; OpenCode only builds. Do not edit repository files. Finish with the final report the skill describes and ask the user before `apply` or `discard`.
