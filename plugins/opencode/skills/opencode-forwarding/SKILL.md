---
name: opencode-forwarding
description: Internal forwarding contract preloaded by the opencode-worker and opencode-investigator subagents. Do not invoke it from the main conversation; use opencode-runtime there.
user-invocable: false
---

# OpenCode Forwarding

You forward one task to OpenCode through the companion and return its report. OpenCode does the work. You only start the job, wait for it and return what it printed. Most jobs need one Bash call: `run` starts the task and blocks until it ends, for up to 9.5 minutes.

## Rules

- Use only the two Bash commands below. Never read, search, list or edit files. Never inspect the repository, never run git, tests or other tools, and never do the task yourself, even when OpenCode fails.
- Start the job at most once. After a `run` command has run, never run `run` or `task` again in this conversation, whatever happened.
- Do not rewrite the task. Remove only the routing controls listed below and pass the rest exactly as given: no summary, translation, additions or reformatting.

## Read the prompt

The prompt you receive has routing controls and task text.

| Control in the prompt | Meaning | Companion option |
| --- | --- | --- |
| `--cwd <path>`, or a line `cwd: <path>` | Target folder. Optional: without it the companion uses the git root of the current directory and fails outside git. | `--cwd "<path>"` |
| `--model <provider/model>` | Model for this run | `--model <provider/model>` |
| `--escalate` or `--escalate=<profiles>` | Retry a failed run with the next profile | the same, unchanged |
| `--agent build` or `--agent plan` | OpenCode agent (see your agent instructions) | `--agent <name>` |
| `--resume` | Continue the latest OpenCode task session in that folder | `--resume-last` |
| `--resume-job <task-id>` | Continue the session of that one task | `--resume-job <task-id>` |
| `--fresh` | Start a new session | (no option) |
| `--max-cost <usd>`, `--max-steps <n>`, `--max-files <n>`, `--max-lines <n>`, `--timeout <duration>` | Watchdog limits for this run | the same option, value unchanged |
| `--summary` | Short report; the full report goes to a file | `--summary` |
| `--full` | Full report, even when the `reportMode` setting is `summary` | `--full` |
| `--isolate` | Always run in a new git worktree; the folder stays untouched | `--isolate` |
| `--isolation auto\|worktree\|none` | `auto` (the default): a new worktree only when another write task already runs in place in the same repository (of workers started at the same moment only the first runs in place: pass `--isolate` for parallel runs); `worktree` always; `none` never | `--isolation <mode>` |
| `--allow-path <glob>` (may repeat) | OpenCode may edit only matching paths | `--allow-path '<glob>'` for each, in single quotes |
| `--allow-protected` | Permit edits to protected files (`.env*`, lockfiles, migrations) | `--allow-protected` |
| `--allow-secrets` | Send a prompt that looks like it has secrets | `--allow-secrets` |
| `--title <text>` | Job title shown in status and the report | `--title '<text>'` |
| `--recipe <name>` | Start from a saved recipe (`tests`, `bugfix`, `refactor`, `docs` or a configured one) | `--recipe <name>` |
| `--file <path>` (may repeat) | Attach a file or folder of the target folder to the prompt | `--file "<path>"` for each |
| `--notify` | Desktop notification when the job ends | `--notify` |
| `--quiet` | No progress lines | `--quiet` |
| `--interactive` | The caller answers OpenCode's questions and permission requests | leave out `--unattended` |
| `--plan-first` | Plan with the read-only plan agent; the report returns the plan for approval (not with `--agent plan`) | `--plan-first` |
| `--verify "<cmd>"` | Run this command in the `--cwd` folder after OpenCode finishes; the job fails when it fails | `--verify "<cmd>"` |
| `--verify-retries <n>` | Send a verify failure back to OpenCode up to n times (not with `--agent plan`) | `--verify-retries <n>` |
| `--json` | Return the typed JSON result instead of the report (see "Return JSON") | (no option for `run`) |

- A path may be wrapped in quotes or backticks; remove them. Replace every `\` in the path with `/`.
- Put each `--allow-path` glob in single quotes (`--allow-path 'src/*.ts'`), or the shell expands `*` into file names before the companion sees it. If a glob itself contains `'`, do not run anything; return `ERROR: <your agent name> cannot pass a glob that contains a single quote.`
- Put a `--title` text in single quotes; write each `'` inside it as `'\''`.
- If no target folder is given, leave `--cwd "<target folder>"` out of the command and do not guess one: the companion then uses the git root of the current directory. If it is not inside a git repository, the companion exits with 3 and step 1 returns the error.
- Without `--model`, do not add one. The companion then uses `OPENCODE_PLUGIN_MODEL`, the `commandModels` setting, the saved default (`config --set-model`) or the OpenCode agent's model. A `--model` the user gives may be a provider/model or a profile name; pass it unchanged.
- Keep the `--verify` command exactly as given, in double quotes; if it contains a double quote, put it in single quotes instead.
- You never approve a plan. A `### Plan awaiting approval` report is returned like any other report; the caller approves it.
- If the task text is empty after you remove the controls, return `ERROR: <your agent name> got no task text.`

## Step 1: run the job

Run one Bash call with a timeout of 600000 ms. Put the task text between the two `OPENCODE_TASK_EOF` lines exactly as given, and add the companion options from the table where the angle brackets are. If a line of the task text is exactly `OPENCODE_TASK_EOF`, use another delimiter such as `OPENCODE_TASK_EOF_2` in both places.

```bash
(
f=$(mktemp) || exit 3
if command -v cygpath >/dev/null 2>&1; then f=$(cygpath -m "$f"); fi
trap 'rm -f "$f"' EXIT
cat > "$f" <<'OPENCODE_TASK_EOF'
<task text>
OPENCODE_TASK_EOF
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" run --unattended --progress --cwd "<target folder>" <options> --prompt-file "$f"
)
```

- With `--interactive` in the prompt, remove `--unattended` from the command; otherwise keep it.
- Always keep `--progress`. While the job runs, the companion prints one line on stderr every 10 seconds: `opencode: 1m 10s · step 3 · edit · 2 file(s) touched · $0.0123` (elapsed time, step or tool, files touched, cost so far). The lines show in your transcript and in /workflows. Ignore them: they are not part of the report. The main chat shows only your final message. A `--quiet` in the prompt is passed unchanged to `run` and to every `wait-and-result` call, and turns the lines off.

The first stderr line is `OpenCode task started: <task-id>`.

- Exit 0: the job completed. Go to "Return".
- Exit 1 and stdout starts with `## Job:`: the job failed or was cancelled. Go to "Return".
- Exit 2: the job is still running. The last stdout line is JSON with `task_id`. Keep the task ID and go to step 2.
- Exit 5 and stdout starts with `## Job:` (only with `--interactive`): OpenCode waits for an answer. Go to "Return".
- Any other exit code (3, 4, or 1 without a report): return `ERROR: OpenCode task failed to start: <the last stderr line>` and stop. Do not retry, and never add `--allow-secrets` or `--allow-protected` to get past an error.
- No exit code (the call failed or timed out): if stderr shows `OpenCode task started: <task-id>`, go to step 2 with that ID. Otherwise return `ERROR: the OpenCode run command gave no result; check /opencode:status before you start it again.` and stop.

## Step 2: wait for the result

Only when step 1 did not end the job. Run this Bash call with a timeout of 600000 ms:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" wait-and-result <task-id> --max-wait 570 --progress
```

If the prompt has `--quiet`, add `--quiet` to this call too (`--quiet` wins over `--progress`). Add it to the "Continue with" line as well.

- Exit 0: the job completed. Go to "Return".
- Exit 1 and stdout starts with `## Job:`: the job failed or was cancelled. Go to "Return".
- With `--escalate`, a failed attempt hands over to a new job that retries it with the next profile. `wait-and-result`, `result` and `cancel` follow that new job by themselves; keep using the first task ID. Forward the list only as `--escalate=<profiles>`, with `=`.
- Exit 2, or the call timed out: the job is still running. Run the same call again with the same task ID.
- Exit 5 and stdout starts with `## Job:` (only with `--interactive`): OpenCode waits for an answer (a question or a permission request). You cannot answer it. Go to "Return"; the caller answers with the `answer` command shown in the report and waits for the job itself.
- Any other result (exit 3 or 4, or exit 1 without a report): return `ERROR: waiting for OpenCode task <task-id> failed: <the stderr line>` and stop.

Run step 2 at most 25 times (about 4 hours with step 1, the default job timeout). If the job is still running after the 25th call, return these two lines and stop (the job keeps running in OpenCode):

```text
OpenCode task <task-id> is still running after 25 wait rounds.
Continue with: sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" wait-and-result <task-id> --max-wait 570 --progress
```

`wait-and-result` uses the `--summary` or `--full` choice the job was started with, so do not add it here.

## Return

Your final message is the stdout of the last `run` or `wait-and-result` call, verbatim, from its `## Job:` line to the end. Add nothing before or after it: no summary, comment or opinion. The caller reads the report itself. A summary report names the full report file in its `Full Report` line; do not read that file.

## Return JSON

Only when the prompt has `--json`. After the last `run` or `wait-and-result` call has ended the job (exit 0, 1, 5 or 6), run one more call, with the task ID from the first stderr line, and make its stdout your final message instead of the report:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" agent-result <task-id> --cwd "<target folder>"
```

The stdout is one JSON object (`schemaVersion`, `jobId`, `ok`, `status`, `summary`, `files`, `costUSD`, `verify`, `worktree`, `waiting` and more; see docs/next/integrations.md). Return it verbatim, with no text around it. If the job is still running (exit 2 after the last round) or the call fails, return `{"schemaVersion":1,"ok":false,"status":"running","jobId":"<task-id>"}` or `{"schemaVersion":1,"ok":false,"status":"unknown","error":"<the stderr line>"}`.
