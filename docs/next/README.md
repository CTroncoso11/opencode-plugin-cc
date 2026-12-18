# Extension points of the next packs

The shared base on `feat/next`. Packs add files; they do not edit the core
files below. Paths are relative to `plugins/opencode/src/`. Rules:
[../v3-contract.md](../v3-contract.md) and
[../effect-architecture.md](../effect-architecture.md).

## Step events (per-step hooks)

Follow every step of a task run without editing the runner.

- Types: `core/domain/step-events.ts`. `StepEvent` is a tagged union:
  `RunStarted`, `RunEnded { ok, durationMs }`, `StepStarted { step, model }`,
  `StepEnded { step, durationMs, finish, tokens, costUSD }`,
  `ToolCalled { callId, tool, input }`, `ToolEnded { callId, tool, ok, durationMs }`,
  `FilesChanged { step, files }`. All carry `jobId`, `sessionId`, `at` (epoch ms).
- Register from a pack file (`lib/job-hooks/<pack>.ts`, listed in
  `lib/extensions.ts`): `registerStepHook({ id, events?, onStep(event, ctx) })`
  from `lib/step-hooks.ts`. `ctx` is the run's `JobContext`: `ctx.abort(reason)`
  stops the run (stall detection), `ctx.update(fields)` saves fields on the job
  (timeline, checkpoints, ETA), `ctx.log(line)` writes the job log. A hook that
  throws is logged; the run goes on.
- The runner (`core/task-runner.ts`) calls `withStepEvents` from
  `core/step-events.ts`. With no step hook registered it does not subscribe.
- Effect code can map a raw event stream itself: `stepEventStream(events, run)`
  (pure tracker `trackStep` in the domain file).
- Server events come from `OpenCode.sessionEvents(client, sessionId, types)`.

## Settings

All keys exist already, with defaults and validation
([v3-contract.md](../v3-contract.md#srclibconfigts)). Read them with
`getConfig(workspace)` (`lib/config.ts`) or `Settings.get` (Effect). Do not add
keys. Groups: `budgets` (weekly, monthly, alert percents), `estimate`,
`pricing`, `routing`, `sessions`, `cache`, `prompt`, `codegraph`, `verify`,
`stall`, `checkpoints`, `worktreePool`, `notifications`, `approvalRules`,
`team`, `batch`, `billing`. Types: `core/domain/config.ts`.
`DEFAULT_ALERT_PERCENTS` is the alert default when `budgets.alertPercents` is
unset. `billing.keys` holds environment variable names only; read the key with
`process.env[name]` and never store or print it.

## Job lookup

- One lookup for every command, the API and MCP: `findJobReference` /
  `matchJobReference` in `lib/jobs.ts`; `locateJob` and `requireJob` in
  `core/job-lookup.ts` (Effect) and `lib/job-control.ts`, `lib/cli.ts`
  (promise) build on it. References: ID, prefix, `last`, `@running`,
  `@failed`, `@completed`, `@cancelled`, `@latest-<type>`, `@<name>`.
- Labels: `name` and `tags` on the job record (`core/domain/job.ts`), set by
  `--name` and `--tag` (`lib/job-labels.ts`: `jobLabels`, `parseJobName`,
  `parseJobTags`, `hasTags`). Filters: `parseJobFilters` and `filterJobs` in
  `lib/job-filters.ts`. Views: `JobView.name`, `JobView.tags`,
  `JobSummary.name`, `JobSummary.tags`.

## Price table

- `core/services/Pricing.ts`: the `Pricing` service. `table(directory)`,
  `price(directory, model)` (an `Option` of `ModelPrice`), `refresh(directory)`.
  Sources in order: the fresh cache (`<data dir>/prices.json`, `pricing.ttlMs`),
  the server's model list, the stale cache; `pricing.fallback` fills models the
  others lack. It never starts the OpenCode server. Live Layer:
  `PricingWithServer`; tests: `makePricing(source)` with a `PriceCache` Layer.
- Pure helpers in `core/domain/pricing.ts`: `costOfTokens(price, tokens)`,
  `cacheSavings`, `lookupPrice`, `priceKey`, `pricesFromModels`.
- Promise callers in `lib/`: `priceWith(listModels, model, directory)`,
  loaded with a dynamic `import()` (as `sessionUsage` in `lib/cost.ts` does).

## Token estimator

- `core/services/TokenEstimator.ts`: `estimate({ directory, prompt,
  attachments?, context?, model?, outputTokens? })` returns `Estimate`
  (`core/domain/estimate.ts`): `tokens { prompt, attachments, context, input,
  output }`, `costUSD` (null without a price), `price`, `warnings` (from
  `estimate.warnUSD` and `estimate.warnTokens`). Live Layer:
  `TokenEstimatorWithServer`; tests: `makeTokenEstimator(sizeOf)`.
- Without Effect: `estimateTextTokens`, `estimateByteTokens` in `lib/tokens.ts`.

## OpenCode versions and APIs

- `lib/version-check.ts`: `versionWarning` warns when the server is older or
  newer than the bundled client; `UPDATE_COMMAND` is `opencode upgrade`.
- `lib/capabilities.ts`: `registerCapability({ name, minVersion, label })` for
  every server API a pack starts to use; `capabilityGap`, `missingCapabilities`.
- `core/capabilities.ts`: `requireCapability(name)` fails with
  `CapabilityMissingError` (exit 1, API kind `capability`): "<label> needs
  OpenCode >= X (the server is Y); update it: opencode upgrade". `doctor`
  lists the missing APIs with the update command.

## Run shortcuts

- `lib/run-shortcuts.ts`: `registerRunShortcut({ id, run(workspace, jobId,
  request) })`. `runRoutedTask` asks every shortcut before a run; one that
  resolves to true has finished the job itself (for example with `trackedJob`
  from `core/task-runner.ts`), and no session or prompt is made. The prompt
  pack's reused results use it ([prompt.md](prompt.md)).
