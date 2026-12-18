# Routing pack

Cheap-first, review models by diff, plan and build models, fallback on
outages, adaptive routing, a local model tier and review verdicts with
disagreement detection. Settings are the existing `routing.*` keys
([v3-contract.md](../v3-contract.md)); no key was added.

## Use

### Cheap-first (`--cheap-first`)

`task --cheap-first --verify "<cmd>" "<task>"` runs `routing.cheapModel`, runs
the verify command, and moves up the `escalate` list only when verify fails
(the retry resumes the same session, as `--escalate` does). It needs
`routing.cheapModel`, `--verify` and an `escalate` list; an explicit
`--cheap-first` without one of them is a usage error that names it. With
`routing.cheapFirst=true` every task that has `--verify` and the three
requirements runs cheap-first; `--no-cheap-first` turns it off for one task.
`--model` always wins and conflicts with an explicit `--cheap-first`.

### Local model tier ($0)

`route local` probes llama.cpp (127.0.0.1:8080), Ollama (:11434) and LM Studio
(:1234) for an OpenAI-compatible `/v1/models`. `route local --configure
[--model <id>]` adds the server to `<workspace>/opencode.json` as an
`@ai-sdk/openai-compatible` provider (`local-<name>`) and sets
`routing.localModel` in the workspace scope. A trivial task (short, one file or
less, words like typo, rename, comment, format, bump) then runs on it. `setup`
prints a note when a server answers and `routing.localModel` is unset.

### Review model by diff

`review` uses `routing.reviewLargeModel` when the diff has `routing.reviewLargeLines`
changed lines (default 400) or touches a risky path (auth, security, crypto,
secrets, payments, billing, permissions, migrations, workflows, `.env`, SQL,
lockfiles), else `routing.reviewSmallModel`. `--model` and the environment
model win; the others replace `commandModels.review`. The diff is measured with
`git diff --numstat` (`--base`, `--scope staged` or the working tree).

### Plan and build models

With `--plan-first`, the plan phase runs `routing.planModel`; `approve` builds
with `routing.buildModel`.

### Fallback on 429 or an outage

With `routing.fallback` set (profiles or models), a task that fails with a rate
limit or a provider outage (429, 502, 503, 504, overloaded, rate limit, fetch
failed, ECONNRESET, ETIMEDOUT, ...) is retried on the next fallback model in the
same session. Any other failure is not retried: the report says
`Not Escalated: the failure is not a rate limit or a provider outage`. An
explicit `--escalate` or cheap-first keeps its own list.

### Adaptive routing

Every finished task run adds one outcome (model, task type, ok) to
`<data dir>/routing-stats.json`; outage failures are not counted. With
`routing.adaptive=true` a task picks, among the candidates (local for trivial
tasks, cheap model, then the `escalate` list; cheapest first), the first with
at least 3 samples and an 80% success rate for its task type, else the best
rate. Task types: docs, test, fix, feature, refactor, other.
`route stats` prints the table.

### Verdicts and disagreement

The focused review, the staged review and the adversarial pass end with a request for a `verdict` block:
`{"verdict":"approve"|"needs-attention","findings":[{"file","line","severity","summary"}]}`.
The job keeps it as `job.verdict` (`review`, `adversarial`, `disagreement`,
`warning`) and the report shows `Verdict`, `Adversarial Verdict` and `Warning`.
The two disagree when the verdicts differ, or both say needs-attention with
findings more than 5 lines apart or in other files. The warning suggests
`--adversarial` (one review) or `--escalate` (a task, or both reviews ran).
`routing.warnDisagreement=false` turns the warning off.
`route compare <job> <job>` compares any two jobs (stored verdict, else the
last verdict block of the result); exit 1 on a disagreement. Task runs never
ask for a verdict, so for tasks the check is manual-only. Review models have no
automatic fallback; the fallback list applies to task runs.

### `route`

`route [status]`, `route explain <task text> [--plan-first|--approve|--cheap-first]`,
`route stats`, `route local [--configure] [--model <id>]`, `route compare <job> <job>`;
all take `--json`. Slash command: `/opencode:route`.

## How it is built

- `core/domain/routing.ts`: pure decisions (`classifyTask`, `chooseTaskModel`,
  `pickByRate`, `chooseReviewModel`, `isOutageFailure`, `planRoutingFlags`).
- `core/domain/verdict.ts`: verdict Schema, `parseVerdict`, `compareVerdicts`,
  `verdictRecord`. `core/domain/local-server.ts`: probe candidates, provider block.
- Services: `RoutingStats` (locked JSON file, `RoutingStatsWithLock`),
  `LocalServers` (`makeLocalServers(get)` for tests).
- `lib/job-hooks/routing.ts`: the task job hook. `onBeforePrompt` switches the
  model (and validates it against the server's list; an unusable model keeps
  the default), `onAfterRun` records the outcome. It also adds `--cheap-first`
  and `--no-cheap-first` and registers the fallback gate.
- `lib/escalation-gates.ts`: a registry packs use to veto an escalation
  (`registerEscalationGate`); `escalationBlocker` in `lib/model-routing.ts` reads it.
- `core/review-routing.ts`: the review model by diff, called from `review`.
- `lib/report-sections/routing.ts`: `Routed`, `Verdict`, `Warning` lines.

Edits outside the pack's own files, all additive: `escalationBlocker` reads the
gates; `review` asks for the verdict, stores it and routes the model;
`setup` prints the local server note; `TaskOptions` and `RouteOptions` in
`core/domain/flags.ts`; the `route` entries in `lib/commands.ts` and `core/main.ts`.

## For integration (API and MCP)

- Task start options: `cheapFirst` (`--cheap-first`) and `noCheapFirst`.
- A `route` call: `status`, `explain { task, planFirst?, approve?, cheapFirst? }`,
  `stats`, `local { configure?, model? }`, `compare { jobs: [a, b] }`; return
  the `--json` shape of each.
- Job summaries: expose `routing.tier`, `routing.reason`, `routing.taskType` and
  `verdict` (`review`, `adversarial`, `warning`).
- Review results: expose `verdict` and the warning next to the report text.
- No server API is used, so there is no capability to register.

## Known limits

- The cost-limit job hook runs before the routing hook (file order), so its
  pre-flight estimate uses the model the command resolved; the budget watch uses
  the real spend.
- A review cache hit does not store a verdict.
- OpenCode's built-in `/review` takes only a target, so a default review (no
  `--focus`, not `--scope staged`) has no verdict block; the focused and staged
  reviews and the adversarial pass ask for it. `route compare` also reads a
  verdict block that a task prompt asked for.
- Candidate order for adaptive routing is the order of the settings, not a
  price lookup.
