# Policy pack

Three features: approval rules per path, a team file in the repository, and a
signed audit export. Slash command: `/opencode:policy`; subcommand `policy`.

## Approval rules per path

`approvalRules` is a list of `{ path, action }`, `action` being `ask`, `deny`
or `allow`. Set it with `config --set approvalRules '[...]'`, or in the team
file.

```json
[
  { "path": "migrations/**", "action": "ask" },
  { "path": "infra/**", "action": "deny" },
  { "path": "migrations/seed/**", "action": "allow" }
]
```

- Every write run (`task`, `run`, `followup`, `fanout`, `best-of`, `queue`) puts
  the rules on its OpenCode session as `edit` permission rules, in the order of
  the list; the last matching rule wins, as in OpenCode.
- `ask`: an edit under the path waits for an answer. The job stops with
  "waiting" (exit 5); answer with `/opencode:answer`.
- Paths follow `--allow-path`: a name without `/` matches at any depth, `dir/**`
  covers the folder, `./name` anchors at the workspace root.
- The protected paths (`protectedPaths`, such as `migrations/`) stay last, so a
  `deny` there still wins unless the run has `--allow-protected`.
- A run limited with `--allow-path` leaves `allow` rules out, so they cannot
  lift the limit. `ask` and `deny` still apply.
- Read-only runs (plan agent) get no approval rules. A later run in the same
  session replaces the rules of the earlier run; an empty list removes them.
- Only the `edit` permission is covered, not shell commands.
- `policy check <path...>` shows the decision per path (`allow (no rule)` when
  no rule matches).

## Team configuration

A file in the repository, `.opencode/team.json` (or the path in
`team.configFile`, relative to the workspace):

```json
{
  "settings": {
    "budgets": { "weeklyUSD": 50, "monthlyUSD": 150 },
    "approvalRules": [{ "path": "infra/**", "action": "ask" }],
    "protectedPaths": ["secrets/"]
  },
  "enforce": ["budgets.weeklyUSD", "approvalRules"]
}
```

- Merge order, lowest first: defaults, the team's `settings`, the user's global
  settings, the user's workspace settings. Then each path in `enforce` is set
  to the team's value: there the team wins. A path may be a whole key
  (`approvalRules`) or a dotted path (`budgets.weeklyUSD`). Lists and values
  replace; objects merge key by key.
- A team file may set only: `budgets`, `limits`, `protectedPaths`,
  `reportMode`, `estimate`, `verify`, `stall`, `checkpoints`, `approvalRules`.
  Other keys (notifications, billing, pricing, recipes, profiles, and every
  setting that picks a model or provider: `defaultModel`, `routing`,
  `crossReview`, `escalate`, `gate`) are ignored and reported: a cloned
  repository must not change them or redirect code to other models.
- A broken file (bad JSON, wrong types) is ignored, reported by
  `policy show` and warned once on stderr. A value of the wrong type reads as the default.
- `getConfig(workspace)` applies it, so every command, hook and the API see the
  merged settings. Without a workspace there is no team layer.
- `policy show` lists the file, the enforced paths, the paths where the user's
  own value is ignored, the problems, and the approval rules in force.

## Signed audit export

`policy export [--out <file>] [--since <YYYY-MM-DD>] [--until <YYYY-MM-DD>] [--all] [--key <file>]`

Takes the audit lines of the workspace (every workspace with `--all`), oldest
first, and writes one JSON bundle (to the output without `--out`).

- Hash chain: entry `n` has `hash = sha256("<n>\n<prev>\n<canonical JSON of entry>")`,
  `prev` being the hash of entry `n-1` (64 zeros for the first). Canonical JSON
  has the keys of every object sorted.
- Signature: Ed25519 over `opencode-audit-v1\n<count>\n<head>\n<createdAt>\n<keyId>`,
  base64 in `signature`. `keyId` is the SHA-256 of the public key's SPKI DER;
  `publicKey` is the PEM.
- The plugin makes its key on the first export in `<data dir>/audit-signing-key.pem`
  (mode 0600). `--key <file>` signs with your own Ed25519 private key (PKCS#8 PEM).
- `until` includes the whole day. Dates are local days.

`policy verify <file> [--public-key <file>] [--json]` checks the chain, the
count, the head and the signature without a network and without the log. Exit 0
valid, 1 not valid, 3 unreadable file. Without `--public-key` it proves only
that the file is unchanged since it was signed by the key inside it; give the
public key you trust (a PEM file) to prove who signed it.

Offline without the plugin: rebuild the payload text of the bundle (`signature`
is over it), save the base64 signature as bytes, then
`openssl pkeyutl -verify -pubin -inkey public.pem -rawin -in payload.txt -sigfile signature.bin`.

The live audit log (`audit.jsonl`) is unchanged; the chain is made at export,
so it proves a copy was not altered after the export, not that the log was not
edited before.

## For the API and MCP

Integration can expose, on the same programs:

- `policy show --json`: `{ workspace, team, approvalRules, budgets }`.
- `policy check <path...> --json`: `{ results: [{ path, decision, rule }] }`.
- `policy export` with `since`, `until`, `all`, `key`; the bundle is the
  `AuditBundle` schema in `core/domain/policy.ts`.
- `policy verify <file> --json`: `VerifyReport` (`ok`, `count`, `head`, `keyId`,
  `pinned`, `problems`).
- Services: `TeamPolicy.load(workspace)`, `AuditExport` (`entries`, `sign`,
  `verify`, `readBundle`, `write`). Pure code: `lib/approval-rules.ts`,
  `lib/team-config.ts`, `lib/audit-chain.ts`. No server API is used, so no
  capability is registered.
