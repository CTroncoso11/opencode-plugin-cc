# Pack ux

Seven small commands and a notifier. Each command is an Effect subcommand in
`plugins/opencode/src/core/commands/<name>.ts` with a slash command in
`plugins/opencode/commands/<name>.md`. A `<job>` is any job reference of
[the job lookup](README.md#job-lookup): ID, prefix, `last`, `@running`,
`@failed`, `@<name>` and so on.

| Slash command | Subcommand | What it does |
| --- | --- | --- |
| `/opencode:open <job>` | `open` | Opens `opencode://session/<id>` with the system's default handler. `--print` only prints the link. |
| `/opencode:save-recipe <job> <name>` | `save-recipe` | Saves the job's prompt (with its model and agent) as a recipe in the `recipes` setting: this workspace, or every workspace with `--global`. `--force` replaces an existing name. A job that used a recipe saves the filled-in prompt. |
| `/opencode:diff <job>` | `diff` | Prints the job's patch. `--open` saves it (`--out <file>`, else `<state>/jobs/<id>.diff`) and opens it with the `code` command of VS Code. |
| `/opencode:update` | `update` | Compares the installed plugin with `plugins/opencode/.claude-plugin/plugin.json` on the `release` branch and prints the `/plugin marketplace update` and `/plugin update` steps. `--offline` skips the network. A failed release lookup prints the reason and the steps and still exits 0. |
| `/opencode:dashboard` | `dashboard` | Writes a self-contained HTML page (jobs, spend per day and model, success rates, time saved, recent jobs) to `<state>/dashboard.html` (or `--out`) and opens it; `--no-open` only writes it, `--all` counts every workspace, `--days <1-90>` (30 by default), `--json` prints the numbers. |
| `/opencode:selftest` | `selftest` | One live check: `setup --json`, a tiny read-only task, the MCP server (`initialize` and `tools/list` over stdio), and the three hooks. PASS, FAIL or SKIP per check; exit 1 on a FAIL. `--skip-task`, `--model`, `--max-wait` (default 180 s), `--json`. The task is named `selftest`. |

## Notifications to ntfy, Discord or Slack

The `notifications` setting (see [the contract](../v3-contract.md)) holds the
URLs and the events:

```json
{ "notifications": { "ntfy": "https://ntfy.sh/my-topic", "discord": "https://discord.com/api/webhooks/...", "slack": "https://hooks.slack.com/services/...", "events": ["completed", "failed", "stopped", "budget"] } }
```

`lib/job-hooks/remote-notify.ts` listens to `onJobFinished` and posts one
message per configured service for every job that ends with an event in
`events` (default `completed`, `failed`, `stopped`). A job stopped with a
`budget:` stop reason is the `budget` event, any other stop reason `stopped`; a
cancelled job sends nothing. A job that ran under 30 seconds (`MIN_NOTIFY_SECONDS`)
sends nothing; a job without timestamps is sent. A job that ends waiting for
input (`waiting-input`) is the `waiting` event. A failing service does not stop
the others; its name and a safe reason (never the URL, webhook URLs are secrets)
go to stderr as `Notification to <service> failed: <reason>`.

## What integration should expose

- API (`src/api.ts`): `openJob(job, { print })` and `jobDiff(job)` (returns
  `{ files, stat, lines, patch }`), `saveRecipe(job, name, { global, force })`,
  `checkUpdate({ offline })` (returns `{ installed, latest, state, steps }`),
  `dashboard({ days, all })` (returns the stats object of `buildDashboard`, no
  file), `selftest({ skipTask, model })` (returns `{ ok, checks }`). Each is one
  call of the matching `--json` output; the pure parts are in
  `core/domain/{opener,update,dashboard,selftest}.ts` and `core/job-patch.ts`.
- MCP tools: `update` and `selftest` (read-only), `diff` and `dashboard` (read-only;
  `--open` and the browser stay CLI-only because they start desktop programs),
  `save-recipe` (writes a setting).
- Notifications need no API: they follow the settings.

## Notes

- `Http` (`core/services/Http.ts`) is the one HTTP service: a 10 s timeout, and
  failures that name the status, never the URL. Tests use `Layer.succeed(Http, ...)`.
- Openers run through the `Process` service: `rundll32 url.dll,FileProtocolHandler`
  (Windows), `open` (macOS), `xdg-open` (Linux), and `code` for the diff.
- "Time saved" is the run time of completed jobs in the range: work that ran
  without you or Claude doing it. It is an estimate, not a measurement of how long
  you would have needed. Jobs removed by retention are not counted.
- The dashboard page holds no script and no network call; every job text is escaped.
