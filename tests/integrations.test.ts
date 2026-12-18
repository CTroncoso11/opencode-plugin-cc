import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { Cause, Effect, Exit, Layer, Option } from "effect";
import { TestConsole } from "effect/testing";
import { cleanupTmpDir, createTmpDir } from "./helpers.mjs";
import { field, jsonField, useDataDir } from "./support.ts";
import { agentResultCommand, layer as agentResultLayer } from "../plugins/opencode/src/core/commands/agent-result.ts";
import { fixCi } from "../plugins/opencode/src/core/commands/fix-ci.ts";
import { issue } from "../plugins/opencode/src/core/commands/issue.ts";
import { openPr } from "../plugins/opencode/src/core/commands/open-pr.ts";
import { schedule } from "../plugins/opencode/src/core/commands/schedule.ts";
import { AGENT_RESULT_KEYS, agentStatusOf } from "../plugins/opencode/src/core/domain/agent-result.ts";
import { ciPrompt, issuePrompt, parseRemote, parseRepoName, pullRequestBody } from "../plugins/opencode/src/core/domain/github.ts";
import {
  clock, cronExpression, installation, launcherScript, msysPath, parseTime, PRESETS, taskArguments, windowsShell,
} from "../plugins/opencode/src/core/domain/schedule.ts";
import { exitCodeOf, UsageError, type CompanionFailure } from "../plugins/opencode/src/core/errors.ts";
import { SettingsLive } from "../plugins/opencode/src/core/services/Settings.ts";
import { GitHub, makeGitHub, type HttpMethod } from "../plugins/opencode/src/core/services/GitHub.ts";
import { Process, type CommandResult } from "../plugins/opencode/src/core/services/Process.ts";
import { Workspace } from "../plugins/opencode/src/core/services/Workspace.ts";
import { EXIT } from "../plugins/opencode/src/lib/errors.ts";
import { findJob } from "../plugins/opencode/src/lib/job-control.ts";
import { createJobRecord } from "../plugins/opencode/src/lib/tracked-jobs.ts";

const WORKSPACE = "/work/repo";

interface Call {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly input: string | undefined;
}

const ok = (stdout: string): CommandResult => ({ stdout, stderr: "", exitCode: 0 });
const failed = (stderr: string): CommandResult => ({ stdout: "", stderr, exitCode: 1 });

const fakeProcess = (answer: (call: Call) => CommandResult, installed: ReadonlyArray<string> = []) => {
  const calls: Call[] = [];
  const layer = Layer.succeed(Process, {
    which: (name) => Effect.succeed(installed.includes(name) ? Option.some(`/bin/${name}`) : Option.none()),
    run: (command, args, options) => Effect.sync(() => {
      const call = { command, args, input: options?.input };
      calls.push(call);
      return answer(call);
    }),
    isAlive: () => Effect.succeed(false),
    runsScript: () => Effect.succeed(false),
    killTree: () => Effect.void,
    spawnOrphan: () => Effect.die("spawnOrphan"),
    scoped: () => Effect.die("scoped"),
  });
  return { calls, layer };
};

const workspaceLayer = Layer.succeed(Workspace, { resolve: (cwd) => Effect.succeed(cwd ?? WORKSPACE) });

interface Api {
  readonly requests: Array<{ readonly method: HttpMethod; readonly path: string; readonly body: unknown }>;
  readonly layer: Layer.Layer<GitHub>;
}

const fakeApi = (routes: Readonly<Record<string, unknown>>): Api => {
  const requests: Api["requests"] = [];
  const layer = Layer.succeed(GitHub, {
    request: (method, path, body) => {
      requests.push({ method, path, body });
      const bare = path.split("?")[0] ?? path;
      const key = Object.hasOwn(routes, `${method} ${bare}`) ? `${method} ${bare}` : bare;
      return Object.hasOwn(routes, key)
        ? Effect.succeed(routes[key])
        : Effect.fail(new UsageError({ message: `unexpected ${method} ${path}` }));
    },
    repository: () => Effect.succeed({ owner: "acme", repo: "app" }),
  });
  return { requests, layer };
};

const runCommand = async <A>(program: Effect.Effect<A, CompanionFailure, never>) => {
  const exit = await Effect.runPromise(Effect.exit(Effect.gen(function* () {
    const value = yield* program;
    return { value, stdout: (yield* TestConsole.logLines).map(String) };
  })).pipe(Effect.provide(TestConsole.layer)));
  return exit;
};

const failureCode = <A>(exit: Exit.Exit<A, CompanionFailure>): number | undefined => {
  if (!Exit.isFailure(exit)) return undefined;
  const failure = Cause.findErrorOption(exit.cause);
  return Option.isSome(failure) ? exitCodeOf(failure.value) : undefined;
};

const succeeded = <A>(exit: Exit.Exit<A, CompanionFailure>): A => {
  if (!Exit.isSuccess(exit)) assert.fail(`failed: ${Cause.pretty(exit.cause)}`);
  return exit.value;
};

test("parseRemote reads https, ssh and scp-style GitHub remotes", () => {
  for (const url of ["https://github.com/acme/app.git", "git@github.com:acme/app.git", "ssh://git@github.com/acme/app", "https://token@github.com/acme/app/"]) {
    assert.deepEqual(Option.getOrNull(parseRemote(url)), { owner: "acme", repo: "app" }, url);
  }
  assert.equal(Option.isNone(parseRemote("not a url")), true);
  assert.deepEqual(Option.getOrNull(parseRepoName("acme/app")), { owner: "acme", repo: "app" });
  assert.equal(Option.isNone(parseRepoName("acme")), true);
});

test("the issue prompt carries the issue, the discussion and the rules; empty comments are left out", () => {
  const prompt = issuePrompt(
    { number: 7, title: "Crash on start", body: "Stack trace here", state: "open", html_url: "u", labels: [{ name: "bug" }, "p1"] },
    [{ body: "  ", user: { login: "x" } }, { body: "Happens on Windows", user: { login: "dev" } }],
  );
  assert.match(prompt, /^Solve GitHub issue #7: Crash on start/);
  assert.match(prompt, /Labels: bug, p1/);
  assert.match(prompt, /@dev:\nHappens on Windows/);
  assert.doesNotMatch(prompt, /@x:/);
  assert.match(prompt, /Do not commit/);
});

test("the CI prompt lists each failed job with its annotations by file and line", () => {
  const prompt = ciPrompt(
    { id: 9, name: "CI", conclusion: "failure", html_url: "r", head_branch: "main", head_sha: "abc" },
    [{
      job: { id: 1, name: "test (node 22)", conclusion: "failure", html_url: "https://example/job/1" },
      annotations: [{ path: "src/a.ts", start_line: 4, end_line: 6, annotation_level: "failure", title: "Test failed", message: "expected 1 got 2" }],
    }],
  );
  assert.match(prompt, /Fix the failing CI run 9 \(CI\) on main/);
  assert.match(prompt, /### test \(node 22\)/);
  assert.match(prompt, /- src\/a\.ts:4-6 \[failure\] Test failed: expected 1 got 2/);
});

test("the pull request body closes the issue and lists the facts of the job", () => {
  const body = pullRequestBody({ issue: 12, summary: "Fixed.", files: ["a.ts"], diffStat: "1 file changed", verify: "passed (npm test)", costUSD: 0.0123, model: "p/m", jobId: "task-1" });
  assert.match(body, /^Closes #12\n/);
  assert.match(body, /Model: p\/m · Cost: \$0\.0123 · Verify: passed \(npm test\) · Job: task-1/);
  assert.doesNotMatch(pullRequestBody({ issue: null, summary: null, files: [], diffStat: null, verify: null, costUSD: null, model: null, jobId: "j" }), /Closes/);
});

test("GitHub through the gh CLI posts the body on stdin and maps a 404 to not found", async () => {
  const gh = fakeProcess((call) => (call.args.includes("/missing") ? failed("gh: Not Found (HTTP 404)") : ok('{"number":3}')), ["gh"]);
  const github = makeGitHub({ process: await Effect.runPromise(Effect.gen(function* () { return yield* Process; }).pipe(Effect.provide(gh.layer))), env: {}, fetch });
  assert.deepEqual(await Effect.runPromise(github.request("POST", "/repos/a/b/pulls", { title: "t" })), { number: 3 });
  assert.deepEqual(gh.calls[0], { command: "gh", args: ["api", "-X", "POST", "/repos/a/b/pulls", "--input", "-"], input: '{"title":"t"}' });
  const missing = await Effect.runPromise(Effect.exit(github.request("GET", "/missing")));
  assert.equal(failureCode(missing), EXIT.NOT_FOUND);
});

test("GitHub without gh calls the REST API with the token and never prints it", async (t) => {
  const seen: Array<{ readonly url: string | undefined; readonly auth: string | undefined; readonly body: string }> = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      seen.push({ url: request.url, auth: request.headers.authorization, body: Buffer.concat(chunks).toString() });
      response.statusCode = request.url === "/gone" ? 404 : 200;
      response.end(request.url === "/gone" ? '{"message":"Not Found"}' : '{"ok":true}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const bare = fakeProcess(() => ok(""));
  const processes = await Effect.runPromise(Effect.gen(function* () { return yield* Process; }).pipe(Effect.provide(bare.layer)));
  const github = makeGitHub({ process: processes, env: { GITHUB_API_URL: base, GH_TOKEN: "secret-token" }, fetch });
  assert.deepEqual(await Effect.runPromise(github.request("POST", "/x", { a: 1 })), { ok: true });
  assert.deepEqual(seen[0], { url: "/x", auth: "Bearer secret-token", body: '{"a":1}' });
  const gone = await Effect.runPromise(Effect.exit(github.request("GET", "/gone")));
  assert.equal(failureCode(gone), EXIT.NOT_FOUND);
  assert.equal(bare.calls.length, 0);
  const noToken = makeGitHub({ process: processes, env: { GITHUB_API_URL: base }, fetch });
  assert.equal(failureCode(await Effect.runPromise(Effect.exit(noToken.request("GET", "/x")))), EXIT.USAGE);
});

test("GitHub finds the repository from the origin remote or --repo", async () => {
  const git = fakeProcess((call) => (call.args.includes("get-url") ? ok("git@github.com:acme/app.git\n") : failed("")));
  const processes = await Effect.runPromise(Effect.gen(function* () { return yield* Process; }).pipe(Effect.provide(git.layer)));
  const github = makeGitHub({ process: processes, env: {}, fetch });
  assert.deepEqual(await Effect.runPromise(github.repository("/ws")), { owner: "acme", repo: "app" });
  assert.deepEqual(await Effect.runPromise(github.repository("/ws", "o/r")), { owner: "o", repo: "r" });
  assert.equal(failureCode(await Effect.runPromise(Effect.exit(github.repository("/ws", "bad")))), EXIT.USAGE);
  const noRemote = makeGitHub({ process: await Effect.runPromise(Effect.gen(function* () { return yield* Process; }).pipe(Effect.provide(fakeProcess(() => failed("no remote")).layer))), env: {}, fetch });
  assert.equal(failureCode(await Effect.runPromise(Effect.exit(noRemote.repository("/ws")))), EXIT.USAGE);
});

test("issue --json reads the issue and its comments and writes the prompt file", async (t) => {
  const dir = createTmpDir("opencode-issue");
  t.after(() => cleanupTmpDir(dir));
  const api = fakeApi({
    "/repos/acme/app/issues/5": { number: 5, title: "Fix it", body: "Broken", state: "open", html_url: "https://gh/5", labels: [{ name: "bug" }] },
    "/repos/acme/app/issues/5/comments": [{ body: "me too", user: { login: "a" } }],
  });
  const out = succeeded(await runCommand(issue(["5", "--json", "--out", `${dir}/prompt.md`]).pipe(Effect.provide(Layer.mergeAll(api.layer, workspaceLayer)))));
  const printed = out.stdout.join("\n");
  assert.equal(jsonField(printed, "number"), 5);
  assert.deepEqual(jsonField(printed, "labels"), ["bug"]);
  assert.equal(jsonField(printed, "prompt"), null);
  assert.match(fs.readFileSync(`${dir}/prompt.md`, "utf8"), /Solve GitHub issue #5: Fix it[\s\S]*me too/);
});

test("issue rejects a pull request and a bad number", async () => {
  const api = fakeApi({ "/repos/acme/app/issues/6": { number: 6, title: "PR", state: "open", html_url: "u", pull_request: {} } });
  const layer = Layer.mergeAll(api.layer, workspaceLayer);
  assert.equal(failureCode(await runCommand(issue(["6"]).pipe(Effect.provide(layer)))), EXIT.USAGE);
  assert.equal(failureCode(await runCommand(issue(["x"]).pipe(Effect.provide(layer)))), EXIT.USAGE);
});

const CI_ROUTES = {
  "/repos/acme/app/actions/runs": { workflow_runs: [{ id: 99, name: "CI", conclusion: "failure", html_url: "https://gh/run/99", head_branch: "main", head_sha: "abc" }] },
  "/repos/acme/app/actions/runs/99/jobs": {
    jobs: [
      { id: 1, name: "lint", conclusion: "success", html_url: "j1" },
      { id: 2, name: "test", conclusion: "failure", html_url: "j2" },
    ],
  },
  "/repos/acme/app/check-runs/2/annotations": [
    { path: "src/a.ts", start_line: 3, end_line: 3, annotation_level: "failure", title: null, message: "boom" },
    { path: "src/b.ts", start_line: 1, end_line: 1, annotation_level: "notice", message: "fyi" },
  ],
};

test("fix-ci reads the latest failed run of the branch, its failed jobs and their annotations", async () => {
  const api = fakeApi(CI_ROUTES);
  const git = fakeProcess(() => ok("main\n"));
  const layer = Layer.mergeAll(api.layer, workspaceLayer, git.layer);
  const out = succeeded(await runCommand(fixCi(["--json"]).pipe(Effect.provide(layer))));
  const printed = out.stdout.join("\n");
  assert.equal(field(JSON.parse(printed), "run", "id"), 99);
  assert.deepEqual(field(JSON.parse(printed), "failedJobs"), [{ name: "test", url: "j2", annotations: 1 }]);
  assert.match(String(jsonField(printed, "prompt")), /src\/a\.ts:3 \[failure\] boom/);
  assert.doesNotMatch(String(jsonField(printed, "prompt")), /fyi/);
  assert.ok(api.requests.some((request) => request.path.includes("branch=main")));
});

test("fix-ci with --run skips the branch lookup; a run without a failed job is not found", async () => {
  const api = fakeApi({
    ...CI_ROUTES,
    "/repos/acme/app/actions/runs/98": { id: 98, conclusion: "success", html_url: "r", head_sha: "s" },
    "/repos/acme/app/actions/runs/98/jobs": { jobs: [] },
  });
  const git = fakeProcess(() => failed("no git"));
  const layer = Layer.mergeAll(api.layer, workspaceLayer, git.layer);
  assert.equal(failureCode(await runCommand(fixCi(["--run", "98"]).pipe(Effect.provide(layer)))), EXIT.NOT_FOUND);
  assert.equal(git.calls.length, 0);
  assert.equal(failureCode(await runCommand(fixCi([]).pipe(Effect.provide(layer)))), EXIT.USAGE);
});

test("schedule helpers: times, cron and the task call of the launcher", () => {
  assert.deepEqual(Option.getOrNull(parseTime("2:05")), { hour: 2, minute: 5 });
  assert.equal(Option.isNone(parseTime("24:00")), true);
  assert.equal(clock({ hour: 2, minute: 5 }), "02:05");
  assert.equal(cronExpression({ hour: 3, minute: 0 }, "mon"), "0 3 * * 1");
  assert.equal(cronExpression({ hour: 2, minute: 30 }, null), "30 2 * * *");
  const input = { runScript: "/p/run.sh", workspace: "/w", promptFile: "/s/x.md", name: "deps-update", title: "T", verify: "npm test", model: "p/m" };
  assert.deepEqual(taskArguments(input).slice(0, 4), ["task", "--background", "--isolate", "--unattended"]);
  assert.match(launcherScript(input), /^#!\/bin\/sh\nexec sh '\/p\/run\.sh' 'task' .*'--verify' 'npm test' '--verify-retries' '2'\n$/);
  assert.match(launcherScript({ ...input, path: "/usr/bin:/n" }), /^#!\/bin\/sh\nPATH='\/usr\/bin:\/n':"\$PATH"\nexport PATH\nexec sh /);
  assert.match(launcherScript({ ...input, shell: "/usr/bin/sh" }), /\nexec '\/usr\/bin\/sh' '\/p\/run\.sh' /);
  assert.equal(msysPath("C:\\Program Files\\nodejs\\;d:\\tools;;C:"), "/c/Program Files/nodejs:/d/tools:/c");
  const files = new Set(["C:\\Program Files\\Git\\cmd\\git.exe", "C:\\Program Files\\Git\\bin\\sh.exe"]);
  assert.equal(windowsShell("C:\\Windows;C:\\Program Files\\Git\\cmd", (file) => files.has(file)), "C:\\Program Files\\Git\\bin\\sh.exe");
  assert.equal(windowsShell("C:\\Windows", () => false), "sh.exe");
  assert.match(launcherScript({ ...input, verify: "it's" }), /'it'\\''s'/);
});

test("every scheduler gets an install and an uninstall recipe", () => {
  const input = { name: "flaky-hunt", launcher: "/s/flaky-hunt.sh", workspace: "/w", time: { hour: 3, minute: 0 }, day: "mon" as const, title: "T", prompt: "p" };
  assert.match(installation("cron", input).install.join("\n"), /^Add this line.*\n0 3 \* \* 1 sh '\/s\/flaky-hunt\.sh'$/s);
  assert.match(installation("schtasks", input).install[0] ?? "", /\/SC WEEKLY \/D MON \/ST 03:00 \/TR "\\"sh\.exe\\" \\"\/s\/flaky-hunt\.sh\\""$/);
  assert.match(installation("schtasks", { ...input, windowsShell: "C:\\Git\\bin\\sh.exe" }).install[0] ?? "", /\/TR "\\"C:\\Git\\bin\\sh\.exe\\" /);
  assert.match(installation("systemd", input).install.join("\n"), /OnCalendar=Mon \*-\*-\* 03:00:00/);
  assert.match(installation("systemd", { ...input, day: null }).install.join("\n"), /OnCalendar=\*-\*-\* 03:00:00/);
  assert.match(installation("claude", input).install.join("\n"), /0 3 \* \* 1/);
  assert.match(installation("claude", input).install.join("\n"), /expires after 30 days/);
  assert.match(installation("schtasks", input).uninstall[0] ?? "", /\/Delete/);
  assert.deepEqual(Object.keys(PRESETS), ["deps-update", "flaky-hunt"]);
});

test("schedule writes the prompt and the launcher and prints the install recipe as JSON", async (t) => {
  useDataDir(t, createTmpDir("opencode-schedule-data"));
  const workspace = createTmpDir("opencode-schedule-ws");
  t.after(() => cleanupTmpDir(workspace));
  const out = succeeded(await runCommand(schedule(["deps-update", "--json", "--scheduler", "cron", "--at", "01:30", "--verify", "npm test", "--cwd", workspace]).pipe(Effect.provide(workspaceLayer))));
  const printed = out.stdout.join("\n");
  assert.equal(jsonField(printed, "when"), "every day at 01:30");
  assert.match(String(jsonField(printed, "install")).split(",").at(-1) ?? "", /^30 1 \* \* \* sh /);
  const launcher = fs.readFileSync(String(jsonField(printed, "launcher")), "utf8");
  assert.match(launcher, /'--isolate'/);
  assert.match(launcher, /'--tag' 'scheduled'/);
  assert.match(launcher, /'--verify' 'npm test'/);
  assert.match(fs.readFileSync(String(jsonField(printed, "promptFile")), "utf8"), /Update the dependencies/);
});

test("schedule rejects an unknown preset, scheduler, time, day and name", async (t) => {
  useDataDir(t, createTmpDir("opencode-schedule-data"));
  for (const argv of [["nope"], ["deps-update", "--scheduler", "x"], ["deps-update", "--at", "25:00"], ["deps-update", "--day", "x"], ["deps-update", "--name", "Bad Name"]]) {
    assert.equal(failureCode(await runCommand(schedule(argv).pipe(Effect.provide(workspaceLayer)))), EXIT.USAGE, argv.join(" "));
  }
  const list = succeeded(await runCommand(schedule(["list"]).pipe(Effect.provide(workspaceLayer))));
  assert.match(list.stdout.join("\n"), /deps-update[\s\S]*flaky-hunt/);
});

const finishedWorkspace = (t: TestContext) => {
  useDataDir(t, createTmpDir("opencode-agent-result"));
  const workspace = createTmpDir("opencode-agent-result-ws");
  t.after(() => cleanupTmpDir(workspace));
  return workspace;
};

test("agent-result prints the typed result of a completed isolated job with every documented key", async (t) => {
  const workspace = finishedWorkspace(t);
  const job = createJobRecord(workspace, "task", {
    status: "completed", result: "Done: fixed the bug.", title: "Fix bug", model: "p/m", agent: "build",
    filesChanged: { files: ["a.ts", "b.ts"], stat: " 2 files changed, 3 insertions(+)" },
    usage: { tokens: { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, costUSD: 0.02, steps: 3, cacheHitRatio: null },
    worktree: { path: "/wt", branch: "opencode/x", base: "abc" },
    isolation: { state: "pending", files: ["a.ts"], stat: null, tree: null, patchFile: null, at: new Date(0).toISOString() },
    verify: { cmd: "npm test", passed: true, attempts: 2, output: "ok" },
  });
  const out = succeeded(await runCommand(agentResultCommand([job.id, "--cwd", workspace]).pipe(Effect.provide(agentResultLayer))));
  const printed = JSON.parse(out.stdout.join("\n")) as unknown;
  assert.deepEqual(Object.keys(printed as Record<string, unknown>), AGENT_RESULT_KEYS);
  assert.equal(field(printed, "ok"), true);
  assert.equal(field(printed, "status"), "completed");
  assert.equal(field(printed, "jobId"), job.id);
  assert.equal(field(printed, "summary"), "Done: fixed the bug.");
  assert.deepEqual(field(printed, "files"), ["a.ts", "b.ts"]);
  assert.equal(field(printed, "costUSD"), 0.02);
  assert.deepEqual(field(printed, "worktree"), { path: "/wt", branch: "opencode/x", base: "abc", state: "pending" });
  assert.deepEqual(field(printed, "verify"), { cmd: "npm test", state: "passed", passed: true, attempts: 2, retries: 1 });
  assert.equal(typeof field(printed, "reportFile"), "string");
});

test("agent-result of a failed job prints ok false with the error and ends with exit 1", async (t) => {
  const workspace = finishedWorkspace(t);
  const job = createJobRecord(workspace, "task", { status: "failed", errorMessage: "verify failed" });
  const out = succeeded(await runCommand(agentResultCommand([job.id, "--cwd", workspace]).pipe(Effect.provide(agentResultLayer))));
  const printed = JSON.parse(out.stdout.join("\n")) as unknown;
  assert.equal(out.value, EXIT.FAILED);
  assert.equal(field(printed, "ok"), false);
  assert.equal(field(printed, "status"), "failed");
  assert.equal(field(printed, "error"), "verify failed");
  assert.equal(field(printed, "worktree"), null);
});

test("agent-result of a running job fails with the running exit code; an unknown one is not found", async (t) => {
  const workspace = finishedWorkspace(t);
  const job = createJobRecord(workspace, "task", { status: "running" });
  assert.equal(failureCode(await runCommand(agentResultCommand([job.id, "--cwd", workspace]).pipe(Effect.provide(agentResultLayer)))), EXIT.RUNNING);
  assert.equal(failureCode(await runCommand(agentResultCommand(["nope", "--cwd", workspace]).pipe(Effect.provide(agentResultLayer)))), EXIT.NOT_FOUND);
});

test("agent statuses map from job statuses", () => {
  assert.equal(agentStatusOf("waiting-input"), "waiting");
  assert.equal(agentStatusOf("queued"), "running");
  assert.equal(agentStatusOf(null), "unknown");
  assert.equal(agentStatusOf("weird"), "unknown");
});

const prLayer = Layer.mergeAll(agentResultLayer, SettingsLive);

const PR_JOB_FIELDS = {
  status: "completed", result: "Solved it.", title: "Fix the crash", model: "p/m",
  filesChanged: { files: ["a.ts"], stat: " 1 file changed" },
  worktree: { path: "/wt", branch: "opencode/job-1", base: "abc" },
  isolation: { state: "pending", files: ["a.ts"], stat: null, tree: null, patchFile: null, at: new Date(0).toISOString() },
};

test("open-pr commits the worktree, pushes the branch and opens the pull request with the report", async (t) => {
  const workspace = finishedWorkspace(t);
  const job = createJobRecord(workspace, "task", PR_JOB_FIELDS);
  const api = fakeApi({
    "/repos/acme/app": { default_branch: "main" },
    "GET /repos/acme/app/pulls": [],
    "/repos/acme/app/pulls": { number: 21, html_url: "https://gh/pull/21" },
  });
  const git = fakeProcess((call) => ok(call.args[2] === "status" ? " M a.ts\n" : ""));
  const layer = Layer.mergeAll(prLayer, api.layer, git.layer);
  const out = succeeded(await runCommand(openPr([job.id, "--issue", "5", "--json", "--cwd", workspace]).pipe(Effect.provide(layer))));
  const printed = out.stdout.join("\n");
  assert.equal(jsonField(printed, "url"), "https://gh/pull/21");
  assert.equal(jsonField(printed, "base"), "main");
  assert.deepEqual(git.calls.map((call) => call.args.slice(2, 4)), [["add", "--"], ["status", "--porcelain"], ["commit", "-m"], ["diff", "--name-only"], ["diff", "abc..HEAD"], ["push", "-u"]]);
  assert.deepEqual(git.calls[0]?.args.slice(4), ["a.ts"]);
  assert.ok(git.calls.every((call) => call.args[1] === "/wt"));
  const post = api.requests.find((request) => request.method === "POST");
  assert.equal(field(post?.body, "head"), "opencode/job-1");
  assert.equal(field(post?.body, "title"), "Fix the crash");
  assert.match(String(field(post?.body, "body")), /^Closes #5\n[\s\S]*Solved it\./);
});

test("open-pr resumes after a failed push without a second commit, and --no-push stops after the commit", async (t) => {
  const workspace = finishedWorkspace(t);
  const job = createJobRecord(workspace, "task", PR_JOB_FIELDS);
  const routes = { "/repos/acme/app": { default_branch: "main" }, "GET /repos/acme/app/pulls": [], "/repos/acme/app/pulls": { number: 22, html_url: "https://gh/pull/22" } };
  const dirty = (pushFails: boolean) => fakeProcess((call) => {
    if (call.args[2] === "push" && pushFails) return failed("network down");
    return ok(call.args[2] === "status" ? " M a.ts\n" : "");
  });
  const broken = dirty(true);
  const first = await runCommand(openPr([job.id, "--cwd", workspace]).pipe(Effect.provide(Layer.mergeAll(prLayer, fakeApi(routes).layer, broken.layer))));
  assert.notEqual(failureCode(first), EXIT.OK);

  const local = dirty(false);
  const offline = fakeApi(routes);
  const out = succeeded(await runCommand(openPr([job.id, "--no-push", "--cwd", workspace]).pipe(Effect.provide(Layer.mergeAll(prLayer, offline.layer, local.layer)))));
  assert.equal(local.calls.some((call) => call.args[2] === "push"), false);
  assert.equal(offline.requests.some((request) => request.method === "POST"), false);
  assert.match(out.stdout.join("\n"), /no pull request opened/);

  const clean = fakeProcess(() => ok(""));
  const api = fakeApi(routes);
  succeeded(await runCommand(openPr([job.id, "--cwd", workspace]).pipe(Effect.provide(Layer.mergeAll(prLayer, api.layer, clean.layer)))));
  assert.equal(clean.calls.some((call) => call.args[2] === "commit"), false);
  assert.equal(clean.calls.some((call) => call.args[2] === "push"), true);
  assert.equal(api.requests.some((request) => request.method === "POST"), true);
});

test("open-pr reuses the open pull request of the branch instead of opening a second one", async (t) => {
  const workspace = finishedWorkspace(t);
  const job = createJobRecord(workspace, "task", PR_JOB_FIELDS);
  const api = fakeApi({
    "/repos/acme/app": { default_branch: "main" },
    "GET /repos/acme/app/pulls": [{ number: 29, html_url: "https://gh/pull/29" }],
  });
  const out = succeeded(await runCommand(openPr([job.id, "--json", "--cwd", workspace]).pipe(Effect.provide(Layer.mergeAll(prLayer, api.layer, fakeProcess(() => ok("")).layer)))));
  assert.equal(jsonField(out.stdout.join("\n"), "url"), "https://gh/pull/29");
  assert.equal(api.requests.some((request) => request.method === "POST"), false);
});

test("open-pr --dry-run changes nothing, and it refuses a job that is not a completed pending worktree", async (t) => {
  const workspace = finishedWorkspace(t);
  const job = createJobRecord(workspace, "task", PR_JOB_FIELDS);
  const api = fakeApi({ "/repos/acme/app": { default_branch: "main" } });
  const git = fakeProcess(() => ok(""));
  const layer = Layer.mergeAll(prLayer, api.layer, git.layer);
  const dry = succeeded(await runCommand(openPr([job.id, "--dry-run", "--cwd", workspace]).pipe(Effect.provide(layer))));
  assert.match(dry.stdout.join("\n"), /Dry run: would open a pull request from opencode\/job-1 to main/);
  assert.equal(git.calls.length, 0);
  assert.equal(api.requests.some((request) => request.method === "POST"), false);

  const failedJob = createJobRecord(workspace, "task", { status: "failed", errorMessage: "x" });
  assert.equal(failureCode(await runCommand(openPr([failedJob.id, "--cwd", workspace]).pipe(Effect.provide(layer)))), EXIT.USAGE);
  const applied = createJobRecord(workspace, "task", { ...PR_JOB_FIELDS, isolation: { ...PR_JOB_FIELDS.isolation, state: "applied" } });
  assert.equal(failureCode(await runCommand(openPr([applied.id, "--cwd", workspace]).pipe(Effect.provide(layer)))), EXIT.USAGE);
  assert.equal(failureCode(await runCommand(openPr(["--cwd", workspace]).pipe(Effect.provide(layer)))), EXIT.USAGE);
});

const prRoutes = { "/repos/acme/app": { default_branch: "main" }, "GET /repos/acme/app/pulls": [], "/repos/acme/app/pulls": { number: 23, html_url: "https://gh/pull/23" } };

const SECRET_PATCH = "diff --git a/a.ts b/a.ts\n+++ b/a.ts\n@@ -0,0 +1,2 @@\n+const key = \"AKIAIOSFODNN7EXAMPLQ\";\n+const token = \"ghp_abcdefghijklmnopqrstuvwxyz0123456789\";\n";

const gitWith = (files: string, patch: string) => fakeProcess((call) => {
  if (call.args[2] === "status") return ok(" M a.ts\n");
  if (call.args[2] === "diff") return ok(call.args[3] === "--name-only" ? files : patch);
  return ok("");
});

test("open-pr marks the worktree published and records the pull request", async (t) => {
  const workspace = finishedWorkspace(t);
  const job = createJobRecord(workspace, "task", PR_JOB_FIELDS);
  succeeded(await runCommand(openPr([job.id, "--cwd", workspace]).pipe(Effect.provide(Layer.mergeAll(prLayer, fakeApi(prRoutes).layer, fakeProcess(() => ok("")).layer)))));
  const isolation = findJob(workspace, job.id)?.["isolation"];
  assert.equal(field(isolation, "state"), "published");
  assert.equal(field(isolation, "pullRequest"), "https://gh/pull/23");
  assert.equal(failureCode(await runCommand(openPr([job.id, "--cwd", workspace]).pipe(Effect.provide(Layer.mergeAll(prLayer, fakeApi(prRoutes).layer, fakeProcess(() => ok("")).layer))))), EXIT.USAGE);
});

test("open-pr does not push a commit that adds secrets or touches protected paths, unless allowed", async (t) => {
  const workspace = finishedWorkspace(t);
  const job = createJobRecord(workspace, "task", PR_JOB_FIELDS);
  const run = (args: ReadonlyArray<string>, git: ReturnType<typeof gitWith>, api = fakeApi(prRoutes)) =>
    runCommand(openPr([job.id, ...args, "--cwd", workspace]).pipe(Effect.provide(Layer.mergeAll(prLayer, api.layer, git.layer))));

  const secret = gitWith("a.ts\n", SECRET_PATCH);
  const blockedSecret = await run([], secret);
  assert.equal(failureCode(blockedSecret), EXIT.USAGE);
  assert.equal(secret.calls.some((call) => call.args[2] === "push"), false);

  const guarded = gitWith("a.ts\n.env\npackage-lock.json\n", "");
  const api = fakeApi(prRoutes);
  assert.equal(failureCode(await run([], guarded, api)), EXIT.USAGE);
  assert.equal(guarded.calls.some((call) => call.args[2] === "push"), false);
  assert.equal(api.requests.some((request) => request.method === "POST"), false);
  assert.equal(field(findJob(workspace, job.id)?.["isolation"], "state"), "pending");

  const allowed = gitWith("a.ts\n.env\n", SECRET_PATCH);
  succeeded(await run(["--allow-secrets", "--allow-protected"], allowed));
  assert.equal(allowed.calls.some((call) => call.args[2] === "push"), true);
});
