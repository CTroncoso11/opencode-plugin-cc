# Prompt pack

Fewer tokens per task: sticky sessions, reused results, shorter and safer
prompts, batched queue tasks, and codegraph instead of grep/read loops.
Settings are the shared-base keys (`sessions`, `cache`, `prompt`,
`codegraph`, `verify`, `batch`, `routing.cheapModel`); the pack adds none.

## Sticky sessions per topic (`--topic`)

`task --topic <name>` continues the OpenCode session of the newest finished
task with the same topic, when it finished less than `sessions.stickyTtlMs`
ago (default 30 minutes) and ran in the workspace (not in a job worktree).
The provider cache of that session is still warm, so the shared context is
cheaper. With `sessions.sticky: true`, a task's first `--tag` is its topic.
`--fresh`, `--resume-job` and `--resume-last` win over the topic. The job
report shows `Topic: <name> (continues the session of job <id>)`.

## Reused results (`cache.resultTtlMs`)

With `cache.resultTtlMs` above 0, a read-only task (plan agent) whose prompt,
agent, model and working tree (git tree hash) match a task that completed
within the TTL gets that task's result at once: no session and no prompt,
0 tokens. The job report says `Reused: the result of job <id>`. Edit tasks,
resumed sessions and `--no-reuse` never reuse. Saved results live in
`<state dir>/result-cache.json` (at most 50, newest first).

## Shorter prompts and an input token budget (`prompt.*`)

Before a prompt is sent (after recipes, attachments and the codegraph map):

- `prompt.maxChars`: the longest blocks (fenced blocks, runs of log lines)
  lose their middle first; the whole prompt is cut only when that is not enough.
- `prompt.maxFileBytes`: a larger text attachment is sent as a shortened copy
  (head and tail). `prompt.maxFiles`: later attachments are left out and named
  in the prompt.
- `prompt.inputTokenBudget`: over the budget, the longest pieces are
  summarized first by `routing.cheapModel` in a separate read-only session
  (at most 4); then the prompt is trimmed and the last attachments are left
  out. Without a cheap model it only trims.

The job report shows what was cut: `Prompt: 2 secret(s) redacted; 1200
characters trimmed; about 900 input tokens`.

## Secret redaction

Secrets in attachments are always replaced with `[REDACTED <kind>]` in the
copy that is sent (the files themselves do not change), and so are secrets
that a recipe or the codegraph map adds to the prompt. `--redact-secrets`
redacts the prompt itself instead of refusing it (the safety check), before
the job is recorded, so the secret never reaches the state. `--allow-secrets`
turns redaction off. Folders and binary attachments are sent as they are.

## Batched queue tasks (`batch.enabled`)

With `batch.enabled: true`, when a queued task completes in the workspace,
the next queued task continues its OpenCode session if it is small (at most
2000 characters) and asks for no isolation, resume or topic, up to
`batch.maxTasks` tasks per session. Each task keeps its own job, status and
result; the job report shows `Batch: task N in session <id>`.

## Codegraph (option A: only what the user indexed)

The companion never indexes. With `codegraph.enabled: true` and a
`.codegraph/` index made by `codegraph init` (the workspace's index serves a
job worktree too):

- The session gets the codegraph tools: the server's own codegraph MCP server
  when it has one, else the companion serves `codegraph_explore`,
  `codegraph_node`, `codegraph_callers`, `codegraph_callees` and
  `codegraph_impact` over client MCP while the run lasts.
- A prompt that names files or symbols gets a short `codegraph explore` map
  first (at most 6000 characters).
- After a run that edited files in the workspace, `codegraph sync` updates
  the index (a worktree's edits reach it on apply).
- Codegraph tool calls are counted: the job report shows `Codegraph: N
  queries`, and `cost` shows the queries of the jobs that finished in its
  range.
- `setup` and `doctor` only suggest `codegraph init` (doctor check
  `codegraph`; it warns only when `codegraph.enabled` is on and the CLI or the
  index is missing).

## Related tests only (`--verify-related`)

`task --verify <cmd> --verify-related` (or `verify.relatedTests: true`;
`--verify-full` opts out) runs only the tests the run's changed files affect:

1. `codegraph affected` in an indexed repository: the test files go to the
   runner (`node --test` scripts are narrowed, keeping their `pre` script;
   jest, vitest, mocha, pytest and `bun test` get the files as arguments);
2. else the runner's own option: jest `--findRelatedTests`, `vitest related --run`;
3. else the full command (also when no file changed).

The verify command becomes `opencode-companion verify-related --since <tree>
--cwd <dir> -- <cmd>`, which decides after the run and prints its choice
(`[verify-related] ...`) in the verify output. `--verify-retries` works as
before.

## API and MCP options for integration

The task request of `src/api.ts` and the MCP `task` tool should accept:

| Option | Type | CLI flag |
| --- | --- | --- |
| `topic` | string | `--topic` |
| `redactSecrets` | boolean | `--redact-secrets` |
| `noReuse` | boolean | `--no-reuse` |
| `verifyRelated` | boolean | `--verify-related` |
| `verifyFull` | boolean | `--verify-full` |

The job summary may expose `promptPack` (decoded with `PromptPackRecord` in
`core/domain/prompt-pack.ts`): `topic`, `stickyFrom`, `reusedFrom`,
`redacted`, `trimmedChars`, `droppedFiles`, `summarized`, `inputTokens`,
`batch { sessionId, index }`, `codegraph { mode, mapped, queries, synced }`.
`cost --json` has `codegraphQueries`.

## Files

- Hooks: `lib/job-hooks/prompt.ts` (options, sticky topic, reuse save, verify
  rewrite, batching) and `lib/job-hooks/wire.ts` (codegraph, prompt shaping;
  named to load after `ux.ts`, which adds attachments and recipes).
- Effect programs: `core/prompt-shape.ts` (`Summarizer`), `core/result-cache.ts`
  (`ResultCache`), `core/codegraph-run.ts`, `core/codegraph-advice.ts`,
  `core/queue-batch.ts`, `core/verify-related.ts`,
  `core/commands/verify-related.ts`; service `core/services/Codegraph.ts`.
- Pure: `core/domain/prompt-pack.ts`, `core/domain/related-tests.ts`;
  `redactSecrets` in `lib/secret-scan.ts`.
- Report: `lib/report-sections/prompt.ts`.

## Changes outside the pack's files

- `lib/run-shortcuts.ts` (new extension point) and one call in
  `runRoutedTask` (`lib/model-routing.ts`): a pack may finish a job without a
  run. The reused result uses it.
- `doctor` gets the `codegraph` check, `setup` prints the codegraph tip
  (text output only), `cost` gets `codegraphQueries`.
- `endpointHeaders` in `lib/opencode-server.ts` is exported (the client MCP
  connection needs the server's auth headers).
- The subcommand `verify-related` is registered in `lib/commands.ts` and
  `core/main.ts`.
