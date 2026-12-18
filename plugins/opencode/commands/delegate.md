---
description: Delegate investigation, implementation, or follow-up work directly to OpenCode
argument-hint: "[--background|--wait] [--summary|--full] [--no-questions|--unattended] [--resume|--resume-job <task-id>|--fresh] [--model <provider/model|profile>] [--escalate[=<profiles>]] [--agent <build|plan>] [--title <text>] [--name <name>] [--tag <tag>]... [--recipe <name>] [--file <path>]... [--notify] [--plan-first] [--verify \"<cmd>\" [--verify-retries <n>]] [--isolate] [--allow-path <glob>]... [--allow-protected] [--allow-secrets] [--max-cost <usd>] [--max-steps <n>] [--max-files <n>] [--max-lines <n>] [--timeout <duration>] [what OpenCode should investigate, solve, or continue]"
allowed-tools: Skill Read AskUserQuestion Bash
---

User request: $ARGUMENTS

Give OpenCode the user's request and the context needed to carry it out. If the request refers to an earlier plan, fix, or decision, include that material inline or reference its existing artifact.

Reference existing artifacts (plans, specs, issues, commits, diffs) by path or URL instead of duplicating their contents. Include context not captured in those artifacts. Redact sensitive information.

Ask for a missing request or ambiguous required context before dispatching.

Invoke `Skill` with `skill: "opencode:opencode-runtime"` and follow its direct dispatch and waiting flow. The skill runs inline and resolves plugin paths without creating a subagent. Write the prepared prompt to a file and pass it with `--prompt-file`, with the user's routing flags separately, and always pass `--cwd` with the repository's absolute path. Default to foreground waiting (one blocking `run` call) unless `--background` was requested. Pass `--summary` or `--full` through unchanged.

Pass `--isolate`, `--allow-path '<glob>'` (once per glob, in single quotes so the shell does not expand it), `--allow-protected` and `--allow-secrets` through unchanged when the user gives them. Never add `--allow-secrets` or `--allow-protected` on your own: if the companion stops with a secrets or protected-path message, show it to the user and let them decide.

Pass `--plan-first`, `--verify "<cmd>"` and `--verify-retries <n>` through unchanged. When the report ends with `### Plan awaiting approval`, follow the plan approval steps of the `opencode-runtime` skill.

Return the companion's terminal OpenCode report verbatim, without commentary. For an isolated task, after the report ask the user whether to apply the changes (`/opencode:undo apply <task-id>`) or discard them (`/opencode:undo discard <task-id>`). If OpenCode is missing or unauthenticated, direct the user to `/opencode:setup`.
