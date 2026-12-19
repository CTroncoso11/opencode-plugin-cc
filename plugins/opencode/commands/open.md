---
description: Open an OpenCode job's session in the OpenCode app (opencode://session/<id>)
argument-hint: '<job> [--print] [--json]'
disable-model-invocation: true
allowed-tools: Bash(sh:*)
---

Run the open command and return output verbatim. Replace `<repo>` with the absolute path of the repository the user is working in.

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" open --cwd "<repo>" $ARGUMENTS
```

- `<job>` is an ID, a unique prefix, `last`, `@running`, `@failed`, `@completed`, `@cancelled`, `@latest-<type>` or `@<name>`. Without one, tell the user to pass one (see `/opencode:status`) and run nothing.
- It opens the link `opencode://session/<session id>` with the system's default handler. `--print` only prints the link.
