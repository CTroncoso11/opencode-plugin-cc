import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Effect, Exit, Layer } from "effect";
import { TestClock } from "effect/testing";
import { dashboard } from "../../plugins/opencode/src/core/commands/dashboard.ts";
import { diff } from "../../plugins/opencode/src/core/commands/diff.ts";
import { open } from "../../plugins/opencode/src/core/commands/open.ts";
import { saveRecipe } from "../../plugins/opencode/src/core/commands/save-recipe.ts";
import { selftest } from "../../plugins/opencode/src/core/commands/selftest.ts";
import { update } from "../../plugins/opencode/src/core/commands/update.ts";
import { CONFIG_DEFAULTS, GLOBAL_SCOPE } from "../../plugins/opencode/src/core/domain/config.ts";
import { buildDashboard, renderDashboardHtml } from "../../plugins/opencode/src/core/domain/dashboard.ts";
import { openerFor, sessionUrl } from "../../plugins/opencode/src/core/domain/opener.ts";
import {
  MIN_NOTIFY_SECONDS, notificationEventOf, remoteMessage, remoteRequests,
} from "../../plugins/opencode/src/core/domain/remote-notify.ts";
import { releaseManifestUrl, updateStatus } from "../../plugins/opencode/src/core/domain/update.ts";
import { exitCodeOf } from "../../plugins/opencode/src/core/errors.ts";
import { notifyRemote } from "../../plugins/opencode/src/core/remote-notify.ts";
import { Http } from "../../plugins/opencode/src/core/services/Http.ts";
import { CommandFailedError } from "../../plugins/opencode/src/core/errors.ts";
import type { HttpRequest } from "../../plugins/opencode/src/core/domain/remote-notify.ts";
import { job, makeWorld, run, WORKSPACE } from "./fakes.ts";

const SESSION = "ses_abc";
const done = job({ id: "task-done1", type: "task", status: "completed", opencodeSessionId: SESSION, name: "fixer" });

const failure = <A, E>(exit: Exit.Exit<A, E>): E | undefined => {
  const found = Exit.findErrorOption(exit);
  return found._tag === "Some" ? found.value : undefined;
};

const tmpFile = (name: string): string => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ux-pack-")), name);

const fakeHttp = (handler: (request: HttpRequest) => Effect.Effect<void, CommandFailedError>, text = "", status = 200) =>
  Layer.succeed(Http, {
    send: (request) => request.method === "GET"
      ? Effect.succeed({ status, text })
      : handler({ url: request.url, headers: request.headers, body: typeof request.body === "string" ? request.body : "" }).pipe(
        Effect.as({ status: 200, text: "" }),
        Effect.orElseSucceed(() => ({ status: 500, text: "" })),
      ),
  });

test("sessionUrl and openerFor build the link and the opener of each platform", () => {
  assert.equal(sessionUrl("ses_1"), "opencode://session/ses_1");
  assert.deepEqual(openerFor("win32", "x"), { command: "rundll32", args: ["url.dll,FileProtocolHandler", "x"] });
  assert.deepEqual(openerFor("darwin", "x"), { command: "open", args: ["x"] });
  assert.deepEqual(openerFor("linux", "x"), { command: "xdg-open", args: ["x"] });
});

test("open opens the session link of a job found by name", async () => {
  const { layer, recorder } = makeWorld({ states: { [WORKSPACE]: { jobs: [done] } } });
  const out = await run(open(["@fixer"]), layer);
  assert.equal(out.value, 0);
  assert.deepEqual(recorder.processRuns, [{ command: "xdg-open", args: [`opencode://session/${SESSION}`] }]);
  assert.deepEqual(out.stdout, [`Opened opencode://session/${SESSION} (job task-done1).`]);
});

test("open --print only prints the link, and --json describes it", async () => {
  const { layer, recorder } = makeWorld({ states: { [WORKSPACE]: { jobs: [done] } } });
  assert.deepEqual((await run(open(["task-done1", "--print"]), layer)).stdout, [`opencode://session/${SESSION}`]);
  const json = await run(open(["last", "--print", "--json"]), layer);
  assert.deepEqual(JSON.parse(json.stdout.join("")), { job: "task-done1", sessionId: SESSION, url: `opencode://session/${SESSION}`, opened: false });
  assert.deepEqual(recorder.processRuns, []);
});

test("open fails without a job, for an unknown job and for a job without a session, and when the opener fails", async () => {
  const bare = job({ id: "task-bare1", type: "task", status: "pending" });
  const { layer } = makeWorld({ states: { [WORKSPACE]: { jobs: [done, bare] } } });
  assert.equal(exitCodeOf(failure(await run(Effect.exit(open([])), layer).then((out) => out.value)) ?? assert.fail()), 3);
  assert.equal(exitCodeOf(failure(await run(Effect.exit(open(["nope"])), layer).then((out) => out.value)) ?? assert.fail()), 4);
  assert.equal(exitCodeOf(failure(await run(Effect.exit(open(["task-bare1"])), layer).then((out) => out.value)) ?? assert.fail()), 4);
  const broken = makeWorld({ states: { [WORKSPACE]: { jobs: [done] } }, run: () => Effect.succeed({ stdout: "", stderr: "no handler", exitCode: 1 }) });
  const error = failure((await run(Effect.exit(open(["task-done1"])), broken.layer)).value);
  assert.match(error?.message ?? "", /Could not open opencode:\/\/session\/ses_abc: no handler/);
});

test("save-recipe stores the prompt, model and agent of a job as a workspace recipe", async () => {
  const source = job({ id: "task-src1", type: "task", status: "completed", model: "vendor/fast", agent: "build", request: { taskText: "  Add a test for parse()  " } });
  const { layer, recorder } = makeWorld({ states: { [WORKSPACE]: { jobs: [source] } } });
  const out = await run(saveRecipe(["task-src1", "parse-test"]), layer);
  assert.equal(out.value, 0);
  assert.deepEqual(recorder.settingWrites, [{
    scope: WORKSPACE, keyPath: "recipes.parse-test", value: { prompt: "Add a test for parse()", model: "vendor/fast", agent: "build" },
  }]);
  assert.match(out.stdout.join(""), /Saved recipe "parse-test" from job task-src1/);
});

test("save-recipe --global saves for every workspace and keeps the template of the recipe the job used", async () => {
  const source = job({ id: "task-src2", type: "task", status: "completed", recipe: "tests", request: { taskText: "the parser" } });
  const { layer, recorder } = makeWorld({ states: { [WORKSPACE]: { jobs: [source] } } });
  await run(saveRecipe(["task-src2", "parser-tests", "--global"]), layer);
  const [write] = recorder.settingWrites;
  assert.equal(write?.scope, GLOBAL_SCOPE);
  assert.match(String((write?.value as { prompt: string }).prompt), /^Write or extend automated tests[\s\S]*Target:\nthe parser$/);
});

test("save-recipe refuses a bad name, a taken name without --force, and a job without a prompt", async () => {
  const source = job({ id: "task-src3", type: "task", status: "completed", request: { taskText: "x" } });
  const review = job({ id: "review-r1", type: "review", status: "completed" });
  const { layer, recorder } = makeWorld({ states: { [WORKSPACE]: { jobs: [source, review] } } });
  const message = async (argv: string[]) => failure((await run(Effect.exit(saveRecipe(argv)), layer)).value)?.message ?? "";
  assert.match(await message(["task-src3"]), /Usage: save-recipe/);
  assert.match(await message(["task-src3", "bad.name"]), /letters, digits/);
  assert.match(await message(["task-src3", "tests"]), /already exists; pass --force/);
  assert.match(await message(["review-r1", "fresh"]), /has no prompt to save/);
  assert.deepEqual(recorder.settingWrites, []);
  await run(saveRecipe(["task-src3", "tests", "--force", "--json"]), layer);
  assert.equal(recorder.settingWrites.length, 1);
});

const PATCH = { files: ["a.ts"], stat: " a.ts | 1 +", lines: 1, patch: "diff --git a/a.ts b/a.ts\n+x\n" };
const ran = job({ id: "task-run1", type: "task", status: "completed", worktreeBefore: "t1", worktreeAfter: "t2", filesChanged: { files: ["a.ts"] } });

test("diff prints the patch between the job's snapshots, limited to the files it changed", async () => {
  const { layer, recorder } = makeWorld({
    states: { [WORKSPACE]: { jobs: [ran] } }, worktree: { patch: () => PATCH },
  });
  const out = await run(diff(["task-run1"]), layer);
  assert.deepEqual(out.stdout, [PATCH.patch]);
  assert.deepEqual(recorder.patchRequests, [{ from: "t1", to: "t2", paths: ["a.ts"] }]);
});

test("diff --open saves the patch and opens it with the code command", async () => {
  const file = tmpFile("job.diff");
  const { layer, recorder } = makeWorld({ states: { [WORKSPACE]: { jobs: [ran] } }, worktree: { patch: () => PATCH } });
  const out = await run(diff(["task-run1", "--open", "--out", file]), layer);
  assert.equal(fs.readFileSync(file, "utf8"), PATCH.patch);
  assert.deepEqual(recorder.processRuns, [{ command: "code", args: [file] }]);
  assert.match(out.stdout.join(""), /Opened the diff of job task-run1 in VS Code/);
  const json = await run(diff(["task-run1", "--json"]), layer);
  assert.deepEqual(JSON.parse(json.stdout.join("")), { job: "task-run1", ...PATCH, file: null, opened: false });
});

test("diff --open fails clearly when VS Code cannot start", async () => {
  const file = tmpFile("job.diff");
  const { layer } = makeWorld({
    states: { [WORKSPACE]: { jobs: [ran] } }, worktree: { patch: () => PATCH }, run: () => Effect.succeed({ stdout: "", stderr: "", exitCode: 1 }),
  });
  const error = failure((await run(Effect.exit(diff(["task-run1", "--open", "--out", file])), layer)).value);
  assert.match(error?.message ?? "", /Could not open VS Code/);
});

test("diff shows the worktree of an isolated job, and says when there is nothing to show", async () => {
  const isolated = job({ id: "task-iso1", type: "task", status: "completed", worktree: { path: "/work/wt", branch: "opencode/task-iso1", base: "abc" } });
  const { layer } = makeWorld({
    states: { [WORKSPACE]: { jobs: [isolated, ran] } }, worktree: { folders: ["/work/wt"], diff: { ...PATCH, tree: "tree1" }, patch: () => ({ ...PATCH, patch: "" }) },
  });
  assert.deepEqual((await run(diff(["task-iso1"]), layer)).stdout, [PATCH.patch]);
  assert.deepEqual((await run(diff(["task-run1"]), layer)).stdout, ["Job task-run1 changed no files."]);
});

test("diff fails for a job without snapshots, with --out alone, and without a job", async () => {
  const bare = job({ id: "task-bare2", type: "task", status: "completed" });
  const { layer } = makeWorld({ states: { [WORKSPACE]: { jobs: [bare] } } });
  const message = async (argv: string[]) => failure((await run(Effect.exit(diff(argv)), layer)).value)?.message ?? "";
  assert.match(await message(["task-bare2"]), /has no snapshots to compare/);
  assert.match(await message(["task-bare2", "--out", "x"]), /--out goes with --open/);
  assert.match(await message([]), /Name the job/);
});

test("updateStatus and releaseManifestUrl", () => {
  assert.equal(updateStatus("3.0.0", "3.1.0").state, "update-available");
  assert.equal(updateStatus("3.1.0", "3.1.0").state, "up-to-date");
  assert.equal(updateStatus("3.2.0", "3.1.0").state, "ahead");
  assert.equal(updateStatus("3.0.0", null).state, "unknown");
  assert.equal(
    releaseManifestUrl("https://github.com/Owner/repo.git"),
    "https://raw.githubusercontent.com/Owner/repo/release/plugins/opencode/.claude-plugin/plugin.json",
  );
});

const manifest = (version: string) => JSON.stringify({ version });

test("update reports a new release with the marketplace steps", async () => {
  const { layer } = makeWorld();
  const out = await run(update([]).pipe(Effect.provide(fakeHttp(() => Effect.void, manifest("99.0.0")))), layer);
  assert.equal(out.value, 0);
  const text = out.stdout.join("\n");
  assert.match(text, /A new release exists: 99\.0\.0 \(installed \d+\.\d+\.\d+\)/);
  assert.match(text, /\/plugin marketplace update ctroncoso-opencode-plugin-cc/);
  assert.match(text, /\/plugin update opencode@ctroncoso-opencode-plugin-cc/);
  assert.match(text, /#release/);
});

test("update says the plugin is up to date, and works offline", async () => {
  const { layer } = makeWorld();
  const installed = JSON.parse((await run(update(["--offline", "--json"]).pipe(Effect.provide(fakeHttp(() => Effect.void))), layer)).stdout.join("")) as { installed: string; latest: null };
  assert.equal(installed.latest, null);
  const current = await run(update([]).pipe(Effect.provide(fakeHttp(() => Effect.void, manifest(installed.installed)))), layer);
  assert.match(current.stdout.join(""), /The plugin is up to date/);
});

test("update still exits 0 with the steps when the release branch cannot be read", async () => {
  const { layer } = makeWorld();
  const http = fakeHttp(() => Effect.void, "", 404);
  const out = await run(update([]).pipe(Effect.provide(http)), layer);
  assert.equal(out.value, 0);
  assert.match(out.stdout.join("\n"), /Could not check the release branch: the server answered 404\./);
});

const NOW = Date.now();
const at = (offsetDays: number) => new Date(NOW - offsetDays * 86_400_000).toISOString();
const usage = (costUSD: number) => ({ tokens: { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, costUSD, steps: 1, cacheHitRatio: null });
const jobs = [
  job({ id: "a", type: "task", status: "completed", model: "m/one", createdAt: at(1), completedAt: new Date(NOW - 86_400_000 + 60_000).toISOString(), usage: usage(0.5) }),
  job({ id: "b", type: "task", status: "failed", model: "m/one", createdAt: at(1), completedAt: at(1), usage: usage(0.25) }),
  job({ id: "c", type: "review", status: "cancelled", model: "m/two", createdAt: at(2), completedAt: at(2) }),
  job({ id: "old", type: "task", status: "completed", createdAt: at(40), completedAt: at(40) }),
  job({ id: "<script>", type: "task", status: "completed", title: "<b>x</b>", model: "m/two", createdAt: at(0), completedAt: at(0) }),
];

test("buildDashboard counts the jobs of the range: spend, success rate, time saved and models", () => {
  const now = NOW;
  const stats = buildDashboard(jobs.map((entry) => ({ workspace: WORKSPACE, job: entry })), { fromMs: now - 7 * 86_400_000, toMs: now + 1, days: 7, scope: WORKSPACE });
  assert.equal(stats.jobs, 4);
  assert.deepEqual(stats.byStatus, { completed: 2, failed: 1, cancelled: 1 });
  assert.equal(stats.successRate, 2 / 3);
  assert.equal(stats.costUSD, 0.75);
  assert.equal(stats.timeSavedMs, 60_000);
  assert.equal(stats.byDay.length, 8);
  assert.deepEqual(stats.byModel.map((row) => [row.model, row.jobs, row.successRate]), [["m/one", 2, 0.5], ["m/two", 2, 1], ["agent default", 0, null]].slice(0, 2));
  assert.equal(stats.recent[0]?.id, "<script>");
});

test("renderDashboardHtml escapes every job text and holds no script", () => {
  const now = NOW;
  const html = renderDashboardHtml(buildDashboard(jobs.map((entry) => ({ workspace: WORKSPACE, job: entry })), { fromMs: now - 7 * 86_400_000, toMs: now + 1, days: 7, scope: WORKSPACE }));
  assert.ok(!/<script/i.test(html));
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(html.includes("&lt;b&gt;x&lt;/b&gt;"));
  assert.match(html, /Success rate<\/span><b>67%/);
});

test("dashboard writes the page to --out and opens it, or only writes it with --no-open", async () => {
  const file = tmpFile("dash.html");
  const { layer, recorder } = makeWorld({ states: { [WORKSPACE]: { jobs } } });
  const opened = await run(dashboard(["--out", file]), layer);
  assert.match(fs.readFileSync(file, "utf8"), /OpenCode dashboard/);
  assert.deepEqual(recorder.processRuns, [{ command: "xdg-open", args: [file] }]);
  assert.deepEqual(opened.stdout, [`Opened the dashboard: ${file}`]);
  const written = await run(dashboard(["--out", file, "--no-open", "--days", "7"]), layer);
  assert.equal(recorder.processRuns.length, 1);
  assert.deepEqual(written.stdout, [`Wrote the dashboard: ${file}`]);
});

test("dashboard --json prints the numbers, --all counts every workspace, a bad --days is a usage error", async () => {
  const other = "/work/other";
  const { layer } = makeWorld({ states: { [WORKSPACE]: { jobs: [jobs[0]!] }, [other]: { jobs: [jobs[1]!] } } });
  assert.equal((JSON.parse((await run(atNow(dashboard(["--json"])), layer)).stdout.join("")) as { jobs: number }).jobs, 1);
  const all = JSON.parse((await run(atNow(dashboard(["--json", "--all"])), layer)).stdout.join("")) as { jobs: number; scope: string };
  assert.deepEqual([all.jobs, all.scope], [2, "all workspaces"]);
  assert.equal(exitCodeOf(failure((await run(Effect.exit(dashboard(["--days", "0"])), layer)).value) ?? assert.fail()), 3);
});

const atNow = <A, E, R>(program: Effect.Effect<A, E, R>) => Effect.andThen(TestClock.setTime(NOW), program);

const finished = (fields: Parameters<typeof job>[0]) => job({ type: "task", ...fields });

test("notificationEventOf names the event of a job ending", () => {
  assert.equal(notificationEventOf(finished({ id: "1", status: "completed" })), "completed");
  assert.equal(notificationEventOf(finished({ id: "1", status: "failed" })), "failed");
  assert.equal(notificationEventOf(finished({ id: "1", status: "failed", stopReason: "timeout: 60s" })), "stopped");
  assert.equal(notificationEventOf(finished({ id: "1", status: "failed", stopReason: "budget: over $1" })), "budget");
  assert.equal(notificationEventOf(finished({ id: "1", status: "cancelled" })), null);
});

test("remoteMessage keeps only the events the user asked for, and one line of the reason", () => {
  const failed = finished({ id: "task-f1", status: "failed", errorMessage: "boom\nsecond line", title: "Fix it" });
  assert.deepEqual(remoteMessage(failed, ["failed"]), { event: "failed", title: "OpenCode job failed", body: "Fix it (task-f1): boom second line" });
  assert.equal(remoteMessage(failed, ["completed"]), null);
  assert.equal(remoteMessage(finished({ id: "x", status: "completed" }), ["completed"])?.body, "task (x)");
});

test("remoteMessage skips jobs shorter than the minimum and maps waiting-input to waiting", () => {
  const span = (seconds: number) => ({ createdAt: "2026-01-01T00:00:00.000Z", completedAt: new Date(Date.parse("2026-01-01T00:00:00.000Z") + seconds * 1000).toISOString() });
  assert.equal(remoteMessage(finished({ id: "q", status: "completed", ...span(2) }), ["completed"]), null);
  assert.equal(remoteMessage(finished({ id: "l", status: "completed", ...span(MIN_NOTIFY_SECONDS) }), ["completed"])?.event, "completed");
  assert.equal(remoteMessage(finished({ id: "w", status: "waiting-input", ...span(120) }), ["waiting"])?.event, "waiting");
});

test("remoteMessage honours the configured minimum, measures a waiting job up to now and says what it waits on", () => {
  const created = "2026-01-01T00:00:00.000Z";
  const at = (seconds: number) => Date.parse(created) + seconds * 1000;
  const quick = finished({ id: "q", status: "completed", createdAt: created, completedAt: new Date(at(5)).toISOString() });
  assert.equal(remoteMessage(quick, ["completed"], { minSeconds: 10, nowMs: at(5) }), null);
  assert.equal(remoteMessage(quick, ["completed"], { minSeconds: 0, nowMs: at(5) })?.event, "completed");
  const waiting = finished({
    id: "w", status: "waiting-input", createdAt: created,
    inbox: [{ id: "frm", kind: "question", title: "Questions", fields: [] }, { id: "per", kind: "permission", action: "shell", resources: [], save: [], message: null }],
  });
  assert.equal(remoteMessage(waiting, ["waiting"], { minSeconds: 60, nowMs: at(30) }), null);
  assert.equal(remoteMessage(waiting, ["waiting"], { minSeconds: 60, nowMs: at(90) })?.body, "task (w): waits for input: Questions; permission shell");
});

test("remoteRequests builds one request per configured service", () => {
  const message = { event: "failed" as const, title: "OpenCode job failed \u2014 x", body: "b" };
  const requests = remoteRequests({ ntfy: "https://ntfy.sh/topic", discord: "https://discord.test/hook", slack: "https://slack.test/hook" }, message);
  assert.deepEqual(requests.map((entry) => entry.target), ["ntfy", "discord", "slack"]);
  const [ntfy, discord, slack] = requests.map((entry) => entry.request);
  assert.deepEqual(ntfy, { url: "https://ntfy.sh/topic", headers: { title: "OpenCode job failed ? x", priority: "high", tags: "warning" }, body: "b" });
  assert.deepEqual(JSON.parse(discord?.body ?? ""), { content: "**OpenCode job failed \u2014 x**\nb" });
  assert.deepEqual(JSON.parse(slack?.body ?? ""), { text: "*OpenCode job failed \u2014 x*\nb" });
  assert.deepEqual(remoteRequests({}, message), []);
});

test("notifyRemote sends to every service even when one fails, and reports no URL", async () => {
  const sent: string[] = [];
  const http = fakeHttp((request) => {
    sent.push(request.url);
    return request.url.includes("slack") ? Effect.fail(new CommandFailedError({ message: "the server answered 500" })) : Effect.void;
  });
  const { layer } = makeWorld({
    config: { ...CONFIG_DEFAULTS, notifications: { ntfy: "https://ntfy.test/t", slack: "https://slack.test/h", events: ["completed"] } },
  });
  const out = await run(notifyRemote(finished({ id: "task-n1", status: "completed" }), WORKSPACE).pipe(Effect.provide(http)), layer);
  assert.deepEqual(out.value, [{ target: "ntfy", ok: true }, { target: "slack", ok: false, reason: "the server answered 500" }]);
  assert.deepEqual(sent.sort(), ["https://ntfy.test/t", "https://slack.test/h"]);
  const quiet = await run(notifyRemote(finished({ id: "task-n2", status: "failed" }), WORKSPACE).pipe(Effect.provide(http)), layer);
  assert.deepEqual(quiet.value, []);
});

test("notifyRemote uses the default events when the setting names only URLs", async () => {
  const sent: string[] = [];
  const { layer } = makeWorld({ config: { ...CONFIG_DEFAULTS, notifications: { discord: "https://discord.test/h" } } });
  await run(notifyRemote(finished({ id: "task-n3", status: "failed" }), WORKSPACE).pipe(Effect.provide(fakeHttp((request) => Effect.sync(() => void sent.push(request.url))))), layer);
  assert.deepEqual(sent, ["https://discord.test/h"]);
});

const SETUP_OK = JSON.stringify({ installed: true, version: "2.6.3", serverRunning: true, serverVersion: "2.6.3", clientVersion: "2.6.3", versionWarning: null, providers: ["deepseek"], providersError: null, reviewGate: false });
const MCP_OK = [JSON.stringify({ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "opencode" } } }), JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "task" }] } })].join("\n");

const answers = (overrides: Readonly<Record<string, { stdout?: string; exitCode?: number; stderr?: string }>> = {}) =>
  (_command: string, args: ReadonlyArray<string>) => {
    const key = Object.keys({ setup: 0, task: 0, "mcp-server": 0, "session-lifecycle-hook": 0, "cross-review-hook": 0, "stop-review-gate-hook": 0 })
      .find((name) => args.some((arg) => arg === name || arg.includes(`${name}.`))) ?? "";
    const base = { setup: SETUP_OK, "mcp-server": MCP_OK }[key] ?? "";
    return Effect.succeed({ stdout: base, stderr: "", exitCode: 0, ...overrides[key] });
  };

test("selftest passes when setup, the task, the MCP server and the hooks work", async () => {
  const { layer, recorder } = makeWorld({ run: answers() });
  const out = await run(selftest(["--model", "vendor/cheap"]), layer);
  assert.equal(out.value, 0, out.stdout.join("\n"));
  assert.deepEqual(
    out.stdout.join("\n").split("\n").filter((line) => /^(PASS|FAIL|SKIP)/.test(line)).map((line) => line.split(":")[0]),
    ["PASS setup", "PASS task", "PASS mcp-server", "PASS hook-session-end", "PASS hook-cross-review", "PASS hook-stop-gate"],
  );
  const task = recorder.processRuns.find((call) => call.args.includes("task"));
  assert.ok(task?.args.includes("vendor/cheap"));
});

test("selftest fails when a check fails, and skips the task after a failed setup", async () => {
  const noProvider = JSON.stringify({ installed: true, serverRunning: true, serverVersion: "2.6.3", providers: [], providersError: "no key" });
  const { layer } = makeWorld({ run: answers({ setup: { stdout: noProvider }, "mcp-server": { stdout: "" } }) });
  const out = await run(selftest([]), layer);
  assert.equal(out.value, 1);
  const text = out.stdout.join("\n");
  assert.match(text, /FAIL setup: no key/);
  assert.match(text, /SKIP task: setup failed/);
  assert.match(text, /FAIL mcp-server: no answer to initialize/);
  assert.match(text, /Selftest failed: 2 check\(s\)\./);
});

test("selftest --skip-task and --json, and a hook that exits non-zero", async () => {
  const { layer } = makeWorld({ run: answers({ "cross-review-hook": { exitCode: 2, stderr: "bad" } }) });
  const out = await run(selftest(["--skip-task", "--json"]), layer);
  const report = JSON.parse(out.stdout.join("")) as { ok: boolean; checks: Array<{ name: string; status: string; detail: string }> };
  assert.equal(report.ok, false);
  assert.deepEqual(report.checks.map((check) => check.status), ["PASS", "SKIP", "PASS", "PASS", "FAIL", "PASS"]);
  assert.equal(report.checks[4]?.detail, "exit 2: bad");
});

test("selftest leaves the stop hook out when the review gate is on", async () => {
  const { layer } = makeWorld({ run: answers(), states: { [WORKSPACE]: { config: { reviewGate: true } } } });
  const out = await run(selftest(["--skip-task"]), layer);
  assert.match(out.stdout.join("\n"), /SKIP hook-stop-gate: the review gate is on/);
  assert.equal(out.value, 0);
});
