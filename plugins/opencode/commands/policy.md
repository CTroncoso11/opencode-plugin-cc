---
description: Show the team policy and approval rules, check paths against them, and export or verify a signed audit log
argument-hint: 'show | check <path...> | export [--out <file>] [--since <YYYY-MM-DD>] [--until <YYYY-MM-DD>] [--all] | verify [<file>] [--public-key <file>] [--all] [--json]'
disable-model-invocation: true
allowed-tools: Bash(sh:*)
---

Run the policy command and return output verbatim. Replace `<repo>` with the absolute path of the repository the user is working in.

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" policy --cwd "<repo>" $ARGUMENTS
```

- `show` (the default) lists the team file, the setting paths the team enforces, and the approval rules in force.
- `check <path...>` says what the approval rules do with each path: `ask`, `deny` or `allow`.
- `export` writes the audit log as a signed hash chain: to `--out <file>`, or to the output without it. `--since` and `--until` limit the days; `--all` adds every workspace; `--key <file>` signs with your own Ed25519 private key.
- `verify <file>` checks the chain and the signature offline. Without `--public-key` it only proves the file was not changed after it was signed with the key inside it.
- `verify` without a file checks the live audit log of the repository (`--all`: of every workspace) for lines that were changed, removed or added outside the plugin. It exits 1 when it finds one.
